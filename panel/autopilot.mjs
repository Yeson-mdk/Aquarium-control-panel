#!/usr/bin/env node
/**
 * 自动养号（autopilot）
 *
 * 跑在面板进程里（launchd 托管，开机自启）。逻辑：
 *  1. 每天给选中的几个「时辰」各抽一个随机时间点，作为今天的刷 B站 计划；
 *     每个时辰还有一定概率直接跳过 —— 真人不会每天准点打卡。
 *  2. 每 30 秒检查一次：到点了就开一轮「刷 B站」：
 *     挑视频 → 打开详情翻评论 → 用播放心跳真的「看」一段 → 随缘点赞 / 分享 / 评论。
 *  3. 电脑睡着时 setTimeout 不走，醒来后：时辰还没过就补跑，过了就记为「错过」。
 *  4. 碰到风控码（-352/-412/-799…）立即收手，冷却 2 小时。
 *
 * 也可以命令行单独跑一轮：node autopilot.mjs run
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import * as bili from './bili.mjs';
import * as llm from './llm.mjs';
import * as notify from './notify.mjs';
import * as qq from './qq/index.mjs';
import * as mind from './mind.mjs';
import * as memory from './memory.mjs';
import * as social from './social.mjs';
import * as lingo from './lingo.mjs';
import * as worldx from './worldx.mjs';
import { alert } from './alert.mjs';
import {
  ROOT, SHICHEN, localDate, logAction, todayCounts, addTask, addReview as addReviewRaw, readReview, updateReview,
  readConfig, readState, writeState, readActions, readJsonl, appendJsonl, FILES, nowIso, readTasks,
  ACTION_NAMES, blockedFor, addBlock, readVip, writeVip, updateTask, addWish, readPause,
} from './store.mjs';

const TICK_MS = 30_000;
const SRC = 'auto';
// 跨会话发送任务：建了没人执行 / 执行到一半进程没了，都不能永远躺在任务箱
const MEDIA_PENDING_MS = 2 * 60_000;  // 建了 2 分钟还没被认领＝执行器没接上
const MEDIA_STALE_MS = 15 * 60_000;   // 执行中 15 分钟没结果＝卡死或进程重启（整首歌最长 180 秒，够宽）

// ─── 待审：进队列的同时在 QQ 里叫号主一声 ─────────────────────
function addReview(x) {
  const r = addReviewRaw(x);
  notify.notifyReview(r).catch(() => {}); // 提醒失败不影响主流程，下次聊天她照样会问
  return r;
}

/** 按 id（或前 6 位）找一条还没处理的待审 */
export function findPendingReview(idOrPrefix) {
  const key = String(idOrPrefix || '').replace(/^#/, '').trim();
  if (!key) return null;
  const hits = readReview().filter((x) => x.status === 'pending' && x.id.startsWith(key));
  if (hits.length > 1) throw new Error(`#${key} 对上了好几条，多给几位`);
  return hits[0] || null;
}

/** 审过了，发出去。面板按钮和 QQ 里的她（review.mjs）共用这一份 */
export async function approveReview(id, newText, by = 'panel') {
  const r = findPendingReview(id);
  if (!r) throw new Error('这条已经处理过了，或者找不到');
  const text = String(newText ?? r.text).trim();
  if (!text) throw new Error('内容是空的');
  const src = by === 'bot' ? 'bot' : 'auto';
  if (r.kind === 'comment') {
    const res = await bili.postComment({ bvid: r.payload.bvid, message: text });
    logAction({ kind: 'comment', source: src, target: r.payload.bvid, title: r.payload.title, detail: text });
    updateReview(r.id, { status: 'posted', text, rpid: res.rpid, by });
    return { kind: r.kind };
  }
  if (r.kind === 'reply') {
    const p = r.payload;
    await bili.postComment({ oid: p.oid, type: p.type, message: text, rootRpid: p.root, parentRpid: p.rpid });
    logAction({ kind: 'reply_comment', source: src, target: p.rpid, title: p.said, detail: text.slice(0, 120) });
    updateReview(r.id, { status: 'posted', text, by });
    return { kind: r.kind };
  }
  if (r.kind === 'diary') {
    const res = await publishDiary(text, src, { force: true });
    updateReview(r.id, { status: 'posted', text, url: res.url, by });
    return { kind: r.kind, url: res.url };
  }
  throw new Error(`不认识的待审类型：${r.kind}`);
}

export function rejectReview(id, by = 'panel') {
  const r = findPendingReview(id);
  if (!r) throw new Error('这条已经处理过了，或者找不到');
  updateReview(r.id, { status: 'rejected', by });
  return { kind: r.kind };
}

// ─── 运行时状态（给面板实时展示）───────────────────────────
const live = {
  running: false,
  startedAt: null,
  reason: '',
  step: '',
  video: null, // { bvid, title, owner, played, target }
  done: 0,
  planned: 0,
};
let abortCtl = null;
let lastTick = Date.now();
let timer = null;
// 3.2 重排时机的状态：上一拍有没有在叫停 / 见过的最新 bot 任务时间
let wasPaused = false;
let needsAlertDay = ''; // D1 需求告警：每天最多检查一次（alert.mjs 内还有 6h 去抖，双保险）
let seenBotTaskAt = 0;

/** 定时任务（约定 appointment + 11-18 新 job 的 watch/task）都不算「号主又派了新活」，不参与时辰重排。
 *  口径跟 qq/appoint.mjs 的 isJob 保持一致：type 是 appointment 或 job 都排除。
 *  漏掉 job 会让「建一个看视频/交后台的定时任务」误触发 replan，下午平白重排一次还烧一次模型调用。 */
const REPLAN_JOB_TYPES = new Set(['appointment', 'job']);
export function isReplanBotTask(t) {
  return !REPLAN_JOB_TYPES.has(t?.type) && t?.executor === 'bot' && t?.status === 'pending';
}

// ─── 线下小镇：会话挂起判定（纯函数，便于测试）──────────────────
const PREEMPT_WINDOW_MS = 15 * 60_000; // 约定还有 15 分钟到点就开始给小镇收手，别到时候抢不走

/** 有没有 3.5 的到期约定要赶（只看 bot Executable 的 pending job/appointment，到点时间在窗口内） */
export function dueTaskSoon(tasks, now = Date.now(), windowMs = PREEMPT_WINDOW_MS) {
  return tasks.some((t) => {
    if (t?.executor !== 'bot' || t?.status !== 'pending') return false;
    if (!REPLAN_JOB_TYPES.has(t.type)) return false; // 只看 appointment/job 这类定时约定，普通派活不抢
    const at = Number(t.at || t.dueAt) || 0;
    return at >= now - 60_000 && at <= now + windowMs; // 刚过点的也算（让它先赴约再回来）
  });
}

/**
 * 会话该不该挂起、什么原因。纯函数，tick 和测试共用。
 * 优先级：号主叫停 > 3.5 约定抢占 > 时辰到点 > token 预算触顶 > 单会话时长上限。
 * 返回 null 表示继续跑。
 */
export function worldxSuspendReason(wx, now = Date.now(), cfg = readConfig(), { due = false, wxTokens = 0, paused = false } = {}) {
  if (wx?.status !== 'active') return null;
  if (paused) return 'owner_pause';
  if (due) return 'due_task_preempt';
  const wcfg = cfg.worldx || {};
  if (wcfg.enableWorldXSession !== true) return 'config_off';
  if (wx.sessionEnd && now >= Number(wx.sessionEnd)) return 'timeslot_end';
  const budget = Number(wcfg.tokenBudgetPerSession) || 0;
  if (budget > 0 && wxTokens - (Number(wx.tokenBaseline) || 0) >= budget) return 'token_budget';
  const maxMin = Number(wcfg.maxSessionMinutes) || 0;
  if (maxMin > 0 && wx.startedAt && now - Date.parse(wx.startedAt) >= maxMin * 60_000) return 'session_timeout';
  return null;
}

export function liveStatus() {
  return { ...live, video: live.video ? { ...live.video } : null };
}

// ─── 随机工具 ──────────────────────────────────────────────
const rand = (a, b) => a + Math.random() * (b - a);
const randInt = (a, b) => Math.floor(rand(a, b + 1));
const chance = (p) => Math.random() < p;
function weightedPick(weights) {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  let r = Math.random() * entries.reduce((s, [, w]) => s + w, 0);
  for (const [k, w] of entries) { if ((r -= w) <= 0) return k; }
  return entries[0]?.[0];
}

import { ensurePlan, markExpired, morningPlan, recordSlotFeedback, diaryPublishedToday } from './plan.mjs'; // 计划的生成和重排在 plan.mjs；执行（executeSlot）留在这边
// 拆分（2026-11-13）后的外部消费面不变：panel 和测试还从 autopilot 拿这些，转出口兜住
export { todayPlan, replanToday, morningPlan, recordSlotFeedback } from './plan.mjs';

// ─── 序10 事件钩子：imp≥4 的外来大事入流 → 即时轻反思 + 重排今日计划 ────────
// 注入到 memory.add（放那边会跟 mind/plan 循环依赖）。只认 memory.add({..., hook:true, imp>=4})。
// 重排自带每天 2 次闸；轻反思自带每天 2 次闸。养号关着（mindOn false）时整条跳过。
memory.setImportantHook(async (entry) => {
  if (!mind.mindOn()) return;
  try { await mind.reflectOnEvent(entry); } catch (e) { console.error('[autopilot] 事件轻反思没跑成：', e.message); }
  // 正刷视频时不重排（跑一半的会话不该被外部事件插队），等下一班 tick；重排闸也在 morningPlan 里兜着
  if (live.running) return;
  try { await morningPlan({ replan: true }); } catch (e) { console.error('[autopilot] 事件触发的重排没跑成：', e.message); }
});


/** 按晨间计划执行一个时辰：rest 歇着、diary/check 走专项、其余交给 runSession */
export async function executeSlot(slot) {
  if (slot.type === 'rest') {
    logAction({ kind: 'plan', source: SRC, detail: `${slot.label}排的是歇着，这轮不刷` });
    return { ok: true, summary: '按计划歇着' };
  }
  let r;
  try {
    if (slot.type === 'diary') r = { ok: true, summary: await diaryNow() };
    else if (slot.type === 'check') r = { ok: true, summary: await inboxNow() };
    // B1/B2 内部行为：不刷B站不对外，产一条 kind:self 记忆即止（mind 里落计数 logAction，planTypeBlocked 查）
    else if (slot.type === 'reflect_self') r = await mind.reflectSelf(slot, Date.now());
    else if (slot.type === 'idle_wander') r = await mind.idleWander(slot, Date.now());
    // 线下小镇：开会话（或从上次的挂起恢复），会话在 WorldX 侧按 tick 跑，tick 负责到点挂起
    else if (slot.type === 'worldx_session') {
      if (readConfig().worldx?.enableWorldXSession !== true) {
        // L5 软回滚：总开关关着，这一格按歇着算，不接世界、不烧 token
        logAction({ kind: 'plan', source: SRC, detail: `${slot.label}排了线下小镇，但小镇总开关关着，按歇着算` });
        r = { ok: true, summary: '小镇总开关关着，按歇着算' };
      } else {
        const st = readState();
        const res = st.worldx?.status === 'suspended'
          ? await worldx.resume({ intent: slot.goal })  // 恢复：吃缺席摘要 / 事件回放
          : await worldx.startSession({ slot, intent: slot.goal, now: Date.now() });
        r = { ok: res.ok !== false, summary: res.summary || '' };
        if (r.ok) {
          // 计今天的成功次数：planTypeBlocked 靠这条挡「每天最多 1 格」
          logAction({ kind: 'worldx_session', source: 'worldx', detail: `${slot.label}去小镇走走${slot.goal ? `：${slot.goal}` : ''}` });
          // token 基线：从这一刻起算本次会话预算，触顶由 tick 挂起
          const st2 = readState();
          writeState({ ...st2, worldx: { ...st2.worldx, tokenBaseline: llm.usageView()?.byTag?.worldx?.tokens || 0 } });
        }
      }
    }
    // browse 不带 directive：走 mind.planSession，她自己想看什么看什么
    else r = await runSession({ reason: `${slot.label} 定时`, slotKey: slot.key, directive: PRESETS[slot.type]?.() || null });
  } catch (e) {
    logAction({ kind: 'error', source: SRC, ok: false, error: e.message, detail: `${slot.label}（${slot.type || '默认'}）没跑成` });
    r = { ok: false, summary: e.message };
  }
  recordSlotFeedback(slot, r.summary);
  return r;
}

// ─── 调度循环 ──────────────────────────────────────────────
export function startScheduler() {
  if (timer) return;
  timer = setInterval(() => tick().catch((e) => {
    console.error('[autopilot]', e);
    alert('autopilot:tick', `后台这一拍没跑完（6 小时内不重复提醒）：${String(e?.message || e).slice(0, 60)}`); // A3 兜底
  }), TICK_MS);
  setTimeout(() => tick().catch(() => {}), 5000);
  console.log('[autopilot] 调度器已启动');
}

/**
 * 找出没兑现的跨会话发送任务：send_media 建完就该立刻执行（tools.queueMedia 里），
 * 但旧版本只建不跑、进程也可能在发送中途重启——这些僵尸得扫出来补送。
 * pending 看建任务时间，in_progress 看 claimedAt（正在发整首歌的最多 180 秒，15 分钟才算卡死）。
 */
export function scanOrphanMedia(now = Date.now(), tasks = readTasks()) {
  return tasks.filter((t) => {
    if (t.type !== 'send_media' || ['done', 'failed', 'cancelled'].includes(t.status)) return false;
    const since = Date.parse(t.status === 'in_progress' ? (t.claimedAt || t.ts || 0) : (t.ts || 0));
    if (!Number.isFinite(since)) return false;
    return now - since > (t.status === 'in_progress' ? MEDIA_STALE_MS : MEDIA_PENDING_MS);
  });
}

/** 把扫出来的僵尸发送任务重新交给执行器；小号没连上就先等着，别把任务直接判死。 */
export function retryOrphanMedia(now = Date.now(), tasks = readTasks(), { ready = () => qq.connected(), run = runTask } = {}) {
  const orphans = scanOrphanMedia(now, tasks);
  if (!orphans.length || !ready()) return [];
  for (const t of orphans) {
    updateTask(t.id, { status: 'pending', claimedAt: null, retryAt: nowIso() });
    logAction({ kind: 'qq', source: SRC, target: t.id, ok: false,
      detail: `📤 跨会话发送卡在${t.status === 'in_progress' ? '执行中' : '排队'}，重新送一次：${String(t.note || t.type).slice(0, 40)}` });
    run({ ...t, status: 'pending' }).catch((e) => updateTask(t.id, { status: 'failed', resultNote: e.message }));
  }
  return orphans;
}

async function tick() {
  const now = Date.now();
  const gap = now - lastTick;
  lastTick = now;
  const cfg = readConfig();
  // 排队的 QQ 提醒：你一开口就补上（不受自动养号开关影响）
  notify.flushPending(readReview).catch(() => {});
  // 约定赴约：扫到期约定，到点主动开口（不受自动养号开关影响，照 flushPending 范式）
  import('./qq/appoint.mjs').then((m) => m.scanDueAppointments(now)).catch((e) => console.error('[autopilot] 约定赴约', e.message));
  // 点播视频失败静默 15 分钟后还没人问 → 主动汇报一次进度（只报一次；被催促则由 brain 当场回应）
  for (const t of notify.scanStalledWatches(now, readTasks())) {
    updateTask(t.id, { progressReported: true }); // 先打标，避免 tick 重入重复报
    notify.reportTask(t, {
      ok: false,
      note: `之前那条视频没看成（${String(t.resultNote || '接口没回').slice(0, 60)}），我先记着，你再发一次我就重看`,
    }).catch(() => {});
  }
  // 跨会话发媒体：建了没执行 / 发到一半进程没了的，自动补送一次
  retryOrphanMedia(now, readTasks());
  if (!live.running) mind.maybeReflect().catch(() => {});
  // D1 需求飙高告警：每天查一次，复用 alert.mjs 的 6h 去抖（同 key 6h 内只报一次）。
  // 触发条件在 needs.mjs：偏离基线 ±N 或连续 N 次同向。告警失败绝不影响主流程。
  const today = localDate();
  if (needsAlertDay !== today) {
    needsAlertDay = today;
    const list = mind.needsAlerts();
    // 合并成一条汇总告警：alert.mjs 的 6h 去抖按 key，原来 5 个不同 key 一次刷 5 条（2026-12-23 00:00）
    if (list.length) {
      const desc = list.map((a) => `${a.label}${a.diff > 0 ? '偏高' : '偏低'}（${Math.round(a.value)}，基线 ${a.baseline}，${a.reason}）`).join('；');
      alert('need:summary', `她最近${desc}，留意下要不要调手感参数`).catch(() => {});
    }
  }
  // 号主叫停了：叫停前就在刷的这一轮也停下（叫停之后他自己点的、派的照做）
  const pause = readPause(now);
  const resumed = wasPaused && !pause; // 3.2 重排时机一：叫停解除了，剩下的时辰重新排
  wasPaused = !!pause;
  // 线下小镇会话挂起（四种原因：叫停 / 3.5 约定抢占 / 时辰到点 / 预算触顶）。
  // 放在 B站 的早退闸之前：小镇是独立会话，B站 没在跑 / 社交在忙也照挂，不能拖到会话跑飞。
  try {
    const wxSt = readState().worldx;
    if (wxSt?.status === 'active') {
      const reason = worldxSuspendReason(wxSt, now, cfg, {
        paused: !!pause,
        due: dueTaskSoon(readTasks(), now),
        wxTokens: llm.usageView()?.byTag?.worldx?.tokens || 0,
      });
      if (reason) await worldx.suspend({ reason, now });
    }
  } catch (e) { console.error('[autopilot] 小镇挂起没跑成', e.message); }
  if (pause) {
    if (live.running && Date.parse(live.startedAt) < Date.parse(pause.at) && !abortCtl?.signal.aborted) {
      stopSession();
      logAction({ kind: 'pause', source: SRC, detail: '号主叫停了，这一轮先收手' });
    }
    return;
  }
  if (!live.running) maybeNightlyDiary(cfg, now).catch((e) => console.error('[autopilot] 日记', e.message));
  if (!cfg.enabled || live.running || social.isBusy()) return;

  // 3.2 重排时机二：号主又派了新活（executor=bot，约定除外），剩下的时辰重排给活让路
  let botTaskAt = 0;
  for (const t of readTasks()) {
    if (isReplanBotTask(t)) botTaskAt = Math.max(botTaskAt, Date.parse(t.ts) || 0);
  }
  let botTaskNew = false;
  if (!seenBotTaskAt) seenBotTaskAt = botTaskAt; // 进程刚起来：先记住现状，别把旧活当新活
  else if (botTaskAt > seenBotTaskAt) { seenBotTaskAt = botTaskAt; botTaskNew = true; }
  if (resumed || botTaskNew) await morningPlan({ replan: true }).catch((e) => console.error('[autopilot] 重排', e.message));

  if (gap > 5 * 60_000) {
    logAction({ kind: 'wake', source: SRC, detail: `电脑醒了（睡了约 ${Math.round(gap / 60_000)} 分钟）` });
  }

  const state = readState();
  if (state.cooldownUntil && now < state.cooldownUntil) return;

  // 隔一阵看一眼「回复我的」：有人回她，她自己决定回不回（social.mjs）
  if (social.inboxDue(cfg)) {
    try {
      await social.checkInbox();
    } catch (e) {
      if (e.risk) { enterCooldown(cfg, e); return; }
      console.error('[autopilot] 看消息失败', e.message);
    }
    return;
  }

  // 特别关注：定期看一眼关注动态；有新视频且是「尽快」模式，就抽个几分钟后的时间去看
  if (cfg.vip.enabled && cfg.vip.users.length) {
    try {
      await checkVip();
    } catch (e) {
      if (e.risk) { enterCooldown(cfg, e); return; }
      console.error('[autopilot] 特别关注检查失败', e.message);
    }
    const vip = readVip();
    const hasWork = vipPending(cfg, vip).length > 0 || vip.queue.some((q) => q.type === 'dyn' && cfg.vip.users.some((u) => u.uid === q.uid));
    if (!hasWork || !cfg.vip.asap || isQuiet(cfg, now)) {
      if (vip.runAt) { vip.runAt = null; writeVip(vip); }
    } else if (!vip.runAt) {
      vip.runAt = now + rand(3, 15) * 60_000; // 刷到推送也不会秒点进去
      writeVip(vip);
    } else if (now >= vip.runAt) {
      vip.runAt = null;
      writeVip(vip);
      await runSession({ reason: '特别关注更新了', vipOnly: true });
      return;
    }
  }

  // 昨天的子时会跨到今天凌晨，所以两天都看
  const dates = [localDate(new Date(now - 86400_000)), localDate(new Date(now))];
  ensurePlan(state, dates[1]);
  // 过期错过的标记统一走 markExpired（含今天的格子），拿计数触发错过重排——
  // 以前 ensurePlan 先静默标掉，这里的 missed 永远不亮，重排成了死路（2026-11-13 验收发现）
  const missedCount = markExpired(state, dates);
  const missed = missedCount > 0;
  let due = null;
  for (const d of dates) {
    for (const s of state.plans[d] || []) {
      if (s.status !== 'pending') continue;
      if (now >= s.at && !due) due = { date: d, slot: s };
    }
  }
  writeState(state);

  // 晨间计划：第一个时辰开窗前生成一次；有格子错过了就重排剩下的（3.2 时机三）
  if (cfg.morningPlan && state.plans[dates[1]]?.length) {
    const opening = state.plans[dates[1]].some((s) => now >= s.start - 60_000);
    if (state.plannedOn !== dates[1] && opening) {
      await morningPlan({ now }).catch((e) => console.error('[autopilot] 晨间计划', e.message));
    } else if (missed) {
      await morningPlan({ now, replan: true }).catch((e) => console.error('[autopilot] 重排', e.message));
    }
  }
  // B3 元复盘：今天格子全跑完了（无 pending/running、有跑过的），归纳一下计划执行得怎样。
  // 这条经 memoryView().insights 自动流进次日 morningPlan 输入——零接线闭环，不改生成端。靠 state.metaReviewOn 防重。
  if (cfg.morningPlan && !due) {
    const stb = readState();
    const todaySlots = stb.plans[dates[1]] || [];
    const hasPending = todaySlots.some((s) => s.status === 'pending' || s.status === 'running');
    const hasRan = todaySlots.some((s) => s.type && (s.status === 'done' || s.status === 'failed'));
    if (todaySlots.length && !hasPending && hasRan && stb.metaReviewOn !== dates[1]) {
      stb.metaReviewOn = dates[1];
      writeState(stb);
      mind.metaReview(todaySlots).catch((e) => console.error('[autopilot] 元复盘', e.message));
    }
  }
  if (!due) return;

  // 晨间计划可能刚写过盘，跑之前重读一遍，拿带 type/goal 的最新格子
  const st1 = readState();
  const s1 = (st1.plans[due.date] || []).find((x) => x.key === due.slot.key);
  if (!s1 || s1.status !== 'pending') return; // 刚被标记成错过/歇着了，这拍先不跑
  s1.status = 'running';
  writeState(st1);
  const result = await executeSlot(s1);
  const st2 = readState();
  const s2 = (st2.plans[due.date] || []).find((x) => x.key === s1.key);
  if (s2) { s2.status = result.ok ? 'done' : 'failed'; s2.ranAt = Date.now(); s2.summary = result.summary; }
  writeState(st2);
}

export function stopSession() {
  if (abortCtl) abortCtl.abort();
}

// ─── 挑视频 ────────────────────────────────────────────────
// keywords：她这会儿自己想搜的（mind.planSession），有就先搜这个
// avoid：最近看得太满的主题（mind.saturation），这一轮最多留一个
async function pickCandidates(cfg, state, keywords = [], avoid = null) {
  const s = cfg.session;
  const tried = new Set();
  const out = [];
  const seen = state.seen || {};
  const queue = [...keywords];
  const all = mind.allInterests(cfg);
  const interests = avoid ? all.filter((k) => !mind.onTheme(k, avoid)) : all;
  for (let i = 0; i < 3 && out.length < s.videosMax * 2; i++) {
    const src = queue.length ? 'interest' : weightedPick(s.sourceWeights);
    if (tried.has(src) && src !== 'interest') continue;
    tried.add(src);
    let list = [];
    try {
      if (src === 'feed') list = await bili.feedVideos(12);
      else if (src === 'hot') list = await bili.hotVideos(30);
      else {
        const kw = queue.shift() || interests[randInt(0, interests.length - 1)];
        if (!kw) continue;
        live.step = `搜「${kw}」`;
        list = await bili.searchVideo(kw, chance(0.6) ? 'totalrank' : 'pubdate');
        logAction({ kind: 'search', source: SRC, target: kw, detail: `搜「${kw}」，${list.length} 条` });
      }
    } catch (e) {
      if (e.risk) throw e;
      continue;
    }
    for (const v of list) {
      const dur = Number(v.durationSec || 0);
      if (!v.bvid || seen[v.bvid] || out.some((o) => o.bvid === v.bvid)) continue;
      if (dur && (dur < 20 || dur > s.maxDurationSec)) continue;
      out.push({ ...v, src });
    }
    await bili.sleep(rand(1500, 4000));
  }
  // 打散，别总按接口顺序看；看得太满的主题只留一个
  out.sort(() => Math.random() - 0.5);
  if (!avoid) return out;
  let kept = 0;
  return out.filter((v) => !mind.onTheme(v.title, avoid) || kept++ < 1);
}

function watchPlan(cfg, duration, { noSkip = false, vip = false } = {}) {
  const s = cfg.session;
  if (vip) {
    // 特别关注的视频认真看：75%~100%，短的基本看完
    const sec = duration <= 180 ? duration : Math.round(duration * rand(0.75, 1));
    return { seconds: Math.max(10, Math.min(sec, cfg.vip.maxWatchSec, duration)), skipped: false };
  }
  if (!noSkip && chance(s.skipChance)) return { seconds: Math.min(duration, randInt(6, 25)), skipped: true };
  const ratio = rand(s.watchRatioMin, s.watchRatioMax);
  // 很短的视频往往会看完
  const sec = duration <= 90 && chance(0.7) ? duration : Math.round(duration * ratio);
  return { seconds: Math.max(10, Math.min(sec, s.maxWatchSec, duration)), skipped: false };
}

// ─── 写动作的保险丝 ────────────────────────────────────────
// 被熔断的动作直接跳过；被 B站 拒了就记一笔、熔断这个动作，但这一轮接着看视频。
// 风控码（-352/-412…）照样往外抛，让整轮停下来冷却。
async function tryAction(kind, v, fn, summary) {
  const name = ACTION_NAMES[kind] || kind;
  if (blockedFor(kind)) {
    if (summary) (summary.paused ||= new Set()).add(name);
    // 接口被拦的点赞 / 分享：记进清单，号主在面板开「她的浏览器」顺手点掉
    if ((kind === 'like' || kind === 'share') && v?.bvid) addWish({ kind, bvid: v.bvid, title: v.title, owner: v.owner });
    return { ok: false, blocked: true };
  }
  try {
    return { ok: true, result: await fn() };
  } catch (e) {
    if (!(e instanceof bili.BiliError)) {
      // 网络抖动之类，不算 B站 拒绝，不熔断
      logAction({ kind, source: SRC, ok: false, target: v?.bvid || '', title: v?.title || '', error: e.message, detail: `${name}没成功（网络问题）` });
      return { ok: false };
    }
    const b = addBlock(kind, { code: e.code, error: e.message });
    if ((kind === 'like' || kind === 'share') && v?.bvid) addWish({ kind, bvid: v.bvid, title: v.title, owner: v.owner });
    const hours = Math.round((b.until - Date.now()) / 3600_000);
    let note = '';
    if (kind === 'like' && v?.bvid) {
      // 有时接口报错但其实点上了，核对一下，省得你以为没点
      if (await bili.hasLiked(v.bvid).catch(() => false)) note = '（核对了一下，B站那边其实点上了）';
    }
    logAction({
      kind, source: SRC, ok: false, target: v?.bvid || '', title: v?.title || '', error: e.message,
      detail: `${name}被 B站 拒了，先停 ${hours} 小时不${name}${note}`,
    });
    if (e.risk || e.code === -101) throw e;
    return { ok: false };
  }
}

function enterCooldown(cfg, e) {
  const st = readState();
  st.cooldownUntil = Date.now() + cfg.cooldownMin * 60_000;
  writeState(st);
  logAction({ kind: 'cooldown', source: SRC, ok: false, error: e.message, detail: `碰到风控（${e.code}），歇 ${cfg.cooldownMin} 分钟` });
}

function isQuiet(cfg, now = Date.now()) {
  const h = new Date(now).getHours();
  const { quietStart: a, quietEnd: b } = cfg.vip;
  return a <= b ? h >= a && h < b : h >= a || h < b;
}

// ─── 特别关注 ──────────────────────────────────────────────
// 动态流 feed/all 一次拿到所有关注的人的新动态，只挑特别关注的人：
//  - 发了视频 → 排进队列，下一轮（尽快模式下几分钟后）优先看，点赞、收藏、投币、评论；
//  - 发了图文/文字动态 → 顺手点个赞，再去看看 TA 最近一个没看过的视频。
function vipPending(cfg, vip = readVip()) {
  const today = localDate();
  const left = Math.max(0, cfg.vip.dailyMax - (vip.done?.[today] || 0));
  const seen = readState().seen || {};
  const uids = new Set(cfg.vip.users.map((u) => String(u.uid)));
  return vip.queue.filter((q) => q.type === 'video' && uids.has(q.uid) && !seen[q.bvid]).slice(0, left);
}

function dropFromVipQueue(key, { countDone = false } = {}) {
  const vip = readVip();
  vip.queue = vip.queue.filter((q) => (q.bvid || q.dynId) !== key);
  if (countDone) {
    const today = localDate();
    vip.done = { ...(vip.done || {}), [today]: (vip.done?.[today] || 0) + 1 };
  }
  writeVip(vip);
}

export function vipView() {
  const cfg = readConfig();
  const vip = readVip();
  return {
    config: cfg.vip,
    queue: vip.queue,
    pending: vipPending(cfg, vip).length,
    doneToday: vip.done?.[localDate()] || 0,
    lastCheck: vip.lastCheck || null,
    nextCheck: vip.nextCheck || null,
    runAt: vip.runAt || null,
    autopilotOn: cfg.enabled,
  };
}

export async function checkVip({ force = false } = {}) {
  const cfg = readConfig();
  const vip = readVip();
  const now = Date.now();
  if (!force && now < (vip.nextCheck || 0)) return { checked: false, found: 0 };
  // 先把下次检查时间写好：这次失败了也不会每 30 秒狂查
  vip.lastCheck = now;
  vip.nextCheck = now + cfg.vip.checkMin * rand(0.7, 1.3) * 60_000;
  writeVip(vip);

  const users = new Map(cfg.vip.users.map((u) => [String(u.uid), u]));
  if (!users.size) return { checked: true, found: 0 };

  const { items } = await bili.followFeed({ type: 'all' });
  const maxAge = cfg.vip.maxAgeHours * 3600_000;
  const seen = readState().seen || {};
  const keys = new Set(vip.queue.map((q) => q.bvid || q.dynId));
  let videoFeed = null;
  let found = 0;
  const push = (q) => {
    const k = q.bvid || q.dynId;
    if (keys.has(k)) return false;
    keys.add(k);
    vip.queue.push({ ...q, addedAt: now });
    return true;
  };

  // 老的在前，按时间顺序排进队列
  for (const it of [...items].sort((a, b) => a.ts - b.ts)) {
    const u = users.get(it.uid);
    if (!u || vip.handled[it.id] || now - it.ts > maxAge) continue;
    vip.handled[it.id] = { t: now, uid: it.uid };
    const name = it.name || u.name || it.uid;
    if (it.kind === 'video' && it.video) {
      if (seen[it.video.bvid]) continue;
      if (push({ type: 'video', bvid: it.video.bvid, title: it.video.title, uid: it.uid, name, ts: it.ts, why: '新视频' })) {
        found++;
        logAction({ kind: 'vip_new', source: SRC, target: it.video.bvid, title: it.video.title, detail: `特别关注「${name}」发了新视频《${it.video.title}》` });
      }
      continue;
    }
    if (it.kind === 'live') continue;
    found++;
    logAction({ kind: 'vip_new', source: SRC, target: it.id, detail: `特别关注「${name}」发了条动态：${it.text.slice(0, 40) || '（图片）'}` });
    if (cfg.vip.likeDynamic && !it.liked) push({ type: 'dyn', dynId: it.id, uid: it.uid, name, text: it.text.slice(0, 60), ts: it.ts });
    // 看到动态，顺路去 TA 那儿看一个最近没看过的视频
    videoFeed ??= await bili.followFeed({ type: 'video' }).then((r) => r.items).catch(() => []);
    const latest = [...items, ...videoFeed]
      .filter((x) => x.uid === it.uid && x.video && !seen[x.video.bvid] && !keys.has(x.video.bvid) && now - x.ts < 30 * 86400_000)
      .sort((a, b) => b.ts - a.ts)[0];
    if (latest) push({ type: 'video', bvid: latest.video.bvid, title: latest.video.title, uid: it.uid, name, ts: latest.ts, why: '看到动态顺路看' });
  }

  // 队列别无限长；已处理记录留 30 天
  vip.queue = vip.queue.slice(-12);
  const cut = now - 30 * 86400_000;
  vip.handled = Object.fromEntries(Object.entries(vip.handled).filter(([, h]) => (h.t ?? h) >= cut));
  vip.done = Object.fromEntries(Object.entries(vip.done || {}).sort().slice(-7));
  writeVip({ ...readVip(), lastCheck: vip.lastCheck, nextCheck: vip.nextCheck, queue: vip.queue, handled: vip.handled, done: vip.done });
  return { checked: true, found };
}

async function likeVipDynamics(cfg, signal) {
  const uids = new Set(cfg.vip.users.map((u) => String(u.uid)));
  const dyns = readVip().queue.filter((q) => q.type === 'dyn' && uids.has(q.uid));
  for (const d of dyns) {
    if (signal.aborted) return;
    live.step = `给「${d.name}」的动态点赞`;
    await bili.sleep(rand(2000, 6000), signal);
    const r = await tryAction('dyn_like', { title: d.text }, () => bili.likeDynamic(d.dynId));
    if (r.blocked) return; // 熔断中就留着，等恢复了再点
    dropFromVipQueue(d.dynId);
    if (r.ok) logAction({ kind: 'dyn_like', source: SRC, target: d.dynId, title: d.text, detail: `给「${d.name}」的动态点了赞` });
  }
}

// ─── 一轮「刷 B站」──────────────────────────────────────────
// 派活的计划字段：true = 每个都做，false = 不做，数字 = 概率，undefined = 照平时的随缘
const want = (v, fallback) => (v === true || v === false ? v : typeof v === 'number' ? chance(v) : fallback);

async function directivePool(cfg, state, d) {
  const seen = state.seen || {};
  const out = [];
  for (const kw of d.keywords || []) {
    live.step = `搜「${kw}」`;
    let list = [];
    try {
      list = await bili.searchVideo(kw, chance(0.6) ? 'totalrank' : 'pubdate');
    } catch (e) {
      if (e.risk) throw e;
      continue;
    }
    logAction({ kind: 'search', source: SRC, target: kw, detail: `搜「${kw}」，${list.length} 条` });
    const ok = list.filter((v) => v.bvid && !seen[v.bvid] && !out.some((o) => o.bvid === v.bvid) &&
      (!v.durationSec || (v.durationSec >= 20 && v.durationSec <= cfg.session.maxDurationSec)));
    // 搜索结果前排里随机挑，别总点第一个
    out.push(...ok.slice(0, 8).sort(() => Math.random() - 0.5));
    await bili.sleep(rand(1500, 4000));
  }
  if (out.length) return out;
  return pickCandidates(cfg, state);
}

async function digFrom(v, feel, state, pool) {
  const seen = state.seen || {};
  const fresh = (x) => x.bvid && !seen[x.bvid] && !pool.some((p) => p.bvid === x.bvid) && x.bvid !== v.bvid &&
    (!x.durationSec || (x.durationSec >= 20 && x.durationSec <= readConfig().session.maxDurationSec));
  await bili.sleep(rand(2000, 6000));
  if (feel.kw) {
    live.step = `顺着搜「${feel.kw}」`;
    const hit = (await bili.searchVideo(feel.kw)).filter(fresh).slice(0, 6);
    if (hit.length) return { ...hit[randInt(0, hit.length - 1)], dug: true, why: `想搜「${feel.kw}」` };
  }
  if (v.owner && v.ownerUid) {
    live.step = `去翻「${v.owner}」的视频`;
    const hit = (await bili.searchVideo(v.owner, 'pubdate')).filter((x) => x.ownerUid === v.ownerUid && fresh(x)).slice(0, 6);
    if (hit.length) return { ...hit[randInt(0, hit.length - 1)], dug: true, why: `去翻了「${v.owner}」的其他视频` };
  }
  return null;
}

export async function runSession({ reason = '手动', slotKey, videos, vipOnly = false, directive = null } = {}) {
  if (live.running) return { ok: false, summary: '已经在刷了' };
  const cfg = readConfig();
  const state = readState();
  if (state.cooldownUntil && Date.now() < state.cooldownUntil) {
    return { ok: false, summary: '风控冷却中' };
  }
  abortCtl = new AbortController();
  const signal = abortCtl.signal;
  Object.assign(live, { running: true, startedAt: nowIso(), reason, step: '准备', video: null, done: 0, planned: 0 });
  const summary = { watched: 0, liked: 0, shared: 0, coined: 0, favored: 0, commented: 0, joined: 0, queued: 0, seconds: 0 };
  const watchedList = [];

  logAction({ kind: 'session_start', source: SRC, detail: `开始刷B站（${reason}）` });
  try {
    const acct = await bili.getAccountStatus();
    if (!acct.loggedIn) throw new Error('B站未登录（cookie 失效），需要重新扫码');
    const exp = await bili.getExpStatus().catch(() => ({}));

    // 特别关注的人先看（你点名的视频除外）
    const useVip = !videos?.length && !directive && cfg.vip.enabled;
    if (useVip) await likeVipDynamics(cfg, signal);
    const vipList = useVip
      ? vipPending(cfg).map((q) => ({ bvid: q.bvid, title: q.title, vip: true, vipName: q.name }))
      : [];

    live.step = '挑视频';
    let pool;
    let avoid = null; // 最近看得太满的主题，这一轮少碰
    let n;
    if (videos?.length) {
      pool = videos;
      n = videos.length;
    } else if (directive) {
      pool = await directivePool(cfg, state, directive);
      n = Math.max(1, Math.min(5, Math.round(directive.count || 2)));
    } else if (vipOnly) {
      pool = vipList;
      n = vipList.length;
    } else {
      const thinking = await mind.planSession();
      avoid = thinking?.avoid || null;
      const extra = await pickCandidates(cfg, state, thinking?.keywords, avoid);
      pool = [...vipList, ...extra.filter((x) => !vipList.some((v) => v.bvid === x.bvid))];
      n = vipList.length + Math.min(extra.length, randInt(cfg.session.videosMin, cfg.session.videosMax));
    }
    n = Math.min(n, pool.length);
    live.planned = n;
    const hasVip = pool.slice(0, n).some((c) => c.vip);
    let needShare = cfg.share.daily && !exp.share;
    let lastWatched = null;
    let needCoin = cfg.coin.enabled && !bili.coinLock() && (exp.coinsExp || 0) < cfg.coin.dailyMax * 10 && acct.coins >= 1;
    const canDig = !videos?.length && !directive && !vipOnly;
    let digs = 0;

    for (let i = 0; i < n && !signal.aborted; i++) {
      const c = pool[i];
      const vipCfg = c.vip ? cfg.vip : null;
      live.step = c.vip ? `去看「${c.vipName}」的新视频` : '打开视频';
      let v;
      try {
        v = await bili.browseVideo(c.bvid);
      } catch (e) {
        if (e.risk || e.code === -101) throw e;
        // 视频被删了、设了权限之类：跳过这个，别让整轮挂掉
        logAction({ kind: 'error', source: SRC, ok: false, target: c.bvid, title: c.title || '', error: e.message, detail: '这个视频打不开，跳过' });
        if (c.vip) dropFromVipQueue(c.bvid);
        continue;
      }
      logAction({ kind: 'view', source: SRC, target: v.bvid, title: v.title, detail: `${c.vip ? '⭐ ' : ''}打开了《${v.title}》· ${v.owner}` });
      await bili.sleep(rand(2000, 6000), signal);

      // 你点名让她看的视频不会被「划走」；特别关注的认真看
      const plan = watchPlan(cfg, v.duration, { noSkip: !!videos?.length || !!directive, vip: !!c.vip });
      live.step = plan.skipped ? '扫一眼' : '看视频';
      live.video = { bvid: v.bvid, title: v.title, owner: v.owner, pic: v.pic, played: 0, target: plan.seconds };
      const w = await bili.watchVideo(v.bvid, {
        seconds: plan.seconds,
        signal,
        onTick: (p) => { if (live.video) live.video.played = p; },
      });
      summary.watched++;
      summary.seconds += w.played;
      live.step = '想了想';
      // 认真看了的读一下字幕，她才知道视频里到底讲了什么；拿不到就算了（风控照样往外抛）
      const sub = !plan.skipped && cfg.mind.subtitles && mind.mindOn()
        ? await bili.videoSubtitle(v.bvid, v.cid).catch((e) => { if (e.risk) throw e; return null; })
        : null;
      const feel = await mind.react(v, { played: w.played, skipped: plan.skipped, sub });
      if (feel?.heard) v.heard = feel.heard;
      if (!plan.skipped) lingo.collect(v); // 热评里的说法攒着，晚上学
      watchedList.push({ bvid: v.bvid, title: v.title, owner: v.owner, thought: feel?.thought, score: feel?.score, heard: feel?.heard });
      logAction({
        kind: 'watch', source: SRC, target: v.bvid, title: v.title,
        detail: `${plan.skipped ? '划走了' : '看了'}《${v.title}》${fmtSec(w.played)} / ${fmtSec(v.duration)}`,
        meta: {
          played: w.played, duration: v.duration, owner: v.owner, vip: !!c.vip,
          ...(feel ? { thought: feel.thought, score: feel.score, dug: !!c.dug, heard: feel.heard, up: feel.up, sub: feel.sub } : {}),
        },
      });
      appendDiaryFragment({ type: 'watch', bvid: v.bvid, title: v.title });
      state.seen = state.seen || {};
      state.seen[v.bvid] = Date.now();
      if (signal.aborted) break;

      if (!plan.skipped) {
        lastWatched = v;
        const counts = todayCounts();
        // 点赞：特别关注的必点，其他随缘
        let liked = false;
        // 有内心独白时按喜欢程度来：4~5 分多半会点，1~2 分不点
        const likeMood = !feel ? chance(cfg.like.chance) : feel.score >= 4 ? chance(0.75) : feel.score <= 2 ? false : chance(cfg.like.chance);
        if ((vipCfg ? vipCfg.like : want(directive?.like, likeMood)) && (counts.like || 0) < cfg.like.dailyMax) {
          await bili.sleep(rand(1500, 5000), signal);
          const r = await tryAction('like', v, () => bili.likeVideo(v.bvid, true), summary);
          if (r.ok) {
            liked = true;
            summary.liked++;
            logAction({ kind: 'like', source: SRC, target: v.bvid, title: v.title, detail: `给《${v.title}》点了赞` });
          }
        }
        // 投币只投给点过赞的视频；这一轮有特别关注的，币留给 TA
        if (liked && needCoin && (c.vip ? vipCfg.coin : !hasVip)) {
          try {
            await bili.sleep(rand(2000, 5000), signal);
            await bili.coinVideo(v.bvid, 1);
            summary.coined++;
            needCoin = false;
            logAction({ kind: 'coin', source: SRC, target: v.bvid, title: v.title, detail: `给《${v.title}》投了 1 个币` });
          } catch (e) {
            needCoin = false; // bili.coinVideo 失败时已永久上锁，之后再也不会自动投
            logAction({ kind: 'coin', source: SRC, ok: false, target: v.bvid, error: e.message, detail: '投币失败，已锁定投币，需手动解锁' });
            if (e.risk) throw e;
          }
        }
        // 收藏：只给特别关注的
        if (vipCfg?.favorite || directive?.favorite === true) {
          await bili.sleep(rand(1500, 4000), signal);
          const r = await tryAction('favorite', v, () => bili.favoriteVideo(v.bvid), summary);
          if (r.ok && !r.result.already) {
            summary.favored++;
            logAction({ kind: 'favorite', source: SRC, target: v.bvid, title: v.title, detail: `收藏了《${v.title}》` });
          }
        }
        // 分享（每日 +5 经验）：有特别关注的就分享 TA 的
        const shareNow = directive?.share === true || (directive?.share !== false && needShare && (c.vip || (!hasVip && chance(0.5))));
        if (shareNow) {
          await bili.sleep(rand(1500, 4000), signal);
          const r = await tryAction('share', v, () => bili.shareVideo(v.bvid), summary);
          needShare = false;
          if (r.ok) {
            summary.shared++;
            logAction({ kind: 'share', source: SRC, target: v.bvid, title: v.title, detail: `分享了《${v.title}》` });
          }
        }
        // 评论
        let commented = null;
        const commentMood = !feel ? chance(cfg.comment.chance) : feel.score <= 2 ? false : chance(cfg.comment.chance * (feel.score >= 5 ? 2.5 : 1));
        if (cfg.comment.mode !== 'off' && !v.noReply && want(directive?.comment, vipCfg ? vipCfg.comment : commentMood)) {
          commented = await maybeComment(cfg, v, w.played, { vipName: c.vip ? c.vipName : null });
          if (commented === 'posted') summary.commented++;
          if (commented === 'queued') summary.queued++;
        }
        // 翻评论区，看到想接的热评就接一句（刚自己发过评论的就不再凑热闹了）
        if (!commented && !signal.aborted) {
          live.step = '翻评论区';
          const r = await social.maybeJoin(v, feel, { signal });
          if (r === 'posted') summary.joined++;
          if (r === 'queued') summary.queued++;
        }
      }
      if (c.vip) dropFromVipQueue(c.bvid, { countDone: true });

      // 顺藤摸瓜：看上头了，就顺着这个 UP 主 / 这个话题再看一个
      // 看得太满的主题就别顺着往下挖了
      if (canDig && feel?.dig && digs < cfg.mind.digMax && !signal.aborted && !mind.onTheme(`${v.title} ${feel.kw || ''}`, avoid)) {
        const next = await digFrom(v, feel, state, pool).catch((e) => { if (e.risk) throw e; return null; });
        if (next) {
          digs++;
          pool.splice(i + 1, 0, next);
          n++;
          live.planned = n;
          logAction({ kind: 'dig', source: SRC, target: next.bvid, title: next.title, detail: `顺着《${v.title}》${next.why}，接着看《${next.title}》` });
        }
      }

      live.video = null;
      if (i < n - 1) {
        live.step = '歇一会儿';
        await bili.sleep(rand(cfg.session.gapMinSec, cfg.session.gapMaxSec) * 1000, signal);
      }
      live.done = i + 1;
    }

    // 还没分享过：补分享最后一个认真看了的视频（别分享划走的）
    if (!signal.aborted && needShare && lastWatched && directive?.share !== false) {
      await bili.sleep(rand(1500, 4000), signal);
      const r = await tryAction('share', lastWatched, () => bili.shareVideo(lastWatched.bvid), summary);
      if (r.ok) {
        summary.shared++;
        logAction({ kind: 'share', source: SRC, target: lastWatched.bvid, title: lastWatched.title, detail: `分享了《${lastWatched.title}》` });
      }
    }

    // 合并已看记录，顺手清掉 30 天前的
    const st = readState();
    const cut = Date.now() - 30 * 86400_000;
    st.seen = Object.fromEntries(
      Object.entries({ ...(st.seen || {}), ...state.seen }).filter(([, t]) => t >= cut),
    );
    summary.paused = summary.paused ? [...summary.paused] : [];
    st.lastRun = { at: nowIso(), reason, summary };
    writeState(st);

    const text = summarize(summary, signal.aborted);
    logAction({ kind: 'session_end', source: SRC, detail: text, meta: summary });
    // 批次⑤ D1：刷完一轮（背景感知）回写需求——好奇心回落（这轮见过了）。只写 mind.json。
    try { mind.satisfyNeed('background'); } catch { /* 需求回写失败不挡刷B站 */ }
    live.step = '整理心情';
    await mind.afterSession(watchedList).catch(() => {});
    social.peekSoon(); // 刷完了，过几分钟瞄一眼消息
    return { ok: true, summary: text, watched: watchedList };
  } catch (e) {
    if (e.risk) enterCooldown(cfg, e);
    else logAction({ kind: 'error', source: SRC, ok: false, error: e.message, detail: '这一轮中断了' });
    return { ok: false, summary: e.message };
  } finally {
    Object.assign(live, { running: false, step: '', video: null });
    abortCtl = null;
  }
}

function fmtSec(s) {
  s = Math.round(s || 0);
  return s >= 60 ? `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒` : `${s}秒`;
}

function summarize(s, aborted) {
  const parts = [`看了 ${s.watched} 个视频（共 ${fmtSec(s.seconds)}）`];
  if (s.liked) parts.push(`点赞 ${s.liked}`);
  if (s.shared) parts.push('分享 1');
  if (s.coined) parts.push(`投币 ${s.coined}`);
  if (s.favored) parts.push(`收藏 ${s.favored}`);
  if (s.commented) parts.push(`评论 ${s.commented}`);
  if (s.joined) parts.push(`评论区搭话 ${s.joined}`);
  if (s.queued) parts.push(`${s.queued} 条评论待处理`);
  if (s.paused?.length) parts.push(`${s.paused.join('、')}暂停中没做`);
  return (aborted ? '被叫停：' : '') + parts.join('，');
}

/**
 * 安静地看一个「指定」视频并产出一条内容总结 —— 阶段三.5 视频任务专用链路。
 *
 * 跟日常刷视频（runSession）彻底分开：只做「打开 → 真看一遍心跳 → 拉字幕/简介/热评 → 写一条总结」，
 * 不评论、不接话、不分享、不 impulse、不 notifyReview，也**不碰 live.running 那把锁**——
 * 所以既不会把号主点的视频换成随手挑的，也不会跟她自己的排班互相挤。
 * 看完用一条 reportTask 回报（去重在工具层按 bvid 做），不再连环报「看错了/等下补」。
 * deps 可注入，测试不用联网。
 */
export async function watchAndSummarize({ bvid, request = '', deps = {} } = {}) {
  const B = deps.bili || bili;
  const chat = deps.chat || llm.chat;
  const key = String(bvid || '').trim();
  if (!/^BV[0-9A-Za-z]{10}$/.test(key)) return { ok: false, title: '', summary: '视频号没认出来，看不了', bvid: key, watched: [] };
  let v;
  try {
    v = await B.browseVideo(key);
  } catch (e) {
    return { ok: false, title: '', summary: `这个视频打不开：${e.message}`, bvid: key, watched: [] };
  }
  // 真看一遍（播放心跳），但不产生任何社交动作；看不成也别挡着总结
  try { await (deps.watchVideo || B.watchVideo)(key); } catch { /* 心跳失败不影响总结 */ }
  // 字幕拉不到就用简介 + 热评兜底，不中断
  let subtitleText = '';
  try {
    const sub = await B.videoSubtitle(key, v.cid);
    if (sub?.lines?.length) subtitleText = sub.lines.slice(0, 80).map((x) => x.text).join(' ').slice(0, 3000);
  } catch { /* 没字幕不等于没内容 */ }
  const hot = (v.comments || []).slice(0, 3).map((c) => c.text).filter(Boolean).join('；');
  const material = [
    `标题：${v.title || ''}`,
    v.owner ? `UP主：${v.owner}` : '',
    v.desc ? `简介：${String(v.desc).slice(0, 300)}` : '',
    subtitleText ? `字幕（节选）：${subtitleText}` : '',
    hot ? `热评：${hot}` : '',
  ].filter(Boolean).join('\n');
  const ask = request ? `号主想让你看的是：${request}\n` : '';
  let summary = '';
  try {
    summary = String(await chat([
      { role: 'system', content: `${llm.PERSONA}\n号主发来一个视频让你看了跟他说说。用你自己的口吻，1~3 句、不超过 120 字，说清这视频讲了什么、你觉得有意思的点。只根据下面的资料说，资料没提的别编，别说你看到了画面——你只知道标题、简介、字幕和评论。` },
      { role: 'user', content: `${ask}资料：\n${material}\n\n只输出要发给号主的话。` },
    ], { maxTokens: 300, tag: 'task', essential: true })).trim();
  } catch { /* 模型没回话就走兜底 */ }
  if (!summary) summary = `《${v.title || key}》我看了，${v.desc ? String(v.desc).slice(0, 60) : '大致讲的我记下了'}`;
  return {
    ok: true, title: v.title || key, summary: summary.slice(0, 200), bvid: key,
    watched: [{ title: v.title || key, bvid: key, owner: v.owner || '' }],
  };
}

// ─── 评论：AI 起草 → 待审 / 直接发；或交给 QQ 里的她 ───────
function commentsToday() {
  const today = localDate();
  const posted = todayCounts().comment || 0;
  const queued = readReview().filter((r) => r.kind === 'comment' && localDate(new Date(r.ts)) === today).length;
  const tasks = readTasks().filter((t) => t.type === 'comment' && t.source === SRC && localDate(new Date(t.ts)) === today).length;
  return posted + queued + tasks;
}

async function maybeComment(cfg, v, played, { vipName = null } = {}) {
  if (commentsToday() >= cfg.comment.dailyMax) return null;
  let mode = cfg.comment.mode;
  if (mode === 'llm' && !llm.llmReady()) mode = 'task';

  if (mode === 'task') {
    addTask({
      type: 'comment',
      source: SRC,
      payload: { bvid: v.bvid, title: v.title },
      note: vipName
        ? `你特别关注的「${vipName}」发了新视频《${v.title}》（${v.bvid}），已经看过、点了赞，去评论区说两句真心话吧`
        : `刚刷到《${v.title}》（${v.bvid}），看完有想说的就去评论一句；没感觉就算了`,
    });
    return 'queued';
  }
  live.step = '想想说点什么';
  let text;
  try {
    text = await llm.draftComment(v, { watchedSec: played, lingo: lingo.lingoText() });
  } catch (e) {
    if (e.budget) return null; // 今天预算用完了，安静地不评论
    logAction({ kind: 'error', source: SRC, ok: false, error: e.message, detail: 'AI 起草评论失败' });
    return null;
  }
  if (!text) return null;
  if (cfg.comment.review) {
    addReview({ kind: 'comment', text, payload: { bvid: v.bvid, title: v.title, owner: v.owner } });
    logAction({ kind: 'draft', source: SRC, target: v.bvid, title: v.title, detail: `给《${v.title}》起草了评论，等你审` });
    return 'queued';
  }
  await bili.sleep(rand(8000, 20000)); // 打字也要时间
  const r = await tryAction('comment', v, () => bili.postComment({ bvid: v.bvid, message: text }));
  if (!r.ok) return null;
  logAction({ kind: 'comment', source: SRC, target: v.bvid, title: v.title, detail: text });
  return 'posted';
}

// ─── 日记 ──────────────────────────────────────────────────
// diaryPublishedToday 挪去了 plan.mjs（排计划要用来挡 diary 时辰；这边 maybeDiary 经 import 用）

/**
 * 每晚到点（diary.hour）自己写日记，不用号主每天提醒；以前挂在亥时那一轮后面，
 * 那一轮被随机跳过、或者号主先让她写了，就像「从来不会自己写」。
 * 今晚还有没刷的时辰就等它刷完再写（23:30 以后不等了）；一天只试一次。
 */
async function maybeNightlyDiary(cfg, now = Date.now()) {
  const d = new Date(now);
  const today = localDate(d);
  if (cfg.diary.mode === 'off' || d.getHours() < cfg.diary.hour) return;
  const state = readState();
  if (state.diaryOn === today) return;
  const late = d.getHours() * 60 + d.getMinutes() >= 23 * 60 + 30;
  const tonight = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 30).getTime();
  if (!late && (state.plans[today] || []).some((x) => (x.status === 'pending' || x.status === 'running') && x.at < tonight)) return;
  writeState({ ...state, diaryOn: today });
  await maybeDiary(cfg);
}

