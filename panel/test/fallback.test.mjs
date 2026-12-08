import './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA, writeConfig, writeSecrets, readSecrets, secretUpdate } from '../store.mjs';
import * as llm from '../llm.mjs';

// 假接口：bad-* 报配置错，busy-* 报 429，empty-* 回空包（思考吃满预算），
// skip-* 回 SKIP，tool-* 回带 tool_calls 的空文字，否则正常回话
let server, base, chatServer, chatBase;
const calls = [];
const details = [];
after(() => { server?.close(); chatServer?.close(); });

function handler(getPort) {
  return (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      calls.push(b.model);
      details.push({ model: b.model, auth: req.headers.authorization, port: getPort(), effort: b.reasoning_effort });
      res.setHeader('Content-Type', 'application/json');
      if (String(b.model).startsWith('bad-')) { res.writeHead(401); return res.end(JSON.stringify({ error: { message: 'Invalid API key' } })); }
      if (String(b.model).startsWith('busy-')) { res.writeHead(429); return res.end(JSON.stringify({ error: { message: 'Too many requests' } })); }
      if (String(b.model).startsWith('empty-')) { return res.end(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { total_tokens: 10 } })); }
      if (String(b.model).startsWith('skip-')) { return res.end(JSON.stringify({ choices: [{ message: { content: 'SKIP' } }], usage: { total_tokens: 10 } })); }
      if (String(b.model).startsWith('tool-')) { return res.end(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'noop', arguments: '{}' } }] } }], usage: { total_tokens: 10 } })); }
      res.end(JSON.stringify({ choices: [{ message: { content: `回复自 ${b.model}` } }], usage: { total_tokens: 10 } }));
    });
  };
}
function setup() {
  if (server) return;
  server = createServer(handler(() => server.address().port));
}
function setupChat() {
  if (chatServer) return;
  chatServer = createServer(handler(() => chatServer.address().port));
}

function cfg(fallback) {
  writeConfig({ llm: { baseUrl: base, model: 'bad-primary' }, qq: { modelFallback: fallback } });
  writeSecrets({ llmApiKey: 'test' });
}

test('0. 前置：假接口起来', async () => {
  setup();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
  cfg('');
});

test('1. isConfigError：认得出 Key/地址/模型名/余额，不认限流和网络', () => {
  for (const m of ['API Key 不对或已失效', '接口地址不对（404）', '没有这个模型：xxx', '余额不足', 'insufficient quota']) {
    assert.ok(llm.isConfigError(new Error(m)), m);
  }
  for (const m of ['模型接口报错：HTTP 429', '连不上模型接口（ECONNRESET）', '模型接口报错：HTTP 500', '今天的模型预算用完了']) {
    assert.ok(!llm.isConfigError(new Error(m)), m);
  }
});

test('1b. isGatewayError：认得出网关/网络类失败（靠 chatRaw 打的标记）', () => {
  const net = new Error('连不上模型接口（ECONNRESET）'); net.gateway = true;
  const busy = new Error('模型接口报错：HTTP 429'); busy.gateway = true;
  assert.ok(llm.isGatewayError(net));
  assert.ok(llm.isGatewayError(busy));
  assert.ok(!llm.isGatewayError(new Error('API Key 不对或已失效')), '配置类错不靠这个判定');
  assert.ok(!llm.isGatewayError(new Error('模型接口报错：HTTP 429')), '没标记就不认，避免误伤老错误对象');
});

test('2. 主模型配置错 → 自动降档到备用，拿到回复', async () => {
  cfg('good-fallback');
  calls.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'bad-primary', essential: true });
  assert.equal(r.content, '回复自 good-fallback');
  assert.deepEqual(calls, ['bad-primary', 'good-fallback'], '先打主模型，401 后换备用');
});

test('3. 没配备用 → 配置错原样抛，不吞', async () => {
  cfg('');
  calls.length = 0;
  await assert.rejects(
    llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'bad-primary', essential: true }),
    /API Key/,
  );
  assert.deepEqual(calls, ['bad-primary'], '没备用就不打第二枪');
});

test('4. 网关类失败（429/5xx/连不上）→ 降档到备用网关（主备不同网关，换过去能救回来）', async () => {
  cfg('good-fallback');
  calls.length = 0;
  // busy-primary 会 429 两次（chatRaw 内部重试一次），之后降档到备用。
  // noRace：这条测的是串行链的重试语义；竞速链另有 chat-race.test.mjs 覆盖。
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'busy-primary', essential: true, noRace: true });
  assert.equal(r.content, '回复自 good-fallback');
  assert.equal(r.servedBy, 'good-fallback');
  assert.deepEqual(calls.slice(0, 2), ['busy-primary', 'busy-primary'], '主模型内部重试一次');
  assert.equal(calls.at(-1), 'good-fallback', '429 后换备用网关');
  assert.match(r.fallbackReason, /429|Too many/i);
});

