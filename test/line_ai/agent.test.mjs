// 單元測試：services/ai/claudeAgent.js（Claude 工具迴圈，用假的 client，不連 Claude API）。
// node test/line_ai/agent.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runAgent, AgentError } = require('../../services/ai/claudeAgent.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }

const text = (s) => ({ type: 'text', text: s });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const thinking = () => ({ type: 'thinking', thinking: '', signature: 'sig' });
const msg = (stop_reason, content, usage = { input_tokens: 10, output_tokens: 5 }) => ({ stop_reason, content, usage, model: 'claude-opus-5-5' });

/** 假的 Claude client：照順序回傳預先準備的回應，並記下每次收到的參數 */
function fakeClient(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    beta: { messages: { create: async (params) => {
      calls.push(JSON.parse(JSON.stringify(params)));
      const next = queue.shift();
      if (!next) throw new Error('沒有準備更多回應');
      if (next instanceof Error) throw next;
      return next;
    } } },
  };
}
const base = (client, extra = {}) => ({
  client, model: 'claude-opus-5-5', system: '系統提示', tools: [{ name: 'check_availability', description: 'd', input_schema: { type: 'object', properties: {} } }],
  messages: [{ role: 'user', content: '明天有位置嗎' }], callTool: async () => ({ ok: true }), now: () => 0, ...extra,
});

console.log('Claude 工具迴圈');

await t('直接回答（不用工具）→ 回文字', async () => {
  const client = fakeClient([msg('end_turn', [thinking(), text('您好，'), text('有位置。')])]);
  const out = await runAgent(base(client));
  assert.equal(out.text, '您好，有位置。');
  assert.equal(out.iterations, 1);
  assert.deepEqual(out.toolCalls, []);
});

await t('請求參數：模型、系統提示快取、工具、effort、拒答備援', async () => {
  const client = fakeClient([msg('end_turn', [text('ok')])]);
  await runAgent(base(client, { effort: 'low', maxTokens: 2000 }));
  const p = client.calls[0];
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.max_tokens, 2000);
  assert.deepEqual(p.output_config, { effort: 'low' });
  assert.deepEqual(p.system, [{ type: 'text', text: '系統提示', cache_control: { type: 'ephemeral' } }]);
  assert.equal(p.tools.length, 1);
  assert.deepEqual(p.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(p.fallbacks, 'default');
  assert.equal(p.tool_choice, undefined, '這個模型不支援強制使用工具');
  assert.equal(p.thinking, undefined, '思考由模型自己決定，不送參數');
});

await t('用一次工具再回答：工具結果放在同一則 user 訊息，助理內容原樣送回', async () => {
  const first = [thinking(), text('我查一下'), toolUse('t1', 'check_availability', { date: '2026-12-05' })];
  const client = fakeClient([msg('tool_use', first), msg('end_turn', [text('12/5 有 3 個時段。')])]);
  const seen = [];
  const out = await runAgent(base(client, { callTool: async (name, input) => { seen.push([name, input]); return { slots: 3 }; } }));
  assert.deepEqual(seen, [['check_availability', { date: '2026-12-05' }]]);
  assert.equal(out.text, '12/5 有 3 個時段。');
  assert.deepEqual(out.toolCalls, ['check_availability']);
  const second = client.calls[1].messages;
  assert.equal(second.length, 3);
  assert.deepEqual(second[1], { role: 'assistant', content: first });
  assert.deepEqual(second[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ slots: 3 }) }] });
});

await t('同時用兩個工具：兩個結果在同一則訊息、順序相同', async () => {
  const client = fakeClient([
    msg('tool_use', [toolUse('a', 'check_availability', {}), toolUse('b', 'quote_price', {})]),
    msg('end_turn', [text('好')]),
  ]);
  const out = await runAgent(base(client, { callTool: async (name) => ({ name }) }));
  const results = client.calls[1].messages[2].content;
  assert.deepEqual(results.map(r => r.tool_use_id), ['a', 'b']);
  assert.deepEqual(out.toolCalls, ['check_availability', 'quote_price']);
});

await t('工具出錯：回 is_error 讓模型知道，不中斷整個回答', async () => {
  const client = fakeClient([msg('tool_use', [toolUse('a', 'check_availability', {})]), msg('end_turn', [text('抱歉，查不到。')])]);
  const out = await runAgent(base(client, { callTool: async () => { throw new Error('date 必須是 YYYY-MM-DD'); } }));
  const r = client.calls[1].messages[2].content[0];
  assert.equal(r.is_error, true);
  assert.match(r.content, /date 必須是/);
  assert.equal(out.text, '抱歉，查不到。');
});

await t('不改呼叫端傳進來的 messages', async () => {
  const client = fakeClient([msg('tool_use', [toolUse('a', 'x', {})]), msg('end_turn', [text('好')])]);
  const messages = [{ role: 'user', content: '問題' }];
  await runAgent(base(client, { messages }));
  assert.deepEqual(messages, [{ role: 'user', content: '問題' }]);
});

await t('工具用太多輪 → AgentError(too_many_steps)', async () => {
  const loop = () => msg('tool_use', [toolUse('a', 'x', {})]);
  const client = fakeClient([loop(), loop(), loop(), loop()]);
  await assert.rejects(runAgent(base(client, { maxIterations: 3 })), e => e instanceof AgentError && e.code === 'too_many_steps');
  assert.equal(client.calls.length, 3);
});

await t('超過時間上限 → AgentError(timeout)，不再呼叫 Claude', async () => {
  let clock = 0;
  const client = fakeClient([msg('tool_use', [toolUse('a', 'x', {})]), msg('end_turn', [text('太晚了')])]);
  const p = runAgent(base(client, { now: () => clock, deadlineMs: 1000, callTool: async () => { clock = 5000; return {}; } }));
  await assert.rejects(p, e => e instanceof AgentError && e.code === 'timeout');
  assert.equal(client.calls.length, 1);
});

await t('模型拒答（refusal）→ AgentError(refusal)，不讀內容', async () => {
  const client = fakeClient([msg('refusal', [text('不該用的文字')])]);
  await assert.rejects(runAgent(base(client)), e => e instanceof AgentError && e.code === 'refusal');
});

await t('回答被長度上限截斷（max_tokens）→ AgentError(truncated)', async () => {
  const client = fakeClient([msg('max_tokens', [text('說到一半')])]);
  await assert.rejects(runAgent(base(client)), e => e instanceof AgentError && e.code === 'truncated');
});

await t('回答沒有文字 → AgentError(empty)', async () => {
  const client = fakeClient([msg('end_turn', [thinking()])]);
  await assert.rejects(runAgent(base(client)), e => e instanceof AgentError && e.code === 'empty');
});

await t('Claude API 出錯 → 原樣往外丟，由呼叫端決定退回舊回覆', async () => {
  const client = fakeClient([new Error('503 overloaded')]);
  await assert.rejects(runAgent(base(client)), /503 overloaded/);
});

await t('累計用量：多輪的 token 加總', async () => {
  const client = fakeClient([
    msg('tool_use', [toolUse('a', 'x', {})], { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 }),
    msg('end_turn', [text('好')], { input_tokens: 30, output_tokens: 10, cache_creation_input_tokens: 7 }),
  ]);
  const out = await runAgent(base(client));
  assert.deepEqual(out.usage, { input_tokens: 130, output_tokens: 30, cache_read_input_tokens: 50, cache_creation_input_tokens: 7 });
});

console.log(`\n全部通過：${passed} 項`);
