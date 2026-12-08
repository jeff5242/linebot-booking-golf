// 單元測試：/mcp 的流量限制（起一個只在本機的假 express，不連 DB、不連正式後端）。node test/mcp_rate_limit/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const R = require('../../services/McpRateLimit.js');
const M = require('../../services/McpServer.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }
console.log('/mcp 流量限制');

const KEY = 'test-key-1';
const deps = {};

/** 照 index.js 的掛法起一個假的 /mcp；回傳打它的函式和關閉函式 */
async function startApp(options, { key = KEY } = {}) {
  const app = express();
  app.use(express.json());
  app.use('/mcp', R.createMcpLimiters({ getKey: () => key, ...options }));
  app.post('/mcp', M.createHandler({ getKey: () => key, getDeps: () => deps }));
  app.all('/mcp', (req, res) => res.status(405).json({ error: '只支援 POST' }));
  app.get('/other', (req, res) => res.json({ ok: true }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (auth, { method = 'POST', path = '/mcp' } = {}) => fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) : undefined,
  });
  return { call, close: () => new Promise(resolve => server.close(resolve)) };
}
const statuses = async (n, fn) => { const out = []; for (let i = 0; i < n; i++) out.push((await fn()).status); return out; };

await t('positiveInt：正整數照用，其他用預設值', () => {
  assert.equal(R.positiveInt('60', 120), 60);
  for (const bad of [undefined, '', 'abc', '0', '-5', '1.5', '999999']) assert.equal(R.positiveInt(bad, 120), 120);
});

await t('金鑰正確：額度內都通過，超過回 429', async () => {
  const app = await startApp({ okLimit: 3 });
  try {
    assert.deepEqual(await statuses(4, () => app.call(KEY)), [200, 200, 200, 429]);
  } finally { await app.close(); }
});

await t('429 的回應：有錯誤訊息和 Retry-After', async () => {
  const app = await startApp({ okLimit: 1 });
  try {
    await app.call(KEY);
    const res = await app.call(KEY);
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: R.TOO_MANY_MESSAGE });
    assert.ok(Number(res.headers.get('retry-after')) > 0);
  } finally { await app.close(); }
});

await t('金鑰錯誤：額度內回 401，超過回 429', async () => {
  const app = await startApp({ failLimit: 2 });
  try {
    assert.deepEqual(await statuses(4, () => app.call('wrong')), [401, 401, 429, 429]);
  } finally { await app.close(); }
});

await t('沒帶金鑰也算在錯誤金鑰的額度', async () => {
  const app = await startApp({ failLimit: 2 });
  try {
    assert.deepEqual([(await app.call('wrong')).status, (await app.call(null)).status, (await app.call(null)).status], [401, 401, 429]);
  } finally { await app.close(); }
});

await t('有人猜金鑰猜到被擋，金鑰正確的請求不受影響', async () => {
  const app = await startApp({ failLimit: 1, okLimit: 5 });
  try {
    await statuses(3, () => app.call('wrong'));
    assert.equal((await app.call('wrong')).status, 429);
    assert.deepEqual(await statuses(3, () => app.call(KEY)), [200, 200, 200]);
  } finally { await app.close(); }
});

await t('金鑰正確的請求用完額度，不會吃掉錯誤金鑰的額度（兩個額度分開算）', async () => {
  const app = await startApp({ failLimit: 2, okLimit: 1 });
  try {
    assert.deepEqual(await statuses(2, () => app.call(KEY)), [200, 429]);
    assert.deepEqual(await statuses(2, () => app.call('wrong')), [401, 401]);
  } finally { await app.close(); }
});

await t('時間過了就恢復', async () => {
  const app = await startApp({ okLimit: 1, okWindowMs: 150 });
  try {
    assert.deepEqual(await statuses(2, () => app.call(KEY)), [200, 429]);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal((await app.call(KEY)).status, 200);
  } finally { await app.close(); }
});

await t('GET /mcp（405）也算在額度裡', async () => {
  const app = await startApp({ failLimit: 2 });
  try {
    assert.deepEqual(await statuses(3, () => app.call(null, { method: 'GET' })), [405, 405, 429]);
  } finally { await app.close(); }
});

await t('沒設定 MCP_API_KEY：照樣回 503，超過額度回 429', async () => {
  const app = await startApp({ failLimit: 2 }, { key: null });
  try {
    assert.deepEqual(await statuses(3, () => app.call(KEY)), [503, 503, 429]);
  } finally { await app.close(); }
});

await t('其他路徑不受影響', async () => {
  const app = await startApp({ failLimit: 1, okLimit: 1 });
  try {
    await statuses(3, () => app.call('wrong'));
    assert.deepEqual(await statuses(3, () => app.call(null, { method: 'GET', path: '/other' })), [200, 200, 200]);
  } finally { await app.close(); }
});

await t('預設值：金鑰正確每分鐘 120 次，錯誤金鑰每 15 分鐘 30 次', () => {
  assert.equal(R.DEFAULT_OK_LIMIT, 120);
  assert.equal(R.DEFAULT_OK_WINDOW_MS, 60000);
  assert.equal(R.DEFAULT_FAIL_LIMIT, 30);
  assert.equal(R.DEFAULT_FAIL_WINDOW_MS, 900000);
});

console.log(`\n全部通過：${passed} 項`);
