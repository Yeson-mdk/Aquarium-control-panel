import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA, readActions } from '../store.mjs';
import * as memory from '../memory.mjs';

const FILE = join(DATA, 'memories.json');
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

// 1501 条已经超上限；最老两条最淡，add 一条后会挤掉这两条。
// oldestKind 决定第一条是不是群背景——用它控制「静默还是照记」。
function seed(oldestKind) {
  const all = Array.from({ length: 1501 }, (_, i) => ({
    id: `e${i}`,
    kind: i === 0 ? oldestKind : 'background',
    text: i === 0 ? '看了《旧视频》：一段想法' : `「群·112489314」某人：背景 ${i}`,
    imp: 1,
    ts: iso(now - (1501 - i) * 60000),
    seen: null, n: 0, keys: [],
  }));
  writeFileSync(FILE, JSON.stringify(all));
}
const fullLogs = () => readActions().filter((a) => /记忆本子塞满/.test(a.detail || ''));

test('满库挤掉的全是群背景 → 静默代谢，不写活动记录', () => {
  seed('background');
  const before = fullLogs().length;
  memory.add({ kind: 'background', imp: 1, text: '「群·112489314」某人：又一句新话' });
  assert.equal(fullLogs().length, before, '群背景高频低价值，逐条记日志只会刷屏');
});

test('满库挤掉非群背景 → 照记，并注明另有几条群背景静默', () => {
  seed('watch');
  const before = fullLogs().length;
  memory.add({ kind: 'background', imp: 1, text: '「群·112489314」某人：又一句新话' });
  const logs = fullLogs();
  assert.equal(logs.length, before + 1, '有价值条目被挤掉必须留痕');
  assert.match(logs.at(-1).detail, /挤掉 1 条最淡的：看了《旧视频》/);
  assert.match(logs.at(-1).detail, /另有 1 条群背景静默代谢/);
});
