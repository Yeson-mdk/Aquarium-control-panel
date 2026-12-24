/**
 * D1 内生需求态（纯函数为主，2026-12-22 批次⑤数字域）
 *
 * 五维需求：社交欲 / 好奇心 / 表达欲 / 独处 / 能量。给「这会儿想要什么」一个可读、
 * 可回写、可归因的内部状态，让计划选择和聊天措辞有张弛，但不夺任何闸、不立对外规则。
 *
 * 设计边界（批次⑤评审裁决，改之前先读排期表第254-278行）：
 *  - **只写 mind.json**：本模块只算不存，落盘由 mind.mjs 的 writeMind 负责；
 *    绝不写 memory.add()、绝不进写 self 的两处 prompt（stateText 在 mind.mjs:349/465）。
 *  - **纯函数、可注入 now/rng**：衰减/满足/回写都是 (状态, 参数) → 新状态，便于离线单测。
 *  - **能量字段归 D1 持有**：这里只维护它的数值与衰减；消耗/恢复/昼夜节律是 D10（批次⑥）的事，
 *    mind.mjs 里不许出现第二份能量状态。
 *  - **不夺闸**：topicScoreMessage / reviewJoin / 限流 / 熔断 / SKIP 判定一行不改；
 *    被闸拦下的消息一律不回写社交欲（闸拦住 ≠ 被人冷落）。
 *  - **参数化**：baseline / decayPerHour / satisfyDelta 走 tuning().needs（data/tuning.json 按 mtime 热生效）。
 */
import { localDate } from './store.mjs';

/** 五维需求的键与中文名（面板读数、needsText 都按这个顺序） */
export const NEED_KEYS = ['social', 'curiosity', 'expression', 'solitude', 'energy'];
export const NEED_LABELS = {
  social: '社交欲', curiosity: '好奇心', expression: '表达欲', solitude: '独处', energy: '能量',
};

/** 参数默认值：tuning.mjs 的 DEFAULTS.needs 是同一份数字，这里给纯函数单独兜底（不 import 避免环） */
export const NEEDS_DEFAULTS = {
  social: { baseline: 50, decayPerHour: 3, satisfyDelta: 12 },
  curiosity: { baseline: 55, decayPerHour: 4, satisfyDelta: 12 },
  expression: { baseline: 45, decayPerHour: 3, satisfyDelta: 10 },
  solitude: { baseline: 40, decayPerHour: 3, satisfyDelta: 10 },
  energy: { baseline: 65, decayPerHour: 5, satisfyDelta: 14 },
  // 告警阈值：超出基线 ±N，或连续 N 次同向变动（delta 事件粒度，不是小时粒度——连聊三句也算三次；
  // 由调用方每日一次 + alert 6h 去抖兜着，不会刷屏）。复用 alert.mjs 6h 去抖，由调用方触发。
  alertDeviation: 30,
  alertStreak: 3,
  clampMin: 0,
  clampMax: 100,
  // 满足冷却（分钟）：短时间内连续回写按间隔比例衰减，防群聊活跃时一晚上把需求砸到 clampMin 贴底
  // （2026-12-22 线上实测：D1 上线头 10 分钟四维从基线砸到 0，decayPerHour 3~5 完全追不上）。
  // 数学：高频回写下净回落速率 ≈ satisfyDelta / cooldownMin；取 120min 时社交欲约 -6/h、
  // decay +3/h，净 -3/h，能撑过一整个活跃夜晚又不贴底。参数化可随时在 tuning.json 调。
  satisfyCooldownMin: 120,
};

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 取某维的生效参数（tuning().needs ← 默认兜底） */
export function paramsOf(tuningNeeds = {}, key) {
  const base = NEEDS_DEFAULTS[key] || {};
  const over = tuningNeeds[key] || {};
  return {
    baseline: num(over.baseline, base.baseline),
    decayPerHour: num(over.decayPerHour, base.decayPerHour),
    satisfyDelta: num(over.satisfyDelta, base.satisfyDelta),
  };
}

/** 参数上下界（钳在 0~100，防写坏 tuning 把需求顶飞） */
function bounds(tuningNeeds = {}) {
  const lo = clamp(num(tuningNeeds.clampMin, NEEDS_DEFAULTS.clampMin), 0, 100);
  let hi = clamp(num(tuningNeeds.clampMax, NEEDS_DEFAULTS.clampMax), 0, 100);
  if (hi < lo) hi = lo;
  return [lo, hi];
}

