/**
 * WorldX 线下小镇适配器（阶段2 / 批次①）
 *
 * 面板侧的「接世界」外壳：会话启停、tick 回调、感知转记忆、降级。
 * 这一批不改 plan/autopilot：开关 enableWorldXSession 默认关，现网完全不受影响；
 * 只有批次②排出 worldx_session 格并调 startSession 才会真接。
 *
 * 三通道边界（不可破）：
 *   身份不接 —— 这里不写人设补丁（maybeEvolvePersona 的白名单不含 WorldX），
 *   状态照常进 —— 感知/反思/传闻/对话经 perceptionToMemory 写记忆流（domain:physical, source:worldx），
 *   技巧走窄口 —— 对话里悟出的处世心得经 socialexp.add(text, 'wx')，不进人设。
 *
 * 虚构/现实护栏：所有 WorldX 记忆正文带「小世界·」前缀（mind.mjs 洞察提示词据此隔离，
 * 本批只负责打前缀；洞察提示词与 recall-check 陷阱是批次②的收尾）。
 *
 * 数据在 state.json 的 worldx 段（状态机见对接方案 §6）。HTTP 客户端自带 8s 超时。
 */
import {
  readState, writeState, readConfig, readSecrets, logAction, DEFAULT_WORLDX_STATE,
} from './store.mjs';
import * as memory from './memory.mjs';
import * as socialexp from './socialexp.mjs';

const PREFIX = '小世界·'; // §4.10 护栏①：虚构记忆一眼可辨，洞察阶段据此不归纳真实朋友结论
const MAX_OBS = 5; // 单轮最多写 5 条，防回调雪崩写爆记忆

// 配置/密钥都在读时取，面板改完配置热生效，不用重启
const WX_BASE = () => String(readConfig().worldx?.baseUrl || '').replace(/\/+$/, '');
const WX_TOKEN = () => String(readSecrets().worldxToken || '');
const ROLE = () => String(readConfig().worldx?.role || 'feiyu');
const ON = () => readConfig().worldx?.enableWorldXSession === true;
const TIMEOUT = () => Math.max(1000, Math.min(30_000, Number(readConfig().worldx?.callbackTimeoutMs) || 8000));
const FAIL_LIMIT = 3; // 连续 3 次回调失败 → fallbackToNative

/**
 * 回调 Bearer 鉴权（纯函数，端点与测试共用）。
 * 没配 token 一律拒——总开关开着但没凭证，不能让外部随便写记忆。
 */
export function authBearer(header, wantToken) {
  const want = String(wantToken || '').trim();
  const got = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (!want || got !== want) return { ok: false, reason: want ? 'token_mismatch' : 'token_not_set' };
  return { ok: true };
}

/** 给面板看的状态：token 不回传（跟 llm key 一个规矩） */
export function status() {
  const cfg = readConfig().worldx || {};
  const st = readState().worldx || {};
  return {
    ...DEFAULT_WORLDX_STATE, ...st,
    config: { ...cfg, token: undefined, hasToken: !!WX_TOKEN() },
  };
}

/** WorldX HTTP 客户端：Bearer + 独立超时。fetchFn 注入给测试。
 *  批次③.5：加 method 入参，GET（读推进状态/她在干什么）与 POST（会话/意图控制）共用一条通道 */
export async function post(path, body, { fetchFn = fetch, timeout = TIMEOUT(), base = WX_BASE(), token = WX_TOKEN(), method = 'POST' } = {}) {
  if (!base) throw new Error('还没配 WorldX 地址（面板「WorldX」里填 baseUrl）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`WorldX ${path} 返回 ${res.status}`);
    return await res.json().catch(() => ({}));
  } finally { clearTimeout(timer); }
}

// ── 世界推进意图（批次③.5：面板是真相源，浏览器前端轮询跟随）──

/** 读自动推进意图：{ auto, tickIntervalMs, updatedAt } */
export async function worldStatus(opts = {}) {
  return post('/role/auto-intent', undefined, { ...opts, method: 'GET' });
}

