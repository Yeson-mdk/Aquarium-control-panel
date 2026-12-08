import './_env.mjs';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const { stickerSlot, resetStickerQuota, setStickerQuota } = await import('../qq/sticker-quota.mjs');
const { writeTuning, resetTuning } = await import('../qq/tuning.mjs');

beforeEach(() => { resetStickerQuota(); setStickerQuota(true); resetTuning(); });
after(() => { setStickerQuota(true); resetTuning(); });

// 一条回复：want=这条想不想发图，force=是否明确要图。返回闸放不放行
const slot = (peer, want, force = false) => stickerSlot(peer, want, force);

test('频率硬闸：默认 2 配 1，第一条能发，之后隔一条才放行', () => {
  // ownerEvery 默认 2：cur 初始当 n=2 → 第一条 want，next=3>=2 放行、清零
  assert.equal(slot('owner', true), true, '第一条想发就发，不憋着');
  assert.equal(slot('owner', false), false, '第二条没图：占一条');
  assert.equal(slot('owner', true), true, '第三条攒够：放行');
});

test('频率硬闸：调参写几配一就几配一，热生效', () => {
  writeTuning({ sticker: { groupEvery: 4 } });
  // g: 群：4 配 1
  assert.equal(slot('g:100', true), true, '第一条放行');
  assert.equal(slot('g:100', true), false, '第二条被拦');
  assert.equal(slot('g:100', false), false, '第三条没图');
  assert.equal(slot('g:100', true), false, '第四条还没攒够（2+1=3<4）');
  assert.equal(slot('g:100', true), true, '第五条放行');
  // 号主私聊走 ownerEvery，不受群参数影响
  assert.equal(slot('owner', true), true, '号主自己的会话独立计数、独立参数');
});

test('频率硬闸：三个会话各自计数，互不串台', () => {
  writeTuning({ sticker: { ownerEvery: 2, friendEvery: 2, groupEvery: 2 } });
  assert.equal(slot('owner', true), true);
  assert.equal(slot('g:200', true), true, '群第一次也是能发');
  assert.equal(slot('p:300', true), true, '好友第一次也能发');
  // 三个会话刚都发过，各自要重新攒
  assert.equal(slot('owner', true), false);
  assert.equal(slot('g:200', true), false);
  assert.equal(slot('p:300', true), false);
});

test('频率硬闸：明确要图豁免（命令/自拍/跨会话），不占额度也不被拦', () => {
  writeTuning({ sticker: { ownerEvery: 10 } }); // 10 配 1，正常几乎发不出
  assert.equal(slot('owner', true, true), true, 'force 照发');
  assert.equal(slot('owner', true, true), true, '连续明确要图，次次都发');
  // force 会重置计数：之后按新的一轮算
  assert.equal(slot('owner', true), false, 'force 之后重新起算，普通想发被拦');
});

test('频率硬闸：关掉等于老行为（测试/回滚用），生产恒开', () => {
  setStickerQuota(false);
  assert.equal(slot('owner', true), true);
  assert.equal(slot('owner', true), true, '关掉后条条放行');
  assert.equal(slot('owner', true), true);
});

test('频率硬闸：写坏文件不放飞，钳在 1~10', () => {
  writeTuning({ sticker: { groupEvery: 0 } }); // 0 → || 2 兜底
  assert.equal(slot('g:400', true), true, '0 兜底成 2，第一条照发');
  assert.equal(slot('g:400', true), false, '第二条被拦');
});
