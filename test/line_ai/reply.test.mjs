// 單元測試：services/LineAiReply.js（LINE 文字訊息 → 要不要由 AI 回覆 → 回覆內容）。
// 用假的 Claude client 和假的資料來源，不連 Claude API、不連 DB。
// node test/line_ai/reply.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('../../services/LineAiReply.js');
const { createStore } = require('../../services/ai/conversationStore.js');
const { normalizeConfig } = require('../../services/ai/lineReplyConfig.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }

const text = (s) => ({ type: 'text', text: s });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const msg = (stop_reason, content) => ({ stop_reason, content, usage: { input_tokens: 1, output_tokens: 1 }, model: 'claude-opus-5-5' });
function fakeClient(responses) {
  const calls = []; const queue = [...responses];
  return { calls, beta: { messages: { create: async (p) => { calls.push(JSON.parse(JSON.stringify(p))); const n = queue.shift(); if (n instanceof Error) throw n; if (!n) throw new Error('沒有更多回應'); return n; } } } };
}
const ON_ALL = { enabled: true, audience: 'all' };
// 2026-12-01（二）02:05 UTC = 台灣時間 10:05
const NOW = new Date('2026-12-01T02:05:00.000Z');

function makeDeps(over = {}) {
  const logs = [];
  const toolCalls = [];
  const deps = {
    getConfig: async () => normalizeConfig(over.config ?? ON_ALL),
    findUser: async () => (over.user === undefined ? { id: 'u1', phone: '0912345678', display_name: '王小明' } : over.user),
    getClient: () => over.client ?? fakeClient([msg('end_turn', [text('您好，有位置。')])]),
    model: 'claude-opus-5-5',
    store: over.store ?? createStore({ now: () => NOW.getTime() }),
    listTools: () => [{ name: 'check_availability', description: 'd', inputSchema: { type: 'object', properties: {} } }],
    callTool: async (name, input, toolDeps) => { toolCalls.push({ name, input, toolDeps }); return over.toolResult ?? { ok: true }; },
    toolDeps: (ctx) => ({ source: 'line', customerLabel: ctx.customerLabel }),
    now: () => NOW,
    log: (...a) => logs.push(a.join(' ')),
    ...over.deps,
  };
  return { deps, logs, toolCalls };
}
const ask = (deps, textIn = '明天早上有位置嗎', userId = 'Uline1') => L.handleText({ userId, text: textIn }, deps);

console.log('LINE AI 回覆：主流程');

await t('預設（沒開啟）→ 不處理，也不呼叫 Claude', async () => {
  const client = fakeClient([]);
  const { deps } = makeDeps({ config: {}, client });
  assert.deepEqual(await ask(deps), { handled: false, reason: 'disabled' });
  assert.equal(client.calls.length, 0);
});

await t('沒有設定 ANTHROPIC_API_KEY（getClient 回 null）→ 不處理', async () => {
  const { deps } = makeDeps({ deps: { getClient: () => null } });
  assert.deepEqual(await ask(deps), { handled: false, reason: 'no_api_key' });
});

await t('測試名單模式：名單外的客人不處理，名單內的客人由 AI 回覆', async () => {
  const cfg = { enabled: true, audience: 'testers', testerPhones: ['0912345678'] };
  const outsider = makeDeps({ config: cfg, user: { id: 'u2', phone: '0999999999', display_name: '別人' } });
  assert.deepEqual(await ask(outsider.deps), { handled: false, reason: 'not_in_audience' });
  const unregistered = makeDeps({ config: cfg, user: null });
  assert.deepEqual(await ask(unregistered.deps), { handled: false, reason: 'not_in_audience' });
  const tester = makeDeps({ config: cfg });
  assert.equal((await ask(tester.deps)).handled, true);
});

await t('一般問答：回 Claude 的文字；送給 Claude 的訊息帶台灣時間，不帶姓名和手機', async () => {
  const client = fakeClient([msg('end_turn', [text('您好，有位置。')])]);
  const { deps } = makeDeps({ client });
  assert.deepEqual(await ask(deps), { handled: true, text: '您好，有位置。', handedOff: false });
  const p = client.calls[0];
  assert.equal(p.messages.length, 1);
  assert.match(p.messages[0].content, /2026-12-01（二）10:05/);
  assert.match(p.messages[0].content, /明天早上有位置嗎/);
  const sent = JSON.stringify(p);
  assert.ok(!sent.includes('王小明') && !sent.includes('0912345678'), '客人的姓名和手機不得送給 Claude');
  assert.deepEqual(p.tools.map(x => Object.keys(x).sort()), [['description', 'input_schema', 'name']]);
  assert.equal(p.system[0].text, L.SYSTEM_PROMPT);
});

await t('系統提示固定不變（不含日期時間），才能快取', () => {
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(L.SYSTEM_PROMPT));
  assert.ok(L.SYSTEM_PROMPT.includes('handoff_to_staff'));
});

