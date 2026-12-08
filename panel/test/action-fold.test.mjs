import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldFallbacks, fallbackInfo } from '../action-fold.mjs';

const at = (h, m, d = '2026-12-08') => `${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`;
const REASON = '主模型 gemini-3.8-flash 超过 10 秒未响应';
const fb = (t, reason = REASON) => ({
  ts: t, kind: 'llm', source: 'auto', ok: false, target: 'gemini-3.8-flash',
  detail: `${reason}，降档到备用模型 deepseek-flash`,
  meta: { llmFallback: 1, primary: 'gemini-3.8-flash', fallback: 'deepseek-flash', reason },
});
const oldFb = (t) => ({
  ts: t, kind: 'llm', source: 'auto', ok: false, target: 'gemini-3.8-flash',
  detail: `聊天模型报错（${REASON}），降档到备用模型 deepseek-flash`,
});
const watch = (t) => ({ ts: t, kind: 'watch', source: 'auto', detail: '看了个视频' });

test('1. 六次连续降档（10:53–10:59）合成一组，明细一条不少', () => {
  // 列表按时间从新到旧，和 GET /api/actions 的 reverse 一致
  const list = [fb(at(10, 59)), fb(at(10, 59)), fb(at(10, 56)), fb(at(10, 54)), fb(at(10, 53)), fb(at(10, 53))];
  const out = foldFallbacks(list);
  assert.equal(out.length, 1, '六条合并成一条');
  assert.equal(out[0].__fb.count, 6);
  assert.equal(out[0].__fb.items.length, 6);
  assert.equal(out[0].__fb.firstTs, at(10, 59), '区间起点是最新那条');
  assert.equal(out[0].__fb.lastTs, at(10, 53), '区间终点是最旧那条');
  assert.equal(out[0].__fb.reason, REASON);
});

test('2. 单条降档不折叠，保留原时间显示', () => {
  const out = foldFallbacks([fb(at(10, 53))]);
  assert.equal(out.length, 1);
  assert.equal(out[0].__fb.count, 1, '单条仍带标记，渲染层照 count>1 判断不折叠');
});

test('3. 间隔超过 10 分钟不合并', () => {
  const out = foldFallbacks([fb(at(11, 5)), fb(at(10, 50))]);
  assert.equal(out.length, 2);
  assert.equal(out[0].__fb.count, 1);
  assert.equal(out[1].__fb.count, 1);
});

test('4. 跨天不合并（免得活动记录日期分组错乱）', () => {
  const out = foldFallbacks([fb(at(0, 2, '2026-12-09')), fb(at(23, 58, '2026-12-08'))]);
  assert.equal(out.length, 2);
});

test('5. 原因不同不合并（配置错 vs 超时，是两回事）', () => {
  const out = foldFallbacks([fb(at(10, 59)), fb(at(10, 57), 'API Key 无效')]);
  assert.equal(out.length, 2);
});

test('6. 老日志没有 meta，按文案也能识别并折叠', () => {
  const out = foldFallbacks([oldFb(at(10, 59)), oldFb(at(10, 55))]);
  assert.equal(out.length, 1);
  assert.equal(out[0].__fb.count, 2);
  assert.equal(out[0].__fb.primary, '', '老日志没结构化字段，展示用 reason 原文');
  assert.match(out[0].__fb.reason, /降档到备用模型/);
});

test('7. 普通动作不受影响，降档组也不会把夹在中间的动作吞掉', () => {
  const list = [fb(at(10, 59)), watch(at(10, 58)), fb(at(10, 57))];
  const out = foldFallbacks(list);
  assert.equal(out.length, 3, '中间的动作独立保留');
  assert.equal(out[1].__fb, undefined);
  assert.equal(out[1].kind, 'watch');
  // 相邻降档才合并：隔着一条动作的两条不合并（它们本就不是连续刷屏）
  assert.equal(out[0].__fb.count, 1);
  assert.equal(out[2].__fb.count, 1);
});

test('8. 非降档的 llm 日志不误伤', () => {
  const log = { ts: at(10, 53), kind: 'llm', source: 'auto', detail: '测试回话模型：gemini-3.8-flash 正常' };
  assert.equal(fallbackInfo(log), null);
  const out = foldFallbacks([log, log]);
  assert.equal(out.length, 2);
  assert.equal(out[0].__fb, undefined);
});

test('9. 非数组输入原样返回', () => {
  assert.equal(foldFallbacks(null), null);
  assert.equal(foldFallbacks(undefined), undefined);
});