test('4b. 主模型空回包（思考吃满预算）→ 降档到备用，不再空手而归', async () => {
  cfg('good-fallback');
  calls.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'empty-primary', essential: true, noRace: true });
  assert.equal(r.content, '回复自 good-fallback', '主模型空回包也换备用拿到话');
  assert.equal(r.servedBy, 'good-fallback');
  assert.match(r.fallbackReason, /空回包/);
  assert.deepEqual(calls.slice(0, 2), ['empty-primary', 'empty-primary'], 'chatRaw 对空包内部重试一次');
  assert.equal(calls.at(-1), 'good-fallback');
});

test('4c. 空回包但没备用 → 原样返回空，不抛错（调用方自己兜底）', async () => {
  cfg('');
  calls.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'empty-primary', essential: true });
  assert.equal(r.content, '', '没备用就照实返回空');
  assert.equal(r.servedBy, 'empty-primary');
  assert.equal(r.fallbackReason, undefined);
  assert.deepEqual(calls, ['empty-primary', 'empty-primary']);
});

test('4d. SKIP 不算空回包 → 不降档（她主动选沉默，是正常的）', async () => {
  cfg('good-fallback');
  calls.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'skip-primary', essential: true });
  assert.equal(r.content, 'SKIP');
  assert.equal(r.servedBy, 'skip-primary');
  assert.equal(r.fallbackReason, undefined);
  assert.deepEqual(calls, ['skip-primary'], 'SKIP 不触发降档');
});

test('4e. 带 tool_calls 的空文字不算空回包 → 不降档（工具轮次是合法回包）', async () => {
  cfg('good-fallback');
  calls.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'tool-primary', essential: true });
  assert.equal(r.content, '');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.servedBy, 'tool-primary');
  assert.equal(r.fallbackReason, undefined);
  assert.deepEqual(calls, ['tool-primary'], '工具轮次不触发降档');
});

test('5. 备用和主模型同名 → 不降档（避免死循环重打同一个）', async () => {
  cfg('bad-primary');
  calls.length = 0;
  await assert.rejects(
    llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'bad-primary', essential: true }),
    /API Key/,
  );
  assert.deepEqual(calls, ['bad-primary'], '只打一次');
});

test('6. 降档写了 logAction 告警日志（actions.jsonl 可查）', async () => {
  cfg('good-fallback-2');
  const before = existsSync(join(DATA, 'actions.jsonl')) ? readFileSync(join(DATA, 'actions.jsonl'), 'utf-8') : '';
  await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { model: 'bad-primary', essential: true });
  const afterLog = readFileSync(join(DATA, 'actions.jsonl'), 'utf-8');
  assert.ok(afterLog.length > before.length, '写了一条动作日志');
  assert.match(afterLog.slice(before.length), /降档到备用模型/);
});

test('7. 聊天模型独立配置：默认 DeepSeek，Key 可覆盖或回退主模型', () => {
  writeConfig({ llm: { baseUrl: 'http://main.invalid/v1', model: 'main-model' }, qq: { modelBaseUrl: '', model: '' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: '' });
  let o = llm.chatModelOpts();
  assert.equal(o.model, 'deepseek-chat');
  assert.equal(o.baseUrl, 'http://main.invalid/v1', '网关留空 = 沿用主模型网关');
  assert.equal(o.apiKey, 'main-key', '没填聊天 Key 时复用主模型 Key');

  writeConfig({ qq: { modelBaseUrl: 'http://chat.invalid/v1', model: 'gemini-chat' } });
  writeSecrets({ qqModelApiKey: 'chat-key' });
  o = llm.chatModelOpts();
  assert.equal(o.model, 'gemini-chat');
  assert.equal(o.baseUrl, 'http://chat.invalid/v1');
  assert.equal(o.apiKey, 'chat-key');
  assert.equal(llm.chatModelOpts('override').model, 'override', '显式传入优先级最高');

  writeConfig({ llm: { baseUrl: '' }, qq: { modelBaseUrl: '' } });
  assert.equal(llm.chatModelOpts().baseUrl, 'https://api.deepseek.com', '两边都没填才落回 DeepSeek 官方');
});

test('8. 聊天请求打独立网关、带独立 Key', async () => {
  setupChat();
  await new Promise((r) => chatServer.listen(0, '127.0.0.1', r));
  chatBase = `http://127.0.0.1:${chatServer.address().port}/v1`;
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  details.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(r.content, '回复自 chat-gemini');
  const d = details.at(-1);
  assert.equal(d.model, 'chat-gemini');
  assert.equal(d.auth, 'Bearer chat-key');
  assert.equal(d.port, chatServer.address().port, '请求打到聊天专用网关，不是主模型网关');
});

test('9. 聊天模型配置错 → 备用切回主网关和主 Key', async () => {
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'bad-chat', modelFallback: 'good-fallback' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  details.length = 0;
  const r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(r.content, '回复自 good-fallback');
  assert.deepEqual(details.map((d) => d.port), [chatServer.address().port, server.address().port]);
  assert.deepEqual(details.map((d) => d.auth), ['Bearer chat-key', 'Bearer main-key']);
});

test('10. servedBy 回显实际服务她的模型和网关（降档时也认得出来）', async () => {
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  let r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(r.servedBy, 'chat-gemini', '没降档就是聊天模型本身');
  assert.equal(r.servedUrl, chatBase);

  writeConfig({ qq: { modelBaseUrl: chatBase, model: 'bad-chat', modelFallback: 'good-fallback' } });
  r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(r.servedBy, 'good-fallback', '降档后回显备用模型');
  assert.equal(r.servedUrl, base, '降档后网关也回到主模型那套');
  assert.match(r.fallbackReason, /API Key/, '降档带回真实原因，面板能显示为何降级');

  writeConfig({ qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '' } });
  r = await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(r.fallbackReason, undefined, '没降档就没有原因字段');
});

