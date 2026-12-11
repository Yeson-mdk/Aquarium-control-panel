import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// 召回归因：只读旁路，绝不能改变 recall 本身的返回值或 seen/n
const memory = await import('../memory.mjs');
const lastTrace = () => memory.recallTraces().at(-1);

test('recall 旁路诊断：选中条目与返回一致，分数拆分对得上，返回值没塞字段', () => {
  const e = memory.add({ kind: 'watch', imp: 4, text: '归因测试_猫猫视频', keys: ['up:归因猫'] });
  const top = memory.recall('归因猫', { keys: ['up:归因猫'], touch: false });
  const tr = lastTrace();
  assert.equal(tr.source, 'live');
  assert.equal(tr.query, '归因猫');
  assert.deepEqual(tr.selected.map((x) => x.id), top.map((x) => x.id), '诊断的选中清单 = 实际返回清单');
  const c = tr.candidates.find((x) => x.id === e.id && x.decision === 'selected');
  assert.ok(c, '命中的条目在诊断里标成 selected');
  assert.equal(c.reason, 'key_hit');
  const sp = c.score;
  assert.ok(sp.total > 0);
  const sum = sp.parts.recency + sp.parts.importance + sp.parts.relevance;
  assert.ok(Math.abs(sum * sp.disc - sp.total) < 0.01, '拆分 × 折扣 = 总分（面板和实际打分同源）');
  assert.ok(!('_trace' in top[0]), 'recall 返回值形状没变');
});

test('召回审计：scope / dead / kinds 的放行与拒绝原因都留得下来', () => {
  const mine = memory.add({ kind: 'chat', imp: 3, text: '归因测试_A群私事', keys: ['g:91001'] });
  const dead = memory.add({ kind: 'self', imp: 4, text: '归因测试_旧洞察' });
  assert.ok(memory.retire(dead.id));

  memory.recall('归因测试_A群私事', { keys: ['g:91001'], scope: ['g:91002'], touch: false });
  const tr1 = lastTrace();
  assert.ok(tr1.candidates.some((c) => c.id === mine.id && c.reason === 'scope'), '别的群被 scope 挡下并记原因');

  memory.recall('归因测试_旧洞察', { kinds: ['self'], touch: false });
  const tr2 = lastTrace();
  assert.ok(tr2.candidates.some((c) => c.id === dead.id && c.reason === 'dead'), 'retire 的洞察被挡下并记原因');

  memory.recall('归因测试_旧洞察', { kinds: ['watch'], touch: false });
  assert.ok(lastTrace().counts.filtered.kinds >= 1, 'kinds 过滤计数');
});

test('面板试跑标成 probe，且不改「上次想起」', () => {
  const e = memory.add({ kind: 'watch', imp: 3, text: '归因测试_试跑视频' });
  const before = memory.allEntries().find((x) => x.id === e.id);
  const tr = memory.recallExplain('归因测试_试跑视频');
  assert.equal(tr.source, 'probe');
  assert.equal(tr.touch, false);
  const after = memory.allEntries().find((x) => x.id === e.id);
  assert.equal(after.n, before.n);
  assert.equal(after.seen, before.seen);
});

test('诊断只留最近 12 次，不无限涨', () => {
  for (let i = 0; i < 15; i++) memory.recall('归因测试_无结果' + i, { touch: false });
  assert.equal(memory.recallTraces().length, 12);
});

test('④a 记忆冲突检测：同实体高 imp 一正一反只标记不删除，核完可清标记', () => {
  const a = memory.add({ kind: 'watch', imp: 5, text: '冲突测试：她跟观星者约好一直用广角拍', keys: ['up:冲突UP'], source: 'bilibili' });
  const b = memory.add({ kind: 'watch', imp: 4, text: '冲突测试：她跟观星者不再用广角拍，改成长焦', keys: ['up:冲突UP'], source: 'bilibili' });
  const pairs = memory.conflicts();
  assert.ok(pairs.some((p) => [p.a.id, p.b.id].sort().join('|') === [a.id, b.id].sort().join('|')), '同一 UP 的两条矛盾记忆配成一对');
  const live = memory.allEntries().filter((e) => e.id === a.id || e.id === b.id);
  assert.ok(live.every((e) => (e.flags || []).includes('conflict')), '双方都打标记');
  assert.ok(live.every((e) => !e.dead), '不自动 retire、不自动删');
  assert.ok(memory.memoryView(50).conflicts.some((p) => p.a.id === a.id || p.b.id === b.id), '面板视图能看到');
  assert.ok(memory.clearConflict(a.id));
  assert.equal(memory.conflicts().some((p) => p.a.id === a.id || p.b.id === b.id), false, '号主核完清标记');
  assert.ok(memory.allEntries().some((e) => e.id === a.id), '正文还在');
});

test('④a 冲突检测不误报：不同实体、或没有否定词，都不算矛盾', () => {
  const n = memory.conflicts().length;
  memory.add({ kind: 'watch', imp: 5, text: '冲突测试二：她喜欢广角拍星空', keys: ['up:另一个UP'] });
  memory.add({ kind: 'watch', imp: 5, text: '冲突测试二：她喜欢长焦拍星空', keys: ['up:另一个UP'] });
  assert.equal(memory.conflicts().length, n, '没有「不再/改成」这类否定或取代，不标记');
});
