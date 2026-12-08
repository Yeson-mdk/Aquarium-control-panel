/**
 * 表情包频率硬闸：程序侧的出口限流，跟模型听不听话无关。
 *
 * 背景：面板「手感调参 → 表情包」那三个数字（ownerEvery/friendEvery/groupEvery）以前只是
 * 写进 system 里的一句「大约 N 条配 1 张」软约定。DeepSeek 会照办，Gemini（跟当年 v4pro 一样）
 * 把它当中段废话，于是条条都发图——调参怎么改都没用。这里在 reply 出口按同一个数字真掐，
 * 模型想发也发不出去，调参从此是硬指标。
 *
 * 计数口径：每个会话各自记「距上次真的发了图，过了几条回复」。发过就清零，之后每条 +1，
 * 攒够 N 条再放行下一张。从没发过时按「已经攒够」算（大数），所以第一条想发就能发，
 * 不会一上来憋着——跟说明书「情绪对得上就发，别憋着」一致。
 */
import { tuning } from './tuning.mjs';

const since = new Map(); // peerKey -> 距上次发图过了几条回复
let enabled = true;      // 只给测试临时关；生产恒开

/** 测试用：清掉所有会话的计数（每个用例各自从「第一条能发」开始）。 */
export function resetStickerQuota() { since.clear(); }
/** 测试用：临时开关，关掉等于老行为（每条想发就发）。 */
export function setStickerQuota(on) { enabled = !!on; }

/** 这个会话当前几配一：跟 prompt 里替换的数字同源，钳 1~10，写坏文件也不至于放飞 */
function everyFor(peerKey) {
  const st = tuning().sticker || {};
  const raw = peerKey === 'owner' ? st.ownerEvery
    : String(peerKey || '').startsWith('g:') ? st.groupEvery : st.friendEvery;
  return Math.max(1, Math.min(10, Math.round(Number(raw) || 2)));
}

/**
 * 一条回复定稿了：这轮要不要真的把图发出去。
 * @param peerKey 会话钥匙（owner / g:xxx / p:xxx），按会话各自计数
 * @param want    这条是否想发图（out.sticker 有值）
 * @param force   是否明确要图（「来个表情/来一张」、自拍）——豁免，照发不算超额
 * @returns {boolean} true=放行这张图，false=吞掉（没图时无意义）
 */
export function stickerSlot(peerKey, want, force = false) {
  if (!enabled) return true;
  const key = String(peerKey || 'owner');
  const n = everyFor(key);
  const cur = since.get(key) ?? n; // 没发过：当作已经攒够，第一条就能发
  if (force) {
    since.set(key, 0); // 明确要的照发，但也算「刚发过一张」，重新起算
    return true;
  }
  const next = cur + 1;
  if (want && next >= n) {
    since.set(key, 0);
    return true;
  }
  since.set(key, next); // 没发图也占一条，免得一直攒着不放
  return false;
}