/** 今天看过、心里有想法的那些（日记要写感受，不是片单） */
function todayWatched(today = localDate()) {
  return readActions()
    .filter((a) => a.kind === 'watch' && a.ok && localDate(new Date(a.ts)) === today)
    .map((a) => ({ title: a.title, owner: a.meta?.owner, thought: a.meta?.thought || '', heard: a.meta?.heard || '', score: a.meta?.score || 0 }));
}

async function maybeDiary(cfg) {
  if (cfg.diary.mode === 'off' || diaryPublishedToday()) return;
  const today = localDate();
  if (readReview().some((r) => r.kind === 'diary' && r.status === 'pending' && localDate(new Date(r.ts)) === today)) return;
  if (readTasks().some((t) => t.type === 'diary' && t.status === 'pending')) return;

  const watched = todayWatched(today);
  if (watched.length === 0) return;

  let mode = cfg.diary.mode;
  if (mode === 'llm' && !llm.llmReady()) mode = 'task';
  if (mode === 'task') {
    addTask({ type: 'diary', source: SRC, note: '今天刷了不少，有想写的就写进养鱼日记发条动态；没想法就不发' });
    return;
  }
  const text = await llm.draftDiary(watched, { self: mind.readMind() }).catch((e) => {
    logAction({ kind: 'error', source: SRC, ok: false, error: e.message, detail: 'AI 起草日记失败' });
    return null;
  });
  if (!text) {
    logAction({ kind: 'draft', source: SRC, detail: '翻了翻今天刷的，没什么想写的，今晚不发日记' });
    return;
  }
  if (cfg.diary.review) {
    addReview({ kind: 'diary', text, payload: { date: today } });
    logAction({ kind: 'draft', source: SRC, detail: '起草了今天的养鱼日记，等你审' });
  } else {
    await publishDiary(text, SRC);
  }
}