/** 一份全新的需求态：全在基线，at 记当前时刻（衰减从这一刻起算） */
export function freshNeeds(tuningNeeds = {}, now = Date.now()) {
  const out = { at: now };
  for (const k of NEED_KEYS) out[k] = paramsOf(tuningNeeds, k).baseline;
  return out;
}

/** 读旧档兜底：缺的维补基线、超界钳回、坏值不当真（从 EMPTY 来的 needs 可能是 {}） */
export function normalizeNeeds(raw, tuningNeeds = {}, now = Date.now()) {
  const [lo, hi] = bounds(tuningNeeds);
  const out = { at: num(raw?.at, now) };
  for (const k of NEED_KEYS) {
    const p = paramsOf(tuningNeeds, k);
    out[k] = clamp(num(raw?.[k], p.baseline), lo, hi);
  }
  // 同向计数（告警用）：只留数字、最多 alertStreak 个
  const n = Math.max(1, Math.floor(num(tuningNeeds.alertStreak, NEEDS_DEFAULTS.alertStreak)));
  const dirs = raw?.dirs && typeof raw.dirs === 'object' ? raw.dirs : {};
  out.dirs = {};
  for (const k of NEED_KEYS) {
    const arr = Array.isArray(dirs[k]) ? dirs[k].filter((x) => x === 1 || x === -1).slice(-n) : [];
    if (arr.length) out.dirs[k] = arr;
  }
  return out;
}

/**
 * 满足效果随时间衰减 → 需求回升（赛博生命路线 §D1：「有基线、随时间回升、被满足后回落」）。
 * 每过 1 小时 demand += decayPerHour，钳在 [clampMin, clampMax]；baseline 是满足后的回落锚点，
 * 不是收敛目标——所以「越久没做越想做」，社交欲涨到高位才主动搭话。
 * 纯函数，不写盘。now 可注入；跨天不特殊处理（需求是小时级的短期态，不是日结）。
 * 返回新对象，at 推进到 now（这样下次只算这段增量）。
 */
export function decayNeeds(state, tuningNeeds = {}, now = Date.now()) {
  const s = normalizeNeeds(state, tuningNeeds, now);
  const at = num(s.at, now);
  const hours = Math.max(0, (now - at) / 3600_000);
  if (hours <= 0) return s;
  const [lo, hi] = bounds(tuningNeeds);
  for (const k of NEED_KEYS) {
    const p = paramsOf(tuningNeeds, k);
    s[k] = clamp(round(s[k] + p.decayPerHour * hours), lo, hi);
  }
  s.at = now;
  return s;
}

const round = (v) => Math.round(v * 100) / 100;

/**
 * 一次满足/经历后的回写。delta 是 { 维度: ±数值 }（正数涨、负数落），
 * 由调用方按 source 决定给哪几维（见 index.mjs / autopilot.mjs 的钩子）：
 *   chat      → 社交欲、表达欲 +（聊痛快了更想聊；被冷落不回写，闸拦不回写）
 *   skipped   → 独处 +（她自己选了不说话，是偏好不是挫败）
 *   background→ 好奇心 +（刷到/看到新东西）
 *   worldx    → 社交欲或好奇心 +（小镇 interacts，本批只留接口不接出口）
 * 纯函数：先衰减到 now 再叠加 delta，同向计数随净变化方向追加；不写盘。
 */
export function applyNeedDelta(state, delta = {}, tuningNeeds = {}, now = Date.now()) {
  const s = decayNeeds(state, tuningNeeds, now);
  const [lo, hi] = bounds(tuningNeeds);
  const n = Math.max(1, Math.floor(num(tuningNeeds.alertStreak, NEEDS_DEFAULTS.alertStreak)));
  for (const k of NEED_KEYS) {
    const d = num(delta[k], 0);
    if (!d) continue;
    const before = s[k];
    s[k] = clamp(round(before + d), lo, hi);
    const net = s[k] - before;
    if (Math.abs(net) >= 0.5) {
      const dirs = Array.isArray(s.dirs[k]) ? s.dirs[k] : [];
      s.dirs[k] = [...dirs, Math.sign(net)].slice(-n);
    }
  }
  s.at = now;
  return s;
}

/**
 * 给模型看的简短倾向文本（只作输入，不是命令；不叠加新硬指令）。全在基线返回空串。
 * 只返回维度列表，不带标题/前缀——标题由注入点（context.mjs / plan.mjs）写，免得一句话出现两遍。
 * 能量维 D1 不进这里：没有任何 source 往它写负 delta，只会单调涨到 clampMax 钉死（约 2 小时后
 * 永远「能量有点高」变固定噪音）；D10 接上消耗/恢复/昼夜节律后再放开。
 */
