/**
 * BreezeBlue 云端 TTS：她专属的「大肥鱼」声线（voc_8yud7hz7c9q2）。
 * 走官方 HTTP API，跟 etts.mjs（微软 WebSocket 私有协议）完全是两套，别指望只换地址就能用。
 * 零依赖：Node 22 自带 fetch / AbortSignal.timeout。
 *
 * 安全：apiKey 只从 secrets.json 读，绝不写进日志、聊天或页面回传。
 * 失败一律抛错，由上层 tts.mjs 决定降级到哪里；这里不重试、不吞错。
 */
import { readSecrets } from '../store.mjs';

const ENDPOINT = 'https://api.breeze.blue/v1/text-to-speech';
export const DEFAULT_VOICE_ID = 'voc_8yud7hz7c9q2'; // 大肥鱼·迷糊版（正式 voc_ ID，不是 gvi_ 预览）
const TIMEOUT_MS = 20000;

/** 页面试听/诊断用：Key 配了没（只回布尔，不回真值） */
export const hasBreezeKey = () => !!String(readSecrets().breezeApiKey || '').trim();

/**
 * 一段话 → mp3 Buffer。
 * @param {string} text 要说的话（上层已经过滤过 markdown 符号）
 * @param {string} voiceId 音色 ID，空 = 默认大肥鱼
 * @param {string} apiKey 显式传入（试听时用）；不传就从 secrets.json 读
 */
export async function breezeMp3(text, voiceId = '', apiKey = '') {
  const key = String(apiKey || readSecrets().breezeApiKey || '').trim();
  if (!key) throw new Error('BreezeBlue 没配 API Key');
  const id = String(voiceId || DEFAULT_VOICE_ID).trim();
  let body = String(text || '').trim();
  if (!body) throw new Error('BreezeBlue 没有要说的话');
  // 尾部停顿缓冲：这个接口只收纯文本（没有 SSML 的 break），NapCat 转 SILK 按帧裁切
  // 会吞掉末尾不足一帧的最后一个字。末尾补个句号/省略号，让它留一段收尾静音。
  // 已有停顿标点就不重复加；语气规则生成的「……/！/？」等也算。
  if (!/[。．.!！?？…~～]$/.test(body)) body += '。';
  // 官方限长 1000 字符；留余量，超了直接拒（上层本就有 140 字截断，正常到不了）
  if (body.length > 1000) throw new Error(`BreezeBlue 文本太长（${body.length} 字）`);

  const url = `${ENDPOINT}/${encodeURIComponent(id)}?output_format=mp3`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'content-type': 'application/json',
        accept: 'audio/mpeg',
      },
      body: JSON.stringify({ text: body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`BreezeBlue 连不上（${e.name === 'TimeoutError' ? '超时' : '网络'})`);
  }
  if (!res.ok) {
    // 错误体最多读一小段，且不回显 Key（Key 只在请求头，不会出现在 body）
    let detail = '';
    try { detail = (await res.text()).slice(0, 160); } catch { /* 读不到就算了 */ }
    const hint = res.status === 401 ? 'Key 不对' : res.status === 429 ? '额度用完/限流' : res.status >= 500 ? '服务端抽风' : '请求被拒';
    throw new Error(`BreezeBlue ${res.status} ${hint}${detail ? `：${detail}` : ''}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('BreezeBlue 没给音频');
  return buf;
}
