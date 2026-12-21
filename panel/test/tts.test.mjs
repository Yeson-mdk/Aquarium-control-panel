import './_env.mjs';
import { DATA } from './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const tts = await import('../qq/tts.mjs');
const { writeConfig, writeState, readState, writeSecrets } = await import('../store.mjs');

const CFG = join(DATA, 'config.json');
const STATE = join(DATA, 'state.json');
const reset = (cfg = {}, state = {}) => {
  writeConfig({ qq: { ttsProvider: 'edge', ttsVoiceChance: 100, ttsDailyLimit: 0, ttsMaxChars: 140, ...cfg } });
  writeState({ ...readState(), voiceDaily: undefined, ttsFallback: undefined, ...state });
};

test('isExplicitVoice：只有明确点名要听才算，普通聊天不算', () => {
  assert.equal(tts.isExplicitVoice('说句话听听'), true);
  assert.equal(tts.isExplicitVoice('发段语音呗'), true);
  assert.equal(tts.isExplicitVoice('你用语音说'), true);
  assert.equal(tts.isExplicitVoice('今天吃了吗'), false);
  assert.equal(tts.isExplicitVoice(''), false);
});

test('voiceGate：概率中签发语音、未中签退化成文字（不丢话）', () => {
  reset({ ttsVoiceChance: 50 }); // 0.1 → 中签；0.9 → 未中签
  const out = { text: '我才没有偷懒呢', voice: { text: '我才没有偷懒呢', voice: 'Meijia' } };
  const yes = tts.voiceGate(out, '', () => 0.1);
  assert.ok(yes.voice, '中签保留语音');
  assert.equal(yes.voice.text, '我才没有偷懒呢');

  const no = tts.voiceGate(out, '', () => 0.9);
  assert.equal(no.voice, null, '未中签去掉语音');
  assert.match(no.text, /偷懒/, '语音内容补回文字，消息不丢');
});

test('voiceGate：明确点播绕过概率，且把内容并进语音', () => {
  reset({ ttsVoiceChance: 0 }); // 概率 0，正常绝不会发
  const out = { text: '', voice: { text: '晚安呀', voice: 'Meijia' } };
  const r = tts.voiceGate(out, '说句话听听', () => 0.99);
  assert.ok(r.voice, '点播时无视概率');
  assert.equal(r.voice.text, '晚安呀');
});

test('voiceGate：超过字数上限 / 每日上限时退化成文字', () => {
  reset({ ttsMaxChars: 10 });
  const long = { text: '', voice: { text: '这是一段长得不得了的语音台词'.repeat(3), voice: 'Meijia' } };
  assert.equal(tts.voiceGate(long, '', () => 0).voice, null, '超长退文字');
  assert.match(tts.voiceGate(long, '', () => 0).text, /长得不得了/, '超长也把话留下');

  reset({ ttsDailyLimit: 1 }, { voiceDaily: { date: new Date().toLocaleDateString('sv-SE'), count: 1 } });
  const short = { text: '', voice: { text: '再来一句', voice: 'Meijia' } };
  assert.equal(tts.voiceGate(short, '', () => 0).voice, null, '到上限退文字');
});

test('voiceGate：正在唱歌时不抢发语音', () => {
  reset();
  const out = { text: '唱啦', voice: { text: '唱啦', voice: 'Meijia' }, singingTask: { song: 'x' } };
  const r = tts.voiceGate(out, '', () => 0);
  assert.equal(r.voice, null, '唱歌时语音被摘掉');
  assert.equal(r.text, '唱啦', '文字保留给 singThenSay');
});

test('voiceGate：每发一条语音 +1 计数（按本地日期）', () => {
  reset({ ttsVoiceChance: 100 });
  const out = { text: '', voice: { text: '一句', voice: 'Meijia' } };
  tts.voiceGate(out, '', () => 0);
  assert.equal(readState().voiceDaily.count, 1);
  tts.voiceGate(out, '', () => 0);
  assert.equal(readState().voiceDaily.count, 2);
});

test('voiceGate：没有语音候选就原样返回（模型没打算发就打字）', () => {
  reset();
  const out = { text: '普通回复', voice: null };
  const r = tts.voiceGate(out, '', () => 0);
  assert.deepEqual(r, out);
});

test('voiceGate：明确点播时保住 emotion 档位（重建 voice 对象别把哭腔丢了）', () => {
  reset({ ttsVoiceChance: 0 });
  const out = { text: '', voice: { text: '我没哭，真的没哭', voice: 'Meijia', emotion: 'hold' } };
  const r = tts.voiceGate(out, '说句话听听', () => 0.99);
  assert.ok(r.voice, '点播无视概率');
  assert.equal(r.voice.emotion, 'hold', '哭腔档位跟着走');
});

test('ttsMp3 / ttsBuffer：emotion 一路透传到 BreezeBlue', async () => {
  reset({ ttsProvider: 'breeze' });
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    const b = Buffer.from('audio-bytes');
    return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
  };
  try {
    const r = await tts.ttsMp3('我没哭，真的没哭', 'Meijia', 'hold');
    assert.equal(r.provider, 'breeze');
    assert.match(JSON.parse(calls[0].opts.body).instructions, /哽咽|鼻音/, 'ttsMp3 把档位带到了 API');

    await tts.ttsBuffer('对不起嘛', 'Meijia', 'plead');
    assert.match(JSON.parse(calls[1].opts.body).instructions, /委屈|颤音/, 'ttsBuffer 也透传');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ttsView：回传配置但不回传 Key', () => {
  reset({ ttsProvider: 'breeze', ttsVoiceId: 'voc_test', ttsVoiceChance: 45 });
  const v = tts.ttsView();
  assert.equal(v.provider, 'breeze');
  assert.equal(v.breezeVoiceId, 'voc_test');
  assert.equal(v.voiceChance, 45);
  assert.ok(!JSON.stringify(v).includes('breezeApiKey'), '视图里没有 Key 字段');
});

test('buildSsml：文本末尾有停顿缓冲，防止 SILK 转码吞尾字', async () => {
  const { buildSsml } = await import('../qq/etts.mjs');
  const ssml = buildSsml('你怎么才回呀', 'Meijia');
  assert.match(ssml, /你怎么才回呀<break time="400ms"\/>/, '最后一个字后面紧跟 break 缓冲');
  assert.match(ssml, /<\/voice><\/speak>$/, '结构完整');
  const escaped = buildSsml('<你说的> & 我', 'Flo');
  assert.ok(escaped.includes('&lt;你说的&gt; &amp; 我'), '特殊字符照常转义');
  assert.ok(escaped.includes('break'), '转义后仍有缓冲');
});