function appendDiaryFragment(e) {
  try {
    appendJsonl(FILES.diary, { ts: nowIso(), date: localDate(), keyword: null, summary: null, thought: null, text: null, ...e });
  } catch { /* 日记碎片写不进去不影响主流程 */ }
}

/** 发日记：复用 diary.mjs（write 记正文 + publish 发动态），保持只有一套发布实现 */
export function publishDiary(text, source = 'panel', { force = false } = {}) {
  const dir = join(ROOT, 'diary');
  const run = (args) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['diary.mjs', ...args], { cwd: dir });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out.trim().split('\n').pop() || `退出码 ${code}`))));
    });
  return run(['write', text])
    .then(() => run(force ? ['publish', '--force'] : ['publish']))
    .then((out) => {
      const url = (out.match(/https:\/\/t\.bilibili\.com\/\d+/) || [])[0] || '';
      logAction({ kind: 'diary', source, target: url, detail: text.slice(0, 80) });
      return { ok: true, url };
    });
}

// ─── CLI ───────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === 'run') {
    const r = await runSession({ reason: '命令行' });
    console.log(r.ok ? '✓ ' : '✗ ', r.summary);
  } else if (cmd === 'plan') {
    for (const s of todayPlan()) {
      console.log(`${s.label}  ${new Date(s.at).toLocaleTimeString('zh-CN')}  ${s.status}`);
    }
  } else {
    console.log('用法：node autopilot.mjs run   立刻刷一轮\n      node autopilot.mjs plan  看今天的计划');
  }
}