/** 启动世界（面板手动「启动世界」按钮） */
export async function worldRun(opts = {}) {
  return post('/role/auto-intent', { auto: true }, opts);
}

/** 暂停世界（只停世界钟，不动 pause.json、不动 B站） */
export async function worldPause(opts = {}) {
  return post('/role/auto-intent', { auto: false }, opts);
}

/** 调 tick 间隔（毫秒，2s~5min；WorldX 侧会拒野值） */
export async function worldSetInterval({ ms }, opts = {}) {
  return post('/role/auto-intent', { tickIntervalMs: Math.round(Number(ms) || 0) }, opts);
}

/** 手动推进一步（调试用，等价浏览器里的「步进」按钮） */
export async function worldTick(opts = {}) {
  return post('/api/simulation/tick', {}, opts);
}

// ── 她的状态（专属页「她在干什么」实时卡，走面板代理，不暴露 token/跨域）──

/** 她：地点/当前动作/情绪/今日计划。顺手把 location id 翻成中文显示名（locationName），页面直接用 */
export async function herStatus(opts = {}) {
  const h = await post(`/api/characters/${encodeURIComponent(ROLE())}`, undefined, { ...opts, method: 'GET' });
  try {
    const maps = await nameMap(opts);
    if (h?.state?.location) h.state.locationName = maps.locations[h.state.location] || h.state.location;
  } catch { /* 名字表是锦上添花，失败不影响主数据 */ }
  return h;
}

/** 她最近的 10 条事件流 */
export async function herEvents(opts = {}) {
  return post(`/api/events?actorId=${encodeURIComponent(ROLE())}&limit=10`, undefined, { ...opts, method: 'GET' });
}

/**
 * 她的时间线 = 面板记的决策流（她说了什么/去了哪，第一人称）+ WorldX 原生事件流。
 * WorldX 的 /api/events 只有引擎类型名（dialogue/movement，没有内容），她真正想说什么
 * 只有面板知道——页面以决策流为主、世界事件为辅。
 */
export async function herTimeline(opts = {}) {
  const list = await herEvents(opts);
  return { list, mine: readState().worldx?.decisions || [] };
}

// ── 名字表（可读化）：WorldX 回调里的 location/actor 都是英文 id（viewing_platform、chenbo），
// 直接写进记忆、显示在页面上没法读。这里拿 /api/world/locations + /api/characters 的中文显示名
// 建一张 id→名 的表。世界内容只在重新 select 时才变，缓存 10 分钟足够；拉不到就用旧表，再没有就原样显示 id。
let nameMapCache = { at: 0, locations: {}, actors: {} };
const MAP_TTL = 10 * 60_000;
const pickNames = (list) => Object.fromEntries((Array.isArray(list) ? list : [])
  .map((x) => [x?.id, x?.name || x?.nickname]).filter(([k, v]) => k && v));

async function nameMap(opts = {}) {
  if (Date.now() - nameMapCache.at < MAP_TTL) return nameMapCache;
  try {
    const [locs, chars] = await Promise.all([
      post('/api/world/locations', undefined, { ...opts, method: 'GET' }),
      post('/api/characters', undefined, { ...opts, method: 'GET' }),
    ]);
    nameMapCache = { at: Date.now(), locations: pickNames(locs), actors: pickNames(chars) };
  } catch {
    // 失败也别每 tick 连打两发：把时间戳拨到半分钟前，下轮再试
    nameMapCache.at = Date.now() - MAP_TTL / 2;
  }
  return nameMapCache;
}

/** 强制刷新名字表（面板 /api/worldx/map 代理用） */
export async function worldMap(opts = {}) {
  nameMapCache.at = 0;
  return nameMap(opts);
}

// ── 会话启停（状态机 idle → active → suspended → idle/error）──