await t('接續的問題：帶上前一輪的問與答', async () => {
  const store = createStore({ now: () => NOW.getTime() });
  const first = makeDeps({ store, client: fakeClient([msg('end_turn', [text('上午有 3 個時段。')])]) });
  await ask(first.deps, '12/5 上午有位置嗎');
  const client = fakeClient([msg('end_turn', [text('下午有 2 個時段。')])]);
  const second = makeDeps({ store, client });
  await ask(second.deps, '那下午呢');
  const m = client.calls[0].messages;
  assert.deepEqual(m.map(x => x.role), ['user', 'assistant', 'user']);
  assert.match(m[0].content, /12\/5 上午有位置嗎/);
  assert.equal(m[1].content, '上午有 3 個時段。');
  assert.match(m[2].content, /那下午呢/);
});

await t('用到工具：工具收到 LINE 來源與客人標示（姓名＋手機末 3 碼）', async () => {
  const client = fakeClient([msg('tool_use', [toolUse('t', 'check_availability', { date: '2026-12-02' })]), msg('end_turn', [text('有。')])]);
  const { deps, toolCalls } = makeDeps({ client });
  await ask(deps);
  assert.deepEqual(toolCalls[0].name, 'check_availability');
  assert.deepEqual(toolCalls[0].toolDeps, { source: 'line', customerLabel: '王小明（手機末 3 碼 678）' });
});

await t('沒註冊的 LINE 用戶：標示為「未註冊的 LINE 用戶」', async () => {
  const client = fakeClient([msg('tool_use', [toolUse('t', 'check_availability', {})]), msg('end_turn', [text('有。')])]);
  const { deps, toolCalls } = makeDeps({ client, user: null });
  await ask(deps);
  assert.equal(toolCalls[0].toolDeps.customerLabel, '未註冊的 LINE 用戶');
});

await t('轉給員工後：這次照常回覆，之後暫停這位客人（讓員工接手）', async () => {
  const store = createStore({ now: () => NOW.getTime() });
  const client = fakeClient([msg('tool_use', [toolUse('t', 'handoff_to_staff', { summary: '要改名單' })]), msg('end_turn', [text('已轉給服務人員。')])]);
  const first = makeDeps({ store, client });
  assert.deepEqual(await ask(first.deps, '幫我把第三位換成李先生'), { handled: true, text: '已轉給服務人員。', handedOff: true });
  const again = makeDeps({ store });
  assert.deepEqual(await ask(again.deps, '謝謝'), { handled: false, reason: 'paused' });
  const other = makeDeps({ store });
  assert.equal((await ask(other.deps, '明天有位置嗎', 'Uother')).handled, true);
});

await t('暫停設成 0 分鐘：轉給員工後不暫停', async () => {
  const store = createStore({ now: () => NOW.getTime() });
  const client = fakeClient([msg('tool_use', [toolUse('t', 'handoff_to_staff', { summary: 's' })]), msg('end_turn', [text('已轉。')])]);
  await ask(makeDeps({ store, client, config: { ...ON_ALL, pauseAfterHandoffMinutes: 0 } }).deps);
  assert.equal((await ask(makeDeps({ store }).deps)).handled, true);
});

await t('每日上限：超過後不處理', async () => {
  const store = createStore({ now: () => NOW.getTime() });
  const cfg = { ...ON_ALL, dailyLimitPerUser: 1 };
  assert.equal((await ask(makeDeps({ store, config: cfg }).deps)).handled, true);
  assert.deepEqual(await ask(makeDeps({ store, config: cfg }).deps), { handled: false, reason: 'daily_limit' });
});

