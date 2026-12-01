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

/** WorldX HTTP 客户端：Bearer + 独立超时。fetchFn 注入给测试 */
export async function post(path, body, { fetchFn = fetch, timeout = TIMEOUT(), base = WX_BASE(), token = WX_TOKEN() } = {}) {
  if (!base) throw new Error('还没配 WorldX 地址（面板「WorldX」里填 baseUrl）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`WorldX ${path} 返回 ${res.status}`);
    return await res.json().catch(() => ({}));
  } finally { clearTimeout(timer); }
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
    logAction({ kind: 'plan', source: 'worldx', detail: `🏘️ 去小镇走走：${intent || '随便逛逛'}` });
    if (Array.isArray(res?.missedEvents) && res.missedEvents.length) ingestMissed(res.missedEvents);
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
    logAction({ kind: 'plan', source: 'worldx', detail: `🏘️ 小镇会话挂起（${reason}），世界切${idleMode === 'frozen' ? '冻结' : '离屏摘要'}模式` });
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
    if (Array.isArray(res?.missedEvents) && res.missedEvents.length) ingestMissed(res.missedEvents);
    logAction({ kind: 'plan', source: 'worldx', detail: `🏘️ 回到小镇：${intent || st.worldx?.intent || '接着逛逛'}` });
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
  logAction({ kind: 'plan', source: 'worldx', ok: false, detail: '🏘️ 小镇角色切回原生 Simulation（降级）' });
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
    const observations = perceptionToMemory(body?.perception);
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
    const fresh = readState();
    writeState({
      ...fresh,
      worldx: { ...fresh.worldx, fails: 0, lastCallbackAt: body?.simTime || new Date(now).toISOString() },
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

// ── 感知转记忆 / 缺席期产物 ───────────────────────────────────

/** 事件严重度：冲突高、日常低。只估个大概，imp 不参与检索权重 */
function estimateImp(evt) {
  const s = `${evt?.type || ''} ${evt?.content || evt?.text || ''}`;
  if (/conflict|argue|fight|冲突|吵|争执/.test(s)) return 4;
  if (/dialogue|对话|说|聊/.test(s)) return 2;
  return 1;
}

/** 一条事件翻成她亲眼看到的一句话；location 只在没提到时补，免得每条都「在集市在集市」 */
function formatEvent(evt, location) {
  const actor = String(evt?.actor || evt?.who || '').trim();
  const content = String(evt?.content || evt?.text || evt?.detail || '').replace(/\s+/g, ' ').trim();
  if (!content) return '';
  const where = location && !content.includes(String(location)) ? `在${location}` : '';
  return `${where}${actor ? `${where ? '，' : ''}${actor}` : ''}：${content}`.replace(/^：/, '');
}

/** 感知包 → 记忆条目（纯函数，导出供测）。events 最多 5 条；正文带「小世界·」前缀 */
export function perceptionToMemory(perception) {
  const location = String(perception?.location || '');
  const events = Array.isArray(perception?.events) ? perception.events : [];
  return events
    .map((e) => ({ text: `${PREFIX}${formatEvent(e, location)}`, imp: estimateImp(e) }))
    .filter((o) => o.text.length > PREFIX.length + 1)
    .slice(0, MAX_OBS);
}

/** 带心得性质的事件 → 社交经验（source='wx'）。只收对话悟出的处世战术，不收流水账 */
function socialTips(perception) {
  const events = Array.isArray(perception?.events) ? perception.events : [];
  return events
    .filter((e) => /reflection|lesson|心得|悟/.test(String(e?.type || '')))
    .map((e) => String(e?.content || e?.text || '').replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 8 && t.length <= 80);
}

/** 缺席期的逐事件回放：走同一条感知转记忆链 */
export function ingestMissed(events) {
  let n = 0;
  for (const o of perceptionToMemory({ events, location: '' })) {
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
  if (e) logAction({ kind: 'plan', source: 'worldx', detail: '🏘️ 回到小镇，听说了一些她不在时的事' });
  return e;
}