/** 开会话。已 active 幂等返回；关闭总开关时什么都不做（现网不受影响） */
export async function startSession({ slot, intent, now = Date.now(), fetchFn, postFn } = {}) {
  if (!ON()) return { ok: false, summary: 'WorldX 总开关关着' };
  const st = readState();
  if (st.worldx?.status === 'active') return { ok: true, summary: '会话已在进行' };
  const doPost = postFn || ((p, b) => post(p, b, { fetchFn }));
  try {
    const res = await doPost('/role/activate', {
      role: ROLE(), intent: intent || '', slot_label: String(slot?.label || ''),
    });
    writeState({
      ...st,
      worldx: {
        ...DEFAULT_WORLDX_STATE, ...st.worldx,
        status: 'active', worldMode: null, sessionId: res?.sessionId ?? null,
        startedAt: now, sessionEnd: Number(slot?.end) || null,
        intent: intent || '', fails: 0,
      },
    });
    logAction({ kind: 'worldx', source: 'worldx', detail: `🏘️ 去小镇走走：${intent || '随便逛逛'}` });
    if (Array.isArray(res?.missedEvents) && res.missedEvents.length) void ingestMissed(res.missedEvents).catch(() => { });
    return { ok: true, summary: `小镇会话开启：${intent || ''}` };
  } catch (e) {
    logAction({ kind: 'error', source: 'worldx', ok: false, error: e.message, detail: `小镇会话没开成：${e.message}` });
    return { ok: false, summary: e.message };
  }
}

/** 挂起。通知失败也本地标记 suspended，WorldX 侧靠超时自愈 */
export async function suspend({ reason = '', now = Date.now(), fetchFn, postFn } = {}) {
  const st = readState();
  if (st.worldx?.status !== 'active') return { ok: true, summary: '没在会话中' };
  const cfg = readConfig().worldx || {};
  const idleMode = cfg.idleMode === 'frozen' ? 'frozen' : 'digesting';
  const doPost = postFn || ((p, b) => post(p, b, { fetchFn }));
  try {
    await doPost('/role/suspend', {
      role: ROLE(), reason, idleMode, digestInterval: Number(cfg.digestIntervalHours) || 24,
    });
    writeState({
      ...st,
      worldx: {
        ...st.worldx, status: 'suspended', worldMode: idleMode,
        suspendedAt: now, suspendReason: reason,
      },
    });
    logAction({ kind: 'worldx', source: 'worldx', detail: `🏘️ 小镇会话挂起（${reason}），世界切${idleMode === 'frozen' ? '冻结' : '离屏摘要'}模式` });
    return { ok: true, summary: `挂起：${reason}` };
  } catch (e) {
    writeState({
      ...st,
      worldx: {
        ...st.worldx, status: 'suspended', worldMode: idleMode,
        suspendedAt: now, suspendReason: `${reason}(local_fallback)`,
      },
    });
    return { ok: false, summary: e.message };
  }
}

/** 恢复：置 active + 吃缺席期产物（digest 摘要 / missedEvents 逐事件回放） */
export async function resume({ intent, now = Date.now(), fetchFn, postFn } = {}) {
  if (!ON()) return { ok: false, summary: 'WorldX 总开关关着' };
  const st = readState();
  const doPost = postFn || ((p, b) => post(p, b, { fetchFn }));
  try {
    const res = await doPost('/role/activate', {
      role: ROLE(), intent: intent || st.worldx?.intent || '', resuming: true,
    });
    writeState({
      ...st,
      worldx: {
        ...DEFAULT_WORLDX_STATE, ...st.worldx, status: 'active', worldMode: null, fails: 0,
        startedAt: now, intent: intent || st.worldx?.intent || '',
      },
    });
    if (res?.digest) ingestDigest(String(res.digest));
    if (Array.isArray(res?.missedEvents) && res.missedEvents.length) void ingestMissed(res.missedEvents).catch(() => { });
    logAction({ kind: 'worldx', source: 'worldx', detail: `🏘️ 回到小镇：${intent || st.worldx?.intent || '接着逛逛'}` });
    return { ok: true, summary: '小镇会话已恢复' };
  } catch (e) {
    logAction({ kind: 'error', source: 'worldx', ok: false, error: e.message, detail: `小镇会话没恢复：${e.message}` });
    return { ok: false, summary: e.message };
  }
}

