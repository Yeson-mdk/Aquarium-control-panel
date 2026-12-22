/**
 * 思考链回传（2026-12-22）：grok-4.7 这类思考模式网关要求工具循环把上一轮 reasoning_content
 * 原样带回 assistant 消息，否则 400「must be passed back」。echoReasoning 只在同一次回话的
 * 工具循环里生效（聊天历史存的只有正文，不存思考链）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import './_env.mjs';
import { writeConfig } from '../store.mjs';
import { echoReasoning } from '../qq/brain.mjs';

test('R1 模型回了思考链 → 原样带回', () => {
  const r = { raw: { reasoning_content: '先想一下他问的是什么…' } };
  assert.deepEqual(echoReasoning(r), { reasoning_content: '先想一下他问的是什么…' });
});

test('R2 没回思考链（非思考模型）→ 什么都不加', () => {
  assert.deepEqual(echoReasoning({ raw: {} }), {});
  assert.deepEqual(echoReasoning({ raw: { reasoning_content: '' } }), {});
  assert.deepEqual(echoReasoning({ raw: { reasoning_content: null } }), {});
  assert.deepEqual(echoReasoning({}), {});
});

test('R3 passReasoning:false 关掉回传（DeepSeek 官方 reasoner：带了反而 400）', () => {
  writeConfig({ qq: { passReasoning: false } });
  const r = { raw: { reasoning_content: '想了想' } };
  assert.deepEqual(echoReasoning(r), {}, '开关关着就不带');
  writeConfig({ qq: { passReasoning: true } });
  assert.deepEqual(echoReasoning(r), { reasoning_content: '想了想' }, '开着就带');
});
