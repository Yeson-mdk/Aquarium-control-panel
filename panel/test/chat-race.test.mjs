// 慢响应竞速：主模型 10 秒没回就并发打备用，备用先回再给主 1.5 秒优先窗口。
// 用可控延迟的假 HTTP 服务，覆盖「主先回 / 备用先回 / 窗口内主回 / 双错 / 只记一次账」。
import './_env.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeConfig, writeSecrets } from '../store.mjs';
import * as llm from '../llm.mjs';
const readUsage = llm.readUsage;

let server, base, chatServer, chatBase;
const events = []; // {model, at, path} 记录调用顺序和时间

after(() => { server?.close(); chatServer?.close(); });

// 按模型名注入延迟：slow-* 慢、fast-* 快、err-* 报错、empty-* 空回包
function handler(getPort) {
  return (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const b = JSON.parse(body || '{}');
      const t0 = Date.now();
      events.push({ model: b.model, at: t0, port: getPort(), effort: b.reasoning_effort });
      const name = String(b.model || '');
      const m = name.match(/^slow-(\d+)$/);
      if (m) await new Promise((r) => setTimeout(r, Number(m[1])));
      if (name.startsWith('err-')) { res.writeHead(401); return res.end(JSON.stringify({ error: { message: 'Invalid API key' } })); }
      if (name.startsWith('empty-')) return res.end(JSON.stringify({ choices: [{ message: { content: '' } }], usage: {} }));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: `回复自 ${name}` } }], usage: { total_tokens: 10 } }));
    });
  };
}

function setup() {
  if (server) return;
  server = createServer(handler(() => server.address().port));
  chatServer = createServer(handler(() => chatServer.address().port));
}

// 主网关放慢模型，备用网关放快模型；raceMs/graceMs 控制竞速窗口
function cfg({ primary, fallback = 'fallback-model', raceMs = 120, graceMs = 60 } = {}) {
  writeConfig({
    llm: { baseUrl: base, model: primary },
    qq: { modelFallback: fallback, chatRaceMs: raceMs, chatRaceGraceMs: graceMs },
  });
  writeSecrets({ llmApiKey: 'test', qqModelApiKey: 'chat-key' });
  events.length = 0;
}
const ask = (extra = {}) => llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { tag: 'qq', essential: true, ...extra });

test('0. 假接口起来', async () => {
  setup();
  await Promise.all([
    new Promise((r) => server.listen(0, '127.0.0.1', r)),
    new Promise((r) => chatServer.listen(0, '127.0.0.1', r)),
  ]);
  base = `http://127.0.0.1:${server.address().port}/v1`;
  chatBase = `http://127.0.0.1:${chatServer.address().port}/v1`;
});

test('1. 主模型在阈值内回 → 不竞速，备用一次都不打', async () => {
  cfg({ primary: 'fast-main', raceMs: 300 });
  const before = readUsage().calls;
  const r = await ask();
  assert.equal(r.content, '回复自 fast-main');
  assert.equal(r.servedBy, 'fast-main');
  assert.equal(r.fallbackReason, undefined);
  assert.deepEqual(events.map((e) => e.model), ['fast-main']);
  assert.equal(readUsage().calls, before + 1, '只记一次账');
});

test('2. 主模型超时 → 并发打备用，备用先用，fallbackReason 写明超时', async () => {
  cfg({ primary: 'slow-500', raceMs: 100, graceMs: 40 });
  const before = readUsage().calls;
  const r = await ask();
  assert.equal(r.content, '回复自 fallback-model');
  assert.equal(r.servedBy, 'fallback-model');
  assert.match(r.fallbackReason, /超过 0\.1 秒未响应/);
  assert.deepEqual(events.map((e) => e.model), ['slow-500', 'fallback-model'], '主备各打一次');
  assert.equal(readUsage().calls, before + 1, '竞速两路只记赢家一次');
});

test('3. 备用先回但主在 1.5 秒优先窗口内回来 → 仍用主模型（防被架空）', async () => {
  cfg({ primary: 'slow-180', raceMs: 80, graceMs: 200 });
  const r = await ask();
  assert.equal(r.content, '回复自 slow-180');
  assert.equal(r.servedBy, 'slow-180');
  assert.equal(r.fallbackReason, undefined, '主赢了就不该有降档原因');
  assert.deepEqual(events.map((e) => e.model), ['slow-180', 'fallback-model']);
});

test('4. 优先窗口过主还没回 → 用备用', async () => {
  cfg({ primary: 'slow-600', raceMs: 80, graceMs: 60 });
  const r = await ask();
  assert.equal(r.servedBy, 'fallback-model');
  assert.match(r.fallbackReason, /未响应/);
});

test('5. chatRaceMs=0 → 关掉竞速，走老串行链（主慢慢回，不打备用）', async () => {
  cfg({ primary: 'slow-120', raceMs: 0 });
  const r = await ask();
  assert.equal(r.content, '回复自 slow-120');
  assert.equal(r.servedBy, 'slow-120');
  assert.deepEqual(events.map((e) => e.model), ['slow-120'], '竞速关掉就不并发');
});

test('6. 主模型在窗口内就报错（配置错）→ 立刻降档，不等竞速', async () => {
  cfg({ primary: 'err-main', raceMs: 300 });
  const r = await ask();
  assert.equal(r.servedBy, 'fallback-model');
  assert.match(r.fallbackReason, /API Key/);
  assert.deepEqual(events.map((e) => e.model), ['err-main', 'fallback-model']);
});

test('7. 主模型空回包 → 立刻降档，不当成竞速超时', async () => {
  cfg({ primary: 'empty-main', raceMs: 300 });
  const r = await ask();
  assert.equal(r.servedBy, 'fallback-model');
  assert.match(r.fallbackReason, /空回包/);
});

test('8. 没配备用模型 → 走串行链，主慢也照等（不并发、不抛错）', async () => {
  cfg({ primary: 'slow-120', fallback: '', raceMs: 80 });
  const r = await ask();
  assert.equal(r.content, '回复自 slow-120');
  assert.equal(r.servedBy, 'slow-120');
  assert.deepEqual(events.map((e) => e.model), ['slow-120']);
});

test('9. noRace（探针）→ 即使配了竞速也走串行链，测真实主模型', async () => {
  cfg({ primary: 'slow-120', raceMs: 60 });
  const r = await ask({ noRace: true });
  assert.equal(r.content, '回复自 slow-120');
  assert.deepEqual(events.map((e) => e.model), ['slow-120'], '探针不打备用');
});

test('10. 备用网关/Key 回显准确：竞速赢家也带 servedUrl', async () => {
  cfg({ primary: 'slow-500', raceMs: 80, graceMs: 40 });
  const r = await ask();
  assert.equal(r.servedUrl, String(base), '备用走主网关，不是聊天网关');
});