/** 降级：通知 WorldX 该角色切回原生 Simulation，本地标 error */
export async function fallbackToNative({ now = Date.now(), fetchFn, postFn } = {}) {
  const st = readState();
  const doPost = postFn || ((p, b) => post(p, b, { fetchFn }));
  try { await doPost('/role/fallback', { role: ROLE() }); } catch { /* 本地标记即可 */ }
  writeState({
    ...readState(), // 上面 post 期间可能有别的写入，重读一次
    worldx: { ...st.worldx, status: 'error', fallbackAt: now },
  });
  logAction({ kind: 'worldx', source: 'worldx', ok: false, detail: '🏘️ 小镇角色切回原生 Simulation（降级）' });
}

// ── tick 回调：/worldx/agent-decide 的核心 ────────────────────

const lastTickAt = new Map(); // role → 上次处理的秒（同秒重复只处理第一次）

/** 限频判定（纯函数式，store 可注入）：同角色同一秒的第二次回调返回 true */
export function tickDup(role, now = Date.now(), store = lastTickAt) {
  const sec = Math.floor(now / 1000);
  const prev = store.get(role);
  if (prev === sec) return true;
  store.set(role, sec);
  return false;
}

/**
 * 处理一次 tick。返回同构的 { action, content, target }；任何失败都降级 { action:'wait' }，
 * 绝不把异常抛回给 WorldX（那会打断别的 NPC 决策）。
 *
 * opts 注入给测试：brainApi（worldDecide）、now、fetchFn、postFn。
 */
