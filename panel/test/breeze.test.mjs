import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA } from './_env.mjs';

const { breezeMp3, hasBreezeKey, DEFAULT_VOICE_ID } = await import('../qq/breeze.mjs');
const { EMOTIONS, EMOTION_KEYS, emotionOf, emotionLabel } = await import('../qq/voice-emotion.mjs');
const { writeSecrets } = await import('../store.mjs');

// 用 mock fetch 拦下真实网络：记录请求，返回可控的响应
function mockFetch(status, body) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (status >= 400) return { ok: false, status, text: async () => String(body) };
    const b = Buffer.from(String(body || 'mp3-bytes'), 'utf-8');
    return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
  };
  return calls;
}
const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });

test('breezeMp3：请求走官方端点 + xi-api-key + text，返回 mp3 Buffer', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  assert.equal(hasBreezeKey(), true);
  const calls = mockFetch(200, 'audio-data');
  const buf = await breezeMp3('呜哇，被你发现啦！', 'voc_custom');
  assert.equal(buf.toString(), 'audio-data');
  assert.match(calls[0].url, /^https:\/\/api\.breeze\.blue\/v1\/text-to-speech\/voc_custom\?output_format=mp3$/);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['xi-api-key'], 'brz_test_key');
  assert.equal(JSON.parse(calls[0].opts.body).text, '呜哇，被你发现啦！', '已有感叹号，不重复补标点');
});

test('breezeMp3：末尾无标点时补句号做收尾缓冲（防 SILK 吞尾字）', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  const calls = mockFetch(200, 'audio-data');
  await breezeMp3('你怎么才回呀');
  assert.equal(JSON.parse(calls[0].opts.body).text, '你怎么才回呀。');
  await breezeMp3('真的吗……', 'voc_custom');
  assert.equal(JSON.parse(calls[1].opts.body).text, '真的吗……', '已有省略号不重复补');
});

test('breezeMp3：没配 Key 直接抛错，不发请求', async () => {
  writeSecrets({ breezeApiKey: '' });
  assert.equal(hasBreezeKey(), false);
  const calls = mockFetch(200, 'x');
  await assert.rejects(() => breezeMp3('你好'), /没配 API Key/);
  assert.equal(calls.length, 0);
});

test('breezeMp3：401 / 429 给出人话提示，且不回显 Key', async () => {
  writeSecrets({ breezeApiKey: 'brz_secret_should_not_leak' });
  mockFetch(401, 'unauthorized detail');
  await assert.rejects(() => breezeMp3('你好'), /401 Key 不对/);
  mockFetch(429, 'rate limited');
  try { await breezeMp3('你好'); assert.fail('应抛错'); }
  catch (e) { assert.match(e.message, /429 额度用完/); assert.ok(!e.message.includes('brz_secret_should_not_leak'), '错误信息不含 Key'); }
});

test('哭腔词库：四档都是中文指令 + 1~3 强度，非法档位返回 null', () => {
  assert.deepEqual(EMOTION_KEYS, ['cry', 'hold', 'plead', 'comfort']);
  for (const k of EMOTION_KEYS) {
    const e = EMOTIONS[k];
    assert.ok(e?.instructions && /[\u4e00-\u9fa5]/.test(e.instructions), `${k} 指令是中文（官方要求与台词同语言）`);
    assert.ok(e.guidanceScale >= 1 && e.guidanceScale <= 3, `${k} 强度在官方情绪建议区间`);
    assert.equal(emotionLabel(k), e.label);
  }
  assert.equal(emotionOf('nope'), null);
  assert.equal(emotionLabel('nope'), '');
});

test('breezeMp3：哭腔走 instructions + guidance_scale，台词一个字不动', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  const calls = mockFetch(200, 'audio-data');
  const line = '你今天怎么一直不回我消息啊？我还以为你不要我了呢。';
  await breezeMp3(line, 'voc_custom', '', 'cry');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.text, line, '台词原样发出，情绪描述没混进 text 被念出来');
  assert.match(body.instructions, /哽咽|小哭腔/);
  assert.equal(body.voice_settings.guidance_scale, 2);
});

test('breezeMp3：四档都能出指令，绷不住那档强度更高', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  const calls = mockFetch(200, 'audio-data');
  for (const k of EMOTION_KEYS) await breezeMp3('我真的没事', 'voc_custom', '', k);
  const bodies = calls.map((c) => JSON.parse(c.opts.body));
  assert.equal(bodies.length, 4);
  for (const b of bodies) assert.ok(b.instructions && b.voice_settings.guidance_scale, '每档都带了完整情绪字段');
  assert.equal(bodies[3].voice_settings.guidance_scale, 3, 'comfort 强度高于其他档');
});

test('breezeMp3：不传 / 非法 emotion 时不带情绪字段（老行为不变）', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  const calls = mockFetch(200, 'audio-data');
  await breezeMp3('你好');
  await breezeMp3('你好', '', '', 'not_a_real_emotion');
  for (const c of calls) {
    const body = JSON.parse(c.opts.body);
    assert.ok(!('instructions' in body), '没有 instructions');
    assert.ok(!('voice_settings' in body), '没有 voice_settings');
  }
});

test('breezeMp3：默认音色是正式 voc_ 大肥鱼，超长文本直接拒', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  assert.equal(DEFAULT_VOICE_ID, 'voc_8yud7hz7c9q2');
  const calls = mockFetch(200, 'ok');
  await breezeMp3('短句');
  assert.match(calls[0].url, /voc_8yud7hz7c9q2/);
  await assert.rejects(() => breezeMp3('字'.repeat(1001)), /太长/);
});
