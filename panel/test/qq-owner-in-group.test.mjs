import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { replyQqForBatch } from '../qq/index.mjs';

const OWNER = '123456';

test('群聊：号主发完、别人接一句，仍按号主给工具（查资料不会被砍）', () => {
  const batch = [
    { qq: OWNER, text: '查一下灰烬之国的游戏攻略' },
    { qq: '999', text: '攻略啥呀' },
  ];
  assert.equal(replyQqForBatch(batch, 'g:1132348370', '999', OWNER), OWNER);
});

test('群聊：最后一条是号主，照旧认号主', () => {
  const batch = [{ qq: '999', text: '啊' }, { qq: OWNER, text: '再查一下' }];
  assert.equal(replyQqForBatch(batch, 'g:1', OWNER, OWNER), OWNER);
});

test('群聊：这批没号主说话，认最后一条的人（原行为）', () => {
  const batch = [{ qq: '888', text: '甲' }, { qq: '999', text: '乙' }];
  assert.equal(replyQqForBatch(batch, 'g:1', '999', OWNER), '999');
});

test('私聊：不改行为，直接沿用传进来的对象', () => {
  assert.equal(replyQqForBatch([{ qq: OWNER }], 'owner', OWNER, OWNER), OWNER);
  assert.equal(replyQqForBatch([{ qq: OWNER }], 'p:999', '999', OWNER), '999');
});

test('空批次 / 没配号主号也不炸', () => {
  assert.equal(replyQqForBatch([], 'g:1', '999', OWNER), '999');
  assert.equal(replyQqForBatch(undefined, 'g:1', '999', ''), '999');
});

test('静态守：flush 真用了这个判定，别只留个没人调的函数', () => {
  const src = readFileSync(new URL('../qq/index.mjs', import.meta.url), 'utf-8');
  assert.match(src, /const speakerQq = replyQqForBatch\(batch, peer, t\.qq \|\| c\.lastQq/);
  assert.match(src, /qq: speakerQq \|\| undefined/);
});