export function needsText(state, tuningNeeds = {}, now = Date.now()) {
  const s = decayNeeds(state, tuningNeeds, now);
  const rows = [];
  for (const k of NEED_KEYS) {
    if (k === 'energy') continue; // D1 只持有数值；动力学是 D10 的事（见上）
    const p = paramsOf(tuningNeeds, k);
    const diff = s[k] - p.baseline;
    if (diff >= 8) rows.push(`${NEED_LABELS[k]}有点高（${Math.round(s[k])}）`);
    else if (diff <= -8) rows.push(`${NEED_LABELS[k]}有点低（${Math.round(s[k])}）`);
  }
  return rows.length ? rows.join('、') + '。' : '';
}

/** 面板需求读数：当前值 + 基线 + 偏离，供「她的一天」展示与验收归因 */
export function needsView(state, tuningNeeds = {}, now = Date.now()) {
  const s = decayNeeds(state, tuningNeeds, now);
  return NEED_KEYS.map((k) => {
    const p = paramsOf(tuningNeeds, k);
    return { key: k, label: NEED_LABELS[k], value: s[k], baseline: p.baseline, diff: round(s[k] - p.baseline) };
  });
}

/**
 * 告警判定：某维偏离基线 ≥ alertDeviation，或连续 alertStreak 次同向变动且当前值确实偏离。
 * 能量维与 needsText 一致不告警：D1 无消耗事件，它只单调胀到 clampMax 钉死（2026-12-22 线上每日必报）。
 * 返回 { key, label, reason, value, baseline, diff }[]；调用方拿去走 alert.mjs 去抖。
 * 纯判定，不发送、不写盘。
 */
export function needsAlert(state, tuningNeeds = {}, now = Date.now()) {
  const s = decayNeeds(state, tuningNeeds, now);
  const dev = num(tuningNeeds.alertDeviation, NEEDS_DEFAULTS.alertDeviation);
  const streak = Math.max(1, Math.floor(num(tuningNeeds.alertStreak, NEEDS_DEFAULTS.alertStreak)));
  const out = [];
  for (const k of NEED_KEYS) {
    if (k === 'energy') continue; // D1 只持有数值，动力学是 D10 的事
    const p = paramsOf(tuningNeeds, k);
    const diff = round(s[k] - p.baseline);
    const row = { key: k, label: NEED_LABELS[k], reason: '', value: s[k], baseline: p.baseline, diff };
    if (Math.abs(diff) >= dev) {
      out.push({ ...row, reason: '偏离基线' });
      continue;
    }
    // dirs 记的是 delta 事件方向，decay 的持续回升不写 dirs；若数值已回到基线附近，
    // 残留的连续同向事件不再算异常（2026-12-22「好奇心 55、基线 55，却报有点低」）
    const dirs = Array.isArray(s.dirs?.[k]) ? s.dirs[k] : [];
    if (Math.abs(diff) >= 8 && dirs.length >= streak && dirs.slice(-streak).every((x) => x === dirs[dirs.length - 1])) {
      out.push({ ...row, reason: `连续 ${streak} 次同向` });
    }
  }
  return out;
}

/**
 * source → 各维 delta（满足后回落的幅度，取 tuning 的 satisfyDelta 取负）。
 * 集中定义，调用点只传 source，避免散落各处的魔数。
 *   chat       真开口聊了 → 社交欲、表达欲回落
 *   skipped    她自己选了不说话 → 独处回落（安静够了）
 *   background 刷到/看到新东西 → 好奇心回落（见过世面了）
 *   worldx     小镇搭了话/探了险 → 社交欲、好奇心回落（本批只留接口，不接出口）
 * 注意：闸拦（冷静窗/限流/仲裁/熔断）不调这里——闸拦住 ≠ 被冷落，不许回写社交欲。
 */
export function sourceDelta(source, tuningNeeds = {}) {
  const d = {};
  const sat = (k) => -paramsOf(tuningNeeds, k).satisfyDelta;
  switch (source) {
    case 'chat': d.social = sat('social'); d.expression = sat('expression'); break;
    case 'skipped': d.solitude = sat('solitude'); break;
    case 'background': d.curiosity = sat('curiosity'); break;
    case 'worldx': d.social = sat('social'); d.curiosity = sat('curiosity'); break;
    default: break; // 未知 source 不回写
  }
  return d;
}

/** source 的每日计数 key（告警归因：一天最多记几笔，避免刷屏；随日期换 key 自动清零） */
export const needDayKey = (source, date = localDate()) => `need:${String(source || 'chat')}:${date}`;