await t('訊息太長、空白 → 不處理，不呼叫 Claude', async () => {
  const client = fakeClient([]);
  assert.deepEqual(await ask(makeDeps({ client }).deps, '字'.repeat(L.MAX_INPUT_LENGTH + 1)), { handled: false, reason: 'too_long' });
  assert.deepEqual(await ask(makeDeps({ client }).deps, '   '), { handled: false, reason: 'empty' });
  assert.equal(client.calls.length, 0);
});

await t('沒有 userId（群組等）→ 不處理', async () => {
  assert.deepEqual(await L.handleText({ userId: undefined, text: 'hi' }, makeDeps().deps), { handled: false, reason: 'no_user' });
});

await t('Claude API 出錯 → 不處理（退回原本的自動回覆），錯誤有記錄，對話不留紀錄', async () => {
  const store = createStore({ now: () => NOW.getTime() });
  const { deps, logs } = makeDeps({ store, client: fakeClient([new Error('529 overloaded')]) });
  assert.deepEqual(await ask(deps), { handled: false, reason: 'error' });
  assert.ok(logs.some(l => l.includes('529 overloaded')));
  assert.deepEqual(store.getHistory('Uline1'), []);
});

await t('讀設定或查會員出錯 → 不處理，不丟錯', async () => {
  const a = makeDeps({ deps: { getConfig: async () => { throw new Error('db down'); } } });
  assert.deepEqual(await ask(a.deps), { handled: false, reason: 'error' });
  const b = makeDeps({ deps: { findUser: async () => { throw new Error('db down'); } } });
  assert.deepEqual(await ask(b.deps), { handled: false, reason: 'error' });
});

await t('回答超過 LINE 的長度上限 → 截短並加上省略符號', async () => {
  const { deps } = makeDeps({ client: fakeClient([msg('end_turn', [text('長'.repeat(6000))])]) });
  const out = await ask(deps);
  assert.equal(out.text.length, L.MAX_REPLY_LENGTH);
  assert.ok(out.text.endsWith('…'));
});

await t('customerLabel：只有名字、只有手機、都沒有', () => {
  assert.equal(L.customerLabel({ display_name: '王小明', phone: '0912345678' }), '王小明（手機末 3 碼 678）');
  assert.equal(L.customerLabel({ display_name: '王小明', phone: '' }), '王小明');
  assert.equal(L.customerLabel({ display_name: ' ', phone: '0912345678' }), '會員（手機末 3 碼 678）');
  assert.equal(L.customerLabel(null), '未註冊的 LINE 用戶');
});

await t('buildUserContent：台灣時間跨日也正確', () => {
  assert.match(L.buildUserContent('hi', new Date('2026-12-05T17:30:00.000Z')), /2026-12-06（日）01:30/);
});

await t('onStart：確定由 AI 回覆時才呼叫（用來顯示輸入中）；它出錯不影響回覆', async () => {
  const started = [];
  const on = makeDeps({ deps: { onStart: (id) => { started.push(id); throw new Error('LINE 動畫失敗'); } } });
  assert.equal((await ask(on.deps)).handled, true);
  assert.deepEqual(started, ['Uline1']);
  const off = makeDeps({ config: {}, deps: { onStart: (id) => started.push(id) } });
  await ask(off.deps);
  assert.equal(started.length, 1);
});

await t('isActive：開關打開而且有 API 金鑰才算啟用；讀設定出錯視為關閉', async () => {
  assert.equal(await L.isActive(makeDeps().deps), true);
  assert.equal(await L.isActive(makeDeps({ config: {} }).deps), false);
  assert.equal(await L.isActive(makeDeps({ deps: { getClient: () => null } }).deps), false);
  assert.equal(await L.isActive(makeDeps({ deps: { getConfig: async () => { throw new Error('x'); } } }).deps), false);
});

await t('createCachedReader：30 秒內不重讀；過期或 clear 之後重讀', async () => {
  let clock = 0; let reads = 0;
  const r = L.createCachedReader(async () => ({ n: ++reads }), { now: () => clock });
  assert.deepEqual(await r.get(), { n: 1 });
  clock = 29000; assert.deepEqual(await r.get(), { n: 1 });
  clock = 31000; assert.deepEqual(await r.get(), { n: 2 });
  r.clear(); assert.deepEqual(await r.get(), { n: 3 });
});

console.log(`\n全部通過：${passed} 項`);
