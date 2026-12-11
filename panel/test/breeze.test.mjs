import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA } from './_env.mjs';

const { breezeMp3, hasBreezeKey, DEFAULT_VOICE_ID } = await import('../qq/breeze.mjs');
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

test('breezeMp3：默认音色是正式 voc_ 大肥鱼，超长文本直接拒', async () => {
  writeSecrets({ breezeApiKey: 'brz_test_key' });
  assert.equal(DEFAULT_VOICE_ID, 'voc_8yud7hz7c9q2');
  const calls = mockFetch(200, 'ok');
  await breezeMp3('短句');
  assert.match(calls[0].url, /voc_8yud7hz7c9q2/);
  await assert.rejects(() => breezeMp3('字'.repeat(1001)), /太长/);
});