export async function handleCallback(body, { brainApi, now = Date.now(), fetchFn, postFn } = {}) {
  const cfg = readConfig().worldx || {};
  if (!ON()) return { action: 'wait', reason: 'disabled' };
  // dialogue 模式：WorldX 一句话一轮地要台词，不是 tick。跳过同秒限频与记忆写入，
  // 只借 brain 出话，否则一轮对话会把记忆流刷爆、第二句还被限频吃掉。
  const dialogueOnly = body?.mode === 'dialogue';
  const role = String(body?.role || '');
  if (role && role !== ROLE()) return { action: 'wait', reason: 'role_mismatch' };
  if (!dialogueOnly && tickDup(role || ROLE(), now)) return { action: 'wait', reason: 'rate_limited' };

  const st = readState();
  if (st.worldx?.status !== 'active') return { action: 'wait', reason: 'not_in_session' };

  // 时钟竞态：过期/乱序的 tick 不吃。simTime 是仿真时间，只做「比上次旧就丢」的比较
  const simTime = Date.parse(body?.simTime || '');
  if (Number.isFinite(simTime) && st.worldx.lastCallbackAt && simTime < Date.parse(st.worldx.lastCallbackAt)) {
    return { action: 'wait', reason: 'stale' };
  }

  const decide = brainApi || (await import('./qq/brain.mjs')).worldDecide;
  try {
  // 1. 感知 → 记忆（状态照常进，带前缀 + physical 域标签，不带 keys）
  //    写之前先拿名字表：英文 id 翻成中文显示名再落库，记忆和喂给大脑的观察都可读
  const maps = await nameMap({ fetchFn });
  const observations = perceptionToMemory(body?.perception, { maps, role: ROLE() });
    if (!dialogueOnly) {
      for (const obs of observations) {
        memory.add({
          kind: 'watch', domain: 'physical', source: 'worldx',
          imp: obs.imp, text: obs.text, keys: [],
        });
      }
      // 2. 技巧走窄口：感知里带的心得（type=reflection/lesson）经 socialexp 写回，不进人设
      for (const tip of socialTips(body?.perception)) socialexp.add(tip, 'wx');
    }

    // 3. 调 brain 出动作（独立超时，不走 QQ 发送链路）
    const action = await withTimeout(
      Promise.resolve(decide({
        perception: observations,
        context: body?.perception?.context || {},
        nearby: body?.perception?.nearby || [],
        location: body?.perception?.location || '',
        simTime: body?.simTime || '',
        slot: st.worldx.intent,
      })),
      cfg.callbackTimeoutMs || TIMEOUT(),
    );
    const out = normalizeAction(action);
    // 引擎菜单白名单：模型编的目标直接作废成 wait，不记决策流也不落记忆
    if (bogusTarget(out, body?.perception?.context?.actionMenu)) {
      logAction({ kind: 'worldx', source: 'worldx', detail: `⏭ 决策目标「${out.target}」不在引擎菜单里，作废待机` });
      out.action = 'wait';
      out.content = '';
      out.target = '';
    }
    // 她自己的决策 → 记忆（只记 speak：她说的原话比引擎动作名有记忆价值得多）；
    // 全部动作（除 wait）进决策流，小镇页「她在干什么」直接显示她说的话，不再显示 dialogue/movement 这种类型名
    const dText = decisionText(out, maps, body?.perception?.location || '');
    const fresh = readState();
    const prevDecisions = Array.isArray(fresh.worldx?.decisions) ? fresh.worldx.decisions : [];
    const decisions = decisionTextNew(prevDecisions, dText)
      ? [{ at: body?.simTime || new Date(now).toISOString(), act: out.action, text: dText, said: out.action === 'speak' ? out.content : '' }, ...prevDecisions].slice(0, 40)
      : prevDecisions;
    if (!dialogueOnly && out.action === 'speak' && dText) {
      memory.add({ kind: 'watch', domain: 'physical', source: 'worldx', imp: 2, text: `${PREFIX}${dText}`, keys: [] });
    }
    writeState({
      ...fresh,
      worldx: { ...fresh.worldx, fails: 0, lastCallbackAt: body?.simTime || new Date(now).toISOString(), decisions },
    });
    return out;
  } catch (e) {
    const st2 = readState();
    const fails = (st2.worldx?.fails || 0) + 1;
    writeState({ ...st2, worldx: { ...st2.worldx, fails } });
    logAction({ kind: 'error', source: 'worldx', ok: false, error: e.message, detail: `回调决策失败（${fails}/${FAIL_LIMIT}）：${e.message}，角色原地待机` });
    if (fails >= FAIL_LIMIT) await fallbackToNative({ now, fetchFn, postFn });
    return { action: 'wait', reason: 'brain_unavailable' };
  }
}

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worldx 回调超时 ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** 只认白名单动作，缺字段补空；模型胡说也回合法的 wait */
/**
 * 决策目标白名单：actionMenu 是引擎给的「此刻真实存在的地点/人/物件」，模型偶发会编一个
 * 看着像但其实不存在的 id（实测 camera_spot）。编的目标引擎那边 resolveId 落空、原地散步，
 * 面板这边却记了条假动作，两边就对不上了。菜单里没有的目标一律作废。
 * 只做 includes：菜单同时写了中文名和英文 id，两种都可放行；没菜单（dialogue/测试）时不拦。
 */
export function bogusTarget(out, menu) {
  const m = String(menu || '').trim();
  const t = String(out?.target || '').trim();
  if (!m || !t || out?.action === 'wait' || out?.action === 'idle') return false;
  return !m.includes(t);
}

function normalizeAction(a) {
  const OK = new Set(['speak', 'move', 'explore', 'take', 'wait']);
  const type = String(a?.action || '').toLowerCase();
  const content = String(a?.content || '').slice(0, 200);
  const target = String(a?.target || '').slice(0, 60);
  // 模型偶发把「想搭话」标成 wait，却已经写好台词和对象（实测：wait + content + target=陈伯）。
  // WorldX 收到 wait 只会发呆、台词永远出不来；有台词+有对象就当 speak，别浪费这次决策。
  const action = type === 'wait' && content && target
    ? 'speak'
    : (OK.has(type) ? type : 'wait');
  return { action, content, target };
}

