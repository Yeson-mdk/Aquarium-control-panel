/**
 * 统一语音出口：所有要出声的地方（QQ 发语音、面板试听）都走这里。
 * 按配置选 provider：
 *   - breeze：BreezeBlue 专属飞鱼声线（要 Key），失败自动降级到微软
 *   - edge（默认）：微软 Edge TTS，零成本，跟改动前一模一样
 *
 * emotion（哭腔档位）只对 breeze 生效：走 BreezeBlue 的 instructions 字段；
 * 降级到微软时忽略它——Edge 没有这个字段，情绪仍靠文本标点 / 语气词带出来（12-11 那层）。
 * 所以「要哭腔」和「要标点情绪」是两层、可叠加，不会互相顶掉。
 *
 * 降级是「只对本次生效」：这次 Key 错了就这次用微软，下次配好了还会再试 BreezeBlue。
 * 降级原因写进 state.ttsFallback（面板可读），不写进聊天/日志正文，免得泄 Key 或吓到号主。
 */
import { readConfig, readState, writeState, localDate, nowIso } from '../store.mjs';
import { edgeTtsMp3 } from './etts.mjs';
import { breezeMp3, DEFAULT_VOICE_ID } from './breeze.mjs';

const providerOf = () => String(readConfig().qq?.ttsProvider || 'edge').trim();

/** 当前生效的语音配置（面板展示用，不含 Key） */
export function ttsView() {
  const c = readConfig().qq || {};
  return {
    provider: providerOf(),
    breezeVoiceId: String(c.ttsVoiceId || DEFAULT_VOICE_ID),
    voiceChance: Number(c.ttsVoiceChance ?? 30),
    dailyLimit: Number(c.ttsDailyLimit ?? 30),
    maxChars: Number(c.ttsMaxChars ?? 140),
  };
}

/** 记一次降级（只留最近 20 条，供面板显示「最近为何换回微软声」） */
function recordFallback(reason) {
  try {
    const s = readState();
    const list = Array.isArray(s.ttsFallback) ? s.ttsFallback : [];
    list.unshift({ at: nowIso(), reason: String(reason || '').slice(0, 100) });
    writeState({ ...s, ttsFallback: list.slice(0, 20) });
  } catch { /* 记账失败不影响出声 */ }
}

/**
 * 一段话 → mp3 Buffer。voice 是给微软用的对外嗓音名（Meijia/Flo/Eddy 或微软音色 id）。
 * provider=breeze 且失败时，自动退回微软，并返回 { buf, provider } 让调用方知道实际用了谁。
 * @param {string} emotion 哭腔档位（voice-emotion 的 key），只对 breeze 生效
 * @returns {Promise<{buf: Buffer, provider: 'breeze'|'edge', fellBack: boolean}>}
 */
export async function ttsMp3(text, voice = 'Meijia', emotion = '') {
  if (providerOf() === 'breeze') {
    const c = readConfig().qq || {};
    try {
      // 第三个参数 apiKey 留空 = 从 secrets 读；第四个才是情绪档位
      const buf = await breezeMp3(text, c.ttsVoiceId || DEFAULT_VOICE_ID, '', emotion);
      return { buf, provider: 'breeze', fellBack: false };
    } catch (e) {
      recordFallback(e.message);
      const buf = await edgeTtsMp3(text, voice); // 微软再失败就往上抛，deliver 会改成发文字
      return { buf, provider: 'edge', fellBack: true };
    }
  }
  const buf = await edgeTtsMp3(text, voice);
  return { buf, provider: 'edge', fellBack: false };
}

/** 上面那层只要 mp3，给 tools.mjs / 试听端点用（保持原 voiceB64 签名习惯） */
export async function ttsBuffer(text, voice = 'Meijia', emotion = '') {
  return (await ttsMp3(text, voice, emotion)).buf;
}

// ── 概率闸门：在发送前按「入站原文 + 配置」决定这条回复走语音还是文字 ──
// 放这里而不是模型提示词里，是因为模型对百分比没概念；代码掷骰子才准。
// 不丢话：退化成语音时把文字并进语音文本，退化成文字时把语音文本补回来。

/** 号主明确点名要听（不受概率/上限/长度限制） */
export function isExplicitVoice(inbound) {
  return /说句话听听|说句[话话]来听|发(条|段|个)?语音|语音说|用语音|讲句话听听|来一句语音|说句话我听|念一句/.test(String(inbound || ''));
}

/** 今天已发了几条语音（按本地日期，跨天自动归零） */
export function voiceToday() {
  const s = readState();
  const d = localDate();
  return s.voiceDaily && s.voiceDaily.date === d ? Number(s.voiceDaily.count || 0) : 0;
}

/** 记一条已发语音（只记数，不记内容——省得把私聊内容写进 state） */
export function bumpVoice() {
  const s = readState();
  const d = localDate();
  const prev = s.voiceDaily && s.voiceDaily.date === d ? Number(s.voiceDaily.count || 0) : 0;
  writeState({ ...s, voiceDaily: { date: d, count: prev + 1 } });
}

/**
 * 对 brain.reply 的 out 做语音/文字裁决，返回新的 out（不改原对象）。
 * @param {object} out brain 的回复（可能带 out.voice / out.text / out.singingTask）
 * @param {string} inbound 本批入站原文（用来识别明确点播）
 * @param {() => number} rand 可注入的随机源（测试用），默认 Math.random
 */
export function voiceGate(out, inbound = '', rand = Math.random) {
  const v = out && out.voice ? out.voice : null;
  const cfg = ttsView();
  const text = String(out?.text || '');
  const voiceText = String(v?.text || '');

  // 正在唱歌：那句「唱啦」要等歌放完再说，别抢在歌前变成语音（沿用 deliver 的约定）
  if (out?.singingTask) return v ? { ...out, voice: null, text: text || voiceText } : out;

  // 明确点播：她本就想发语音，或号主直接点名——都照发，不受概率/上限限制
  const explicit = isExplicitVoice(inbound);
  if (explicit && (voiceText || text)) {
    const spoken = String(voiceText || text).replace(/[*_#`]/g, '').trim();
    if (spoken) {
      bumpVoice();
      // 展开 v 保住 emotion：号主点播时哭腔档位不能丢
      return { ...out, text: spoken, voice: { ...v, text: spoken, voice: v?.voice || 'Meijia' } };
    }
  }

  // 没有语音候选：模型没打算发语音，这次就打字（保持原样）
  if (!v) return out;

  const spoken = voiceText.replace(/[*_#`]/g, '').trim();
  if (!spoken) return { ...out, voice: null };

  // 太长只打字：长段语音聒噪又费额度
  if (cfg.maxChars > 0 && spoken.length > cfg.maxChars) {
    return { ...out, voice: null, text: text || spoken };
  }
  // 每日上限：超了就把语音内容补回文字
  if (cfg.dailyLimit > 0 && voiceToday() >= cfg.dailyLimit) {
    return { ...out, voice: null, text: text || spoken };
  }
  // 掷骰子：voiceChance% 发语音，其余退化成文字
  if (Number(rand()) * 100 >= cfg.voiceChance) {
    return { ...out, voice: null, text: text || spoken };
  }
  bumpVoice();
  return { ...out, text: spoken, voice: { ...v, text: spoken } };
}