// ─── 派活：面板直接去做，不用等 QQ 里的她 ───────────────────
const PRESETS = {
  browse: () => ({ count: randInt(2, 4) }),
  browse_like: () => ({ count: 3, like: 0.7 }),
  comment: () => ({ count: 2, comment: true }),
};

/** 今天看过的视频 → AI 起草日记 → 进待审（动态是公开的，一律先审） */
async function diaryNow() {
  if (!llm.llmReady()) throw new Error('没配模型，写日记只能交给 QQ 里的她');
  const today = localDate();
  const watched = todayWatched(today);
  if (!watched.length) return '今天还没看过视频，没东西可写';
  live.step = '写日记';
  const text = await llm.draftDiary(watched, { self: mind.readMind() });
  if (!text) return '她看了看今天刷的，觉得没什么想写的';
  addReview({ kind: 'diary', text, payload: { date: today } });
  logAction({ kind: 'draft', source: SRC, detail: '起草了今天的养鱼日记，等你审' });
  return '日记起草好了，在「待审」里';
}

/** 看新回复 / @ → AI 起草回复进待审；私信只报数，不替你回 */
async function inboxNow() {
  // 开了「回复别人」：她自己看、自己决定回不回
  if (social.socialOn() && readConfig().social.reply) return (await social.checkInbox({ essential: true })).note;
  const [replies, ats, unread] = await Promise.all([
    bili.replyFeed().catch(() => []),
    bili.atFeed().catch(() => []),
    bili.unreadCounts().catch(() => null),
  ]);
  const since = Date.now() / 1000 - 3 * 86400;
  const drafted = new Set(readReview().filter((r) => r.kind === 'reply').map((r) => r.payload?.rpid));
  const todo = [...replies, ...ats].filter((x) => x.time >= since && x.rpid && x.text && !drafted.has(x.rpid)).slice(0, 3);
  const dm = unread?.dm || 0;
  const tail = dm ? `；私信有 ${dm} 条未读，去「消息」里看` : '';
  if (!todo.length) return `没有要回的新评论${tail}`;
  if (!llm.llmReady()) return `有 ${todo.length} 条新回复/@，没配模型起草不了，去「消息」里回${tail}`;
  let n = 0;
  for (const x of todo) {
    const text = await llm.draftReply({ context: x.title ? `《${x.title}》` : '', message: x.text, kind: 'comment' }).catch(() => null);
    if (!text) continue;
    addReview({
      kind: 'reply', text,
      payload: { oid: x.oid, type: x.type, root: x.root, rpid: x.rpid, user: x.user, said: x.text.slice(0, 120), title: x.title },
    });
    n++;
  }
  return `看了 ${todo.length} 条新回复/@，起草了 ${n} 条回复，在「待审」里${tail}`;
}

