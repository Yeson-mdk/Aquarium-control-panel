/**
 * 活动记录：重复降档日志折叠（2026-12-08）
 *
 * 聊天竞速一触发就往 actions.jsonl 写一条降档日志，Gemini 持续超时时
 * 几分钟能刷满一屏，真正重要的动作反被挤没。这里只在「读出来展示」时
 * 把同一原因、时间相邻的降档合成一条；不改写入、不改原始日志，
 * 展开还能逐条看。单条不折叠。
 */
const GAP_MS = 10 * 60 * 1000;

function day(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 认出降档日志：新日志看 meta，老日志按文案兜底 */
export function fallbackInfo(a) {
  if (!a || typeof a !== 'object') return null;
  const m = a.meta;
  if (m && m.llmFallback) {
    return {
      key: `v2|${m.primary || ''}|${m.fallback || ''}|${m.reason || ''}`,
      primary: String(m.primary || ''),
      fallback: String(m.fallback || ''),
      reason: String(m.reason || ''),
    };
  }
  if (a.kind === 'llm' && /降档到备用模型/.test(String(a.detail || ''))) {
    const detail = String(a.detail || '');
    return { key: `v1|${detail}`, primary: '', fallback: '', reason: detail };
  }
  return null;
}

/**
 * 折叠连续同类降档。list 按时间从新到旧（GET /api/actions 已 reverse）。
 * 合并条件：同一 key + 相邻两条间隔 ≤ 10 分钟 + 同一天（跨天不合并，免得日期分组错乱）。
 */
export function foldFallbacks(list) {
  if (!Array.isArray(list)) return list;
  const out = [];
  for (const a of list) {
    const info = fallbackInfo(a);
    const group = out.length ? out[out.length - 1]?.__fb : null;
    const ts = a?.ts ? new Date(a.ts).getTime() : NaN;
    const near = Number.isFinite(ts) && group
      && Math.abs(ts - group.anchorTs) <= GAP_MS
      && day(ts) === day(group.anchorTs);
    if (info && group && group.key === info.key && near) {
      group.count += 1;
      group.anchorTs = ts; // 数值时间戳，跟 ts 相减才有意义；firstTs/lastTs 留原字符串给前端显示
      group.lastTs = a.ts;
      group.items.push(a);
      continue;
    }
    out.push(info
      ? { ...a, __fb: { ...info, count: 1, anchorTs: ts, firstTs: a.ts, lastTs: a.ts, items: [a] } }
      : a);
  }
  return out;
}