test('11. chatModelPing 按回话链路探针：打聊天网关+聊天 Key，回显实际模型', async () => {
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  details.length = 0;
  const p = await llm.chatModelPing();
  assert.equal(p.model, 'chat-gemini');
  assert.equal(p.baseUrl, chatBase);
  assert.equal(p.servedBy, 'chat-gemini');
  assert.equal(p.reply, '回复自 chat-gemini');
  assert.equal(p.fallback, '');
  assert.equal(p.fallbackReason, '', '探针把降级原因带给面板，正常时为空');
  const d = details.at(-1);
  assert.equal(d.auth, 'Bearer chat-key', '探针走聊天 Key，不是主模型 Key');
  assert.equal(d.port, chatServer.address().port, '探针打聊天网关，不是主网关');
});

test('12. chatModelPing 降档时也把原因带回，面板能显示为何降级', async () => {
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'bad-chat', modelFallback: 'good-fallback' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  const p = await llm.chatModelPing();
  assert.equal(p.servedBy, 'good-fallback');
  assert.match(p.fallbackReason, /API Key/);
});

test('13. secretUpdate：空框/空格/未填 = 别动已存 Key，真填了才更新', () => {
  for (const v of ['', '   ', undefined, null, 0, {}]) {
    assert.equal(secretUpdate(v), null, `${JSON.stringify(v)} 视为没填`);
  }
  assert.equal(secretUpdate('  sk-vulcan  '), 'sk-vulcan', '真填了去掉首尾空格后返回');

  // 模拟面板连续两次保存：第一次填了 Key，第二次 password 框被重渲染清空（前端不发该字段）。
  // 后端用 secretUpdate 判断，第二次必须是「别动」，不能把第一次存的抹掉。
  writeSecrets({ qqModelApiKey: 'sk-first' });
  const second = secretUpdate(''); // 空框
  if (second) writeSecrets({ qqModelApiKey: second });
  assert.equal(readSecrets().qqModelApiKey, 'sk-first', '空框保存后已存 Key 还在，不会被抹成空串');

  const third = secretUpdate('sk-new');
  if (third) writeSecrets({ qqModelApiKey: third });
  assert.equal(readSecrets().qqModelApiKey, 'sk-new', '真填新 Key 才覆盖');
});

test('14. 思考档位：默认不传 reasoning_effort，配了才带，降档时清掉', async () => {
  writeConfig({ llm: { baseUrl: base, model: 'main-model' }, qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '', reasoningEffort: '' } });
  writeSecrets({ llmApiKey: 'main-key', qqModelApiKey: 'chat-key' });
  assert.equal(llm.chatModelOpts().reasoningEffort, '', '默认不带思考档位');
  details.length = 0;
  await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(details.at(-1).effort, undefined, '没配就不往 body 塞 reasoning_effort，DeepSeek 等网关不会 400');

  writeConfig({ qq: { modelBaseUrl: chatBase, model: 'chat-gemini', modelFallback: '', reasoningEffort: 'low' } });
  assert.equal(llm.chatModelOpts().reasoningEffort, 'low', '配了就读出来');
  details.length = 0;
  await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(details.at(-1).effort, 'low', '聊天链路带上 reasoning_effort: low');

  // 降档回主网关时，思考档位必须清掉，否则不认这个字段的备用网关会 400
  writeConfig({ qq: { modelBaseUrl: chatBase, model: 'bad-chat', modelFallback: 'good-fallback', reasoningEffort: 'low' } });
  details.length = 0;
  await llm.chatRawWithFallback([{ role: 'user', content: 'hi' }], { ...llm.chatModelOpts(), essential: true });
  assert.equal(details.at(-1).effort, undefined, '降档到备用模型时不带 reasoning_effort');
});
