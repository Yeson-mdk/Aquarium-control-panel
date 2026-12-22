/**
 * 批次⑤ D1 内生需求层单测（2026-12-22）
 * 覆盖 12-11 评审测试清单：衰减/满足回落纯函数、闸拦不回写、plan/context 输入含 needs、
 * 需求不落 memory.add()、写 self 的两处 prompt 不含需求摘要、参数化、告警判定。
 * 纯函数可注入 now，不联网、不碰真数据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import './_env.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeConfig, writeSecrets, readActions } from '../store.mjs';
import * as needs from '../needs.mjs';
import * as mind from '../mind.mjs';
import * as memory from '../memory.mjs';
import * as context from '../qq/context.mjs';

writeSecrets({ llmApiKey: 'sk-test' });
writeConfig({ qq: { ownerQQ: '999' } });
const T = {}; // 默认参数
const H = 3600_000;

// ─── 纯函数：衰减与满足回落 ─────────────────────────────────
test('N1 需求随时间回升、钳在上限（越久没做越想做）', () => {
  const s0 = needs.freshNeeds(T, 0);
  const s2 = needs.decayNeeds(s0, T, 2 * H);
  assert.equal(s2.social, 56, '50 + 3/h × 2h');
  const s100 = needs.decayNeeds(s0, T, 1000 * H);
  assert.equal(s100.social, 100, '钳在 clampMax 不飞顶');
  assert.equal(s100.at, 1000 * H);
});

test('N2 满足后回落、钳在下限（做完暂时不想了）', () => {
  const s0 = needs.freshNeeds(T, 0);
  const after = needs.applyNeedDelta(s0, { social: -12 }, T, 0);
  assert.equal(after.social, 38);
  const floor = needs.applyNeedDelta(s0, { social: -999 }, T, 0);
  assert.equal(floor.social, 0, '钳在 clampMin');
});

test('N3 衰减先于叠加：同一时刻算增量不重复、不倒退', () => {
  const s0 = needs.freshNeeds(T, 0);
  const s2 = needs.decayNeeds(s0, T, 2 * H);      // 56
  const after = needs.applyNeedDelta(s2, needs.sourceDelta('chat', T), T, 2 * H); // -12
  assert.equal(after.social, 44, '56-12=44');
  const again = needs.decayNeeds(after, T, 2 * H); // 同一时刻，不再动
  assert.equal(again.social, 44);
});

test('N4 sourceDelta：满足类回落，未知 source 空（闸拦分支不回写）', () => {
  assert.deepEqual(needs.sourceDelta('chat', T), { social: -12, expression: -10 });
  assert.deepEqual(needs.sourceDelta('skipped', T), { solitude: -10 });
  assert.deepEqual(needs.sourceDelta('background', T), { curiosity: -12 });
  assert.deepEqual(needs.sourceDelta('worldx', T), { social: -12, curiosity: -12 });
  assert.deepEqual(needs.sourceDelta('blocked', T), {}, '冷静窗/限流/仲裁拦下 → 不回写');
  assert.deepEqual(needs.sourceDelta('', T), {});
});

test('N5 纯函数不改入参（可注入 now/rng 的不可变语义）', () => {
  const s0 = needs.freshNeeds(T, 0);
  const orig = JSON.stringify(s0);
  needs.decayNeeds(s0, T, 10 * H);
  needs.applyNeedDelta(s0, { social: -5 }, T, 0);
  assert.equal(JSON.stringify(s0), orig, '入参未被就地修改');
});

// ─── 告警判定 ───────────────────────────────────────────────
test('N6 偏离基线 ≥N 告警；连续 N 次同向告警', () => {
  const s0 = needs.freshNeeds(T, 0);
  const high = needs.applyNeedDelta(s0, { social: 40 }, T, 0); // 90，偏离 40 ≥ 30
  assert.ok(needs.needsAlert(high, T, 0).some((x) => x.key === 'social' && x.reason === '偏离基线'));
  const streak = needs.applyNeedDelta(needs.applyNeedDelta(needs.applyNeedDelta(s0, { social: 5 }, T, 0), { social: 5 }, T, 0), { social: 5 }, T, 0);
  assert.ok(needs.needsAlert(streak, T, 0).some((x) => x.key === 'social' && /连续 3 次/.test(x.reason)));
  assert.deepEqual(needs.needsAlert(s0, T, 0), [], '全在基线不告警');
});

// ─── 参数化（tuning.json needs 段，按 mtime 热生效） ──────────
test('N7 tuning needs 段：默认有值、只认数字、reset 回默认', async () => {
  const t = await import('../qq/tuning.mjs');
  const cur = t.tuning().needs;
  assert.equal(cur.social.baseline, 50);
  assert.equal(cur.alertDeviation, 30);
  t.writeTuning({ needs: { social: { baseline: 70 }, alertStreak: 5 } });
  const c2 = t.tuning().needs;
  assert.equal(c2.social.baseline, 70, '覆盖生效');
  assert.equal(c2.social.decayPerHour, 3, '没覆盖的键保留默认');
  assert.equal(c2.alertStreak, 5);
  t.writeTuning({ needs: { social: { baseline: 'oops' } } });
  assert.equal(t.tuning().needs.social.baseline, 70, '写坏值忽略');
  t.resetTuning();
  assert.equal(t.tuning().needs.social.baseline, 50, 'reset 回默认');
});

// ─── 落盘 / 护栏 ─────────────────────────────────────────────
test('N8 applyNeedDelta 只写 mind.json，不写 memory.add()', () => {
  const actsBefore = readActions().length;
  const memBefore = JSON.stringify(memory.memoryView(50));
  mind.applyNeedDelta({ social: -12 }, { source: 'chat', now: Date.now() });
  assert.equal(readActions().length, actsBefore, '不产生任何动作日志（含 memory.add）');
  assert.equal(JSON.stringify(memory.memoryView(50)), memBefore, '记忆流不变');
  const file = join(process.env.YANGYU_DATA, 'mind.json');
  assert.ok(existsSync(file), 'needs 落在 mind.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(raw.needs && typeof raw.needs.social === 'number', 'mind.json 带 needs 数值');
});

test('N9 stateText（写 self 两处用的）不含需求摘要，needsText 独立', () => {
  mind.applyNeedDelta({ social: -40 }, { source: 'chat', now: Date.now() });
  const st = mind.stateText();
  assert.ok(!/社交欲|好奇心|表达欲|独处|能量/.test(st), 'stateText 不带需求——防写进 self 喂人设门控');
  const nt = mind.needsText();
  assert.ok(typeof nt === 'string', 'needsText 独立可调用');
});

test('N10 contextText 带需求段（独立注入点，走 needsText 不走 stateText）', async () => {
  // 把社交欲压到基线以下，让 needsText 非空
  mind.applyNeedDelta({ social: -30 }, { source: 'chat', now: Date.now() });
  const ctx = await context.contextText('你好', '999', 'owner');
  assert.ok(ctx.includes('## 这会儿的心思'), 'context 拼了需求段');
  assert.ok(ctx.includes('只是倾向'), '标明不是命令、不叠加硬指令');
});

test('N11 能量不进 needsText、前缀不重复（标题由注入点写）', () => {
  const s0 = needs.freshNeeds(T, 0);
  const pegged = needs.decayNeeds(s0, T, 100 * H); // 能量 65 + 5/h × 100h → 钳在 100 钉死
  assert.equal(pegged.energy, 100, '能量只涨不落（D1 无消耗事件）');
  const nt = needs.needsText(pegged, T, 100 * H);
  assert.ok(!/能量/.test(nt), '钉在 100 也不进提示——免得每条 prompt 永远带「能量有点高」的固定噪音（D10 再放开）');
  assert.ok(/社交欲有点高/.test(nt), '其它维度照常（100h 未满足 → 社交欲涨满）');
  assert.ok(!nt.startsWith('这会儿的心思'), 'needsText 只给维度列表，标题由注入点写，不重复出现');
});