export async function runTask(task, deps = {}) {
  updateTask(task.id, { status: 'in_progress', claimedAt: nowIso(), executor: 'panel' });
  let plan = null;
  let watched = [];
  // 看号主点的视频、跨会话发媒体都走专用安静链路，不碰 live.running 那把锁，也就不跟日常排班互相挤
  const isWatching = task.type === 'watch_video';
  const isMedia = task.type === 'send_media';
  // QQ 里的她交给后台的活：做完（或没做成）都让她在 QQ 里说一声
  const report = (ok, note) => {
    if (task.report !== 'qq') return;
    // deps.reportTask 只给测试注入用（观测「成功没多嘴、失败仍报」），线上走 notify
    const send = deps.reportTask || notify.reportTask;
    send(task, { ok, note, watched }).catch(() => {});
  };
  try {
    // 其它派活照旧等她这轮刷完（同一把锁串着来，免得两路 B站 请求撞风控）
    const running = deps.isRunning ? deps.isRunning() : live.running;
    if (!isWatching && !isMedia && running) {
      updateTask(task.id, { resultNote: '她正在刷，这轮完了就去' });
      while (deps.isRunning ? deps.isRunning() : live.running) await bili.sleep(10_000);
    }
    let note;
    let ok = true;
    if (isWatching) {
      const r = deps.watchAndSummarize
        ? await deps.watchAndSummarize({ bvid: task.payload?.bvid, request: task.payload?.request || task.note || '' })
        : await watchAndSummarize({
          bvid: task.payload?.bvid,
          request: task.payload?.request || task.note || '',
        });
      ok = r.ok;
      note = r.summary;
      watched = r.watched || [];
    }
    else if (task.type === 'diary') note = await diaryNow();
    else if (task.type === 'check') note = await inboxNow();
    else if (isMedia) {
      const p = task.payload || {};
      const r = deps.sendMediaTo
        ? await deps.sendMediaTo(p.targetPeer, p)
        : await (await import('./qq/index.mjs')).sendMediaTo(p.targetPeer, p);
      const what = p.kind === 'song' ? `歌《${p.songName || ''}》` : p.kind === 'text' ? '话' : '表情包';
      ok = r?.ok !== false;
      note = ok ? `已把${what}发到 ${p.targetPeer}` : `没把${what}发到 ${p.targetPeer}`;
      logAction({ kind: 'qq', source: SRC, target: p.targetPeer, ok, detail: `📤 跨会话发媒体：${note}` });
    }
    else {
      plan = PRESETS[task.type]?.() || (await llm.parseTask(task.note));
      const short = (task.note || task.type).slice(0, 20);
      const r = await runSession({ reason: `派活：${short}`, directive: plan });
      ok = r.ok;
      note = r.summary;
      watched = r.watched || [];
    }
    // 看号主点的视频失败先静默：只记 failedAt，等超时扫描或被催促时再汇报进度（裁决：别一句话就把失败甩过去）
    updateTask(task.id, {
      status: ok ? 'done' : 'failed', doneAt: nowIso(), resultNote: note, plan, watched,
      ...(isWatching && !ok ? { failedAt: nowIso(), progressReported: false } : {}),
    });
    logAction({ kind: ok ? 'task_done' : 'error', source: SRC, ok, target: task.type, detail: `派的活：${task.note || task.type} → ${note}` });
    // 跨会话发媒体：发起会话已经有「这就去发」那句、目标会话直接看得到东西，成功就别再回报一句
    // （2026-11-18：发起会话两条模型话偏多）。失败仍要报，不然号主以为发成了其实没发。
    // 点播视频照旧：失败先静默，等超时扫描/被催再说。
    if (isMedia ? !ok : (!isWatching || ok)) report(ok, note);
  } catch (e) {
    updateTask(task.id, {
      status: 'failed', doneAt: nowIso(), resultNote: e.message, plan,
      ...(isWatching ? { failedAt: nowIso(), progressReported: false } : {}),
    });
    logAction({ kind: 'error', source: SRC, ok: false, error: e.message, detail: `派的活没做成：${task.note || task.type}` });
    if (!isWatching) report(false, e.message);
  }
}