/**
 * 她的决策 → 可读的一句话（记忆 + 小镇页决策流共用）。
 * 引擎回显只有残缺的动作名（「和char_xxx聊天」「前往main_area」），她真正说了什么、要去哪，
 * 只有面板的回调结果知道——记忆里「她自己想的内容」从这里来，不从引擎事件来。
 * wait 不产出（发呆不值得记）；id 照例翻显示名。
 */
function decisionText(out, maps = {}, location = '') {
  const L = maps.locations || {}, A = maps.actors || {};
  const where = L[location] || location || '';
  const tgt = A[out.target] || out.target || '';
  switch (out.action) {
    case 'speak': {
      const said = `对${tgt && tgt !== out.content ? tgt : '旁边的人'}说：「${out.content}」`;
      return where && !said.includes(where) ? `我在${where}，${said}` : `我${said}`;
    }
    case 'move': return `我走去${L[out.target] || out.target || '别处'}`;
    case 'explore': return `我在${where || '附近'}四处看了看`;
    case 'take': return `我拿起了${out.target || '点东西'}`;
    default: return '';
  }
}

/** 决策流去重：和上一条一模一样就不记（页面和记忆都少一堆复读） */
function decisionTextNew(list, text) {
  return text && (!list.length || list[0].text !== text);
}

// ── 感知转记忆 / 缺席期产物 ───────────────────────────────────

/** 事件严重度：冲突高、日常低。只估个大概，imp 不参与检索权重 */
function estimateImp(evt) {
  const s = `${evt?.type || ''} ${evt?.content || evt?.text || ''}`;
  if (/conflict|argue|fight|冲突|吵|争执/.test(s)) return 4;
  if (/dialogue|对话|说|聊/.test(s)) return 2;
  return 1;
}

// 15 分钟去重表：同一句话/同一件事每个 tick 都会重发一遍，不拦的话记忆流全是复读机
const recentSeen = new Map(); // text → 首次见到的时间戳
const SEEN_TTL = 15 * 60_000;
function seenRecently(text, seen = recentSeen, now = Date.now()) {
  if (seen.size > 800) for (const [k, t] of seen) { if (now - t > SEEN_TTL) seen.delete(k); else break; }
  if ((now - (seen.get(text) || 0)) < SEEN_TTL) return true;
  seen.set(text, now);
  return false;
}

/**
 * 噪音过滤：WorldX 每个 tick 都会发一堆不值得记的流水账（实测 2026-12-01）。
 *  - 动作生命周期事件（action_start / action_end）：引擎的机械回执
 *  - NPC 动作状态（「正在help_water_the_plot」/ 裸的 snake_case 动作 id）：
 *    这是「他此刻在干什么」的进度条，不是话；type 还常带 dialogue，曾被当成台词记进记忆
 *  - 她自己的动作回显（actor === role）：她做了什么由面板的决策记录负责（decisionText），
 *    引擎回显只有残缺的动作名（「和char_xxx聊天」），两头都记还会重复
 */
function noteworthy(evt, role = '') {
  const type = String(evt?.type || '');
  const content = String(evt?.content || evt?.text || evt?.detail || '').trim();
  if (!content) return false;
  if (/action_(start|end)$/.test(type) || /^(action_(start|end))$/.test(content)) return false;
  if (/^正在[\w\-\s]{0,40}$/.test(content) && /[a-z]/i.test(content)) return false; // 「正在xxx」进度条
  if (/^[a-z]+(_[a-z]+)+$/.test(content)) return false; // 裸 snake_case 动作 id（post_dialogue 这类）
  if (role && String(evt?.actor || evt?.who || evt?.actorId || '').trim() === role) return false;
  return true;
}

/**
 * 一条事件翻成她亲眼看到的一句话（可读化）：
 *  - actor / location 的英文 id 翻成世界里的中文显示名（maps 由 nameMap 提供），翻不到原样显示 id
 *  - 对话类事件（type 带 dialogue/talk）用「」引台词；其余当见闻直接接
 *  - 正文里出现的 id（地点/人名）也顺手翻掉（「前往main_area」→「前往主区域」）
 *  - location 只在正文没提到时补，免得每条都「在集市在集市」；正文已含人名就不再前缀人名
 */
function formatEvent(evt, location, maps = {}, role = '') {
  const L = maps.locations || {}, A = maps.actors || {};
  const raw = String(evt?.actor || evt?.who || evt?.actorId || '').trim();
  const myName = role ? (A[role] || role) : '';
  const actor = !raw ? '' : raw === role ? '我' : (A[raw] || raw);
  let content = String(evt?.content || evt?.text || evt?.detail || '').replace(/\s+/g, ' ').trim();
  // 正文里出现的 id 翻成显示名；长的先换，防止 main_area 抢了 main_area_pier 的前缀
  for (const [id, name] of Object.entries({ ...L, ...A }).sort((a, b) => b[0].length - a[0].length)) {
    if (id && content.includes(id)) content = content.split(id).join(name);
  }
  if (!content) return '';
  const locName = L[location] || location || '';
  const where = locName && !content.includes(locName) ? `在${locName}` : '';
  const talky = /dialogue|talk|chat|对话|发言/i.test(String(evt?.type || ''));
  const body = talky ? `说：「${content}」` : content;
  // 正文已经是整句、自带人名（动作事件常这样）就不再前缀，免得「陈伯，陈伯在修渔网」
  const mentioned = actor && content.includes(actor === '我' ? myName : actor);
  if (mentioned) return where ? `${where}，${content}` : content;
  const head = [where, actor].filter(Boolean).join('，');
  if (!head) return body;
  // 有人名时话头直接接动词（「在集市，陈伯说：」）；没人名时补逗号（「在集市，天色暗了」）
  return actor ? `${head}${body}` : `${head}，${body}`;
}

/** 感知包 → 记忆条目（纯函数，导出供测）。
 *  先过滤噪音（noteworthy）、15 分钟去重（seen 可注入），再翻名字；最多 5 条；
 *  正文带「小世界·」前缀（护栏，mind.mjs 据此隔离虚构） */
export function perceptionToMemory(perception, { maps = {}, role = '', seen } = {}) {
  const location = String(perception?.location || '');
  const events = Array.isArray(perception?.events) ? perception.events : [];
  const out = [];
  for (const e of events) {
    if (out.length >= MAX_OBS) break;
    if (!noteworthy(e, role)) continue;
    const body = formatEvent(e, location, maps, role);
    if (!body || body.length <= 1) continue;
    if (seenRecently(body, seen)) continue;
    out.push({ text: `${PREFIX}${body}`, imp: estimateImp(e) });
  }
  return out;
}

/** 带心得性质的事件 → 社交经验（source='wx'）。只收对话悟出的处世战术，不收流水账 */
function socialTips(perception) {
  const events = Array.isArray(perception?.events) ? perception.events : [];
  return events
    .filter((e) => /reflection|lesson|心得|悟/.test(String(e?.type || '')))
    .map((e) => String(e?.content || e?.text || '').replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 8 && t.length <= 80);
}

/** 缺席期的逐事件回放：走同一条感知转记忆链（带名字表，一样可读） */
export async function ingestMissed(events, opts = {}) {
  let n = 0;
  const maps = await nameMap(opts);
  for (const o of perceptionToMemory({ events, location: '' }, { maps, role: ROLE() })) {
    memory.add({ kind: 'watch', domain: 'physical', source: 'worldx', imp: o.imp, text: o.text, keys: [] });
    n++;
  }
  return n;
}

/** 离屏摘要：一次 LLM 概括成的一段话，落 1 条低 imp 记忆（§4.9） */
export function ingestDigest(digest) {
  const text = String(digest || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!text) return null;
  const e = memory.add({
    kind: 'watch', domain: 'physical', source: 'worldx', imp: 2,
    text: `${PREFIX}缺席期间镇上的事：${text}`, keys: [],
  });
  if (e) logAction({ kind: 'worldx', source: 'worldx', detail: '🏘️ 回到小镇，听说了一些她不在时的事' });
  return e;
}
