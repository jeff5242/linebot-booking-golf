// 單元測試：LINE 推播失敗時的 log（把 SDK 的送出函式換成假的，不連 LINE、不連 DB）。node test/line_notification/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'test-token-not-real';
const line = require('@line/bot-sdk');
const N = require('../../services/LineNotification.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }
console.log('LINE 推播失敗的 log');

const proto = line.messagingApi.MessagingApiClient.prototype;
const lineError = (status, statusText, body, headers = {}) =>
  new line.HTTPFetchError(`${status} - ${statusText}`, { status, statusText, headers: new Headers(headers), body });
const MONTHLY = JSON.stringify({ message: 'You have reached your monthly limit.' });

/** 把 SDK 的某個送出函式換成假的，並收集 console.error；跑完還原 */
async function withFake(method, impl, fn) {
  const original = proto[method]; const originalError = console.error; const logs = [];
  proto[method] = impl;
  console.error = (...args) => logs.push(args.join(' '));
  try { return { result: await fn(), logs }; } finally { proto[method] = original; console.error = originalError; }
}

await t('describeLineError：帶出 LINE 回的原因和 request id', () => {
  const text = N.describeLineError(lineError(429, 'Too Many Requests', MONTHLY, { 'x-line-request-id': 'req-123' }));
  assert.equal(text, '429 - Too Many Requests | 原因：You have reached your monthly limit. | request-id：req-123');
});

await t('describeLineError：一秒內送太多的 429 看得出和則數用完不同', () => {
  const rate = N.describeLineError(lineError(429, 'Too Many Requests', JSON.stringify({ message: 'The API rate limit has been exceeded. Try again later.' })));
  const monthly = N.describeLineError(lineError(429, 'Too Many Requests', MONTHLY));
  assert.ok(rate.includes('rate limit') && monthly.includes('monthly limit') && rate !== monthly);
});

await t('describeLineError：有 details 時一起列出', () => {
  const body = JSON.stringify({ message: 'The request body has 1 error(s)', details: [{ message: 'May not be empty', property: 'messages[0].text' }] });
  assert.equal(N.describeLineError(lineError(400, 'Bad Request', body)), '400 - Bad Request | 原因：The request body has 1 error(s) / messages[0].text: May not be empty');
});

await t('describeLineError：回應不是 JSON 時照原文，並壓成一行', () => {
  assert.equal(N.describeLineError(lineError(502, 'Bad Gateway', '<html>\n  Bad   Gateway\n</html>')), '502 - Bad Gateway | 原因：<html> Bad Gateway </html>');
});

await t('describeLineError：原因太長時截到 300 字', () => {
  const text = N.describeLineError(lineError(500, 'Error', JSON.stringify({ message: 'x'.repeat(1000) })));
  assert.equal(text, `500 - Error | 原因：${'x'.repeat(300)}`);
});

await t('describeLineError：沒有 body 的錯誤（例如斷線）只回原本的訊息', () => {
  assert.equal(N.describeLineError(new Error('fetch failed')), 'fetch failed');
  assert.equal(N.describeLineError(lineError(429, 'Too Many Requests', '')), '429 - Too Many Requests');
  assert.equal(N.describeLineError(lineError(429, 'Too Many Requests', '{}')), '429 - Too Many Requests');
  assert.equal(N.describeLineError('boom'), 'boom');
  assert.equal(N.describeLineError(null), 'null');
});

await t('describeLineError：headers 是一般物件也讀得到 request id', () => {
  const error = Object.assign(new Error('429 - Too Many Requests'), { body: MONTHLY, headers: { 'x-line-request-id': 'req-9' } });
  assert.ok(N.describeLineError(error).endsWith('request-id：req-9'));
});

await t('sendPushMessage 失敗：log 有詳細原因，回傳值和以前一樣', async () => {
  const { result, logs } = await withFake('pushMessage', async () => { throw lineError(429, 'Too Many Requests', MONTHLY, { 'x-line-request-id': 'req-1' }); },
    () => N.sendPushMessage('Utest', [{ type: 'text', text: '預約成功' }]));
  assert.deepEqual(result, { success: false, reason: '429 - Too Many Requests' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0], 'LINE Push 失敗 (Utest): 429 - Too Many Requests | 原因：You have reached your monthly limit. | request-id：req-1');
});

await t('sendPushMessage 失敗：log 不含訊息內容和金鑰', async () => {
  const { logs } = await withFake('pushMessage', async () => { throw lineError(429, 'Too Many Requests', MONTHLY); },
    () => N.sendPushMessage('Utest', [{ type: 'text', text: '機密內容-王小明' }]));
  assert.ok(!logs[0].includes('機密內容') && !logs[0].includes('test-token-not-real'));
});

await t('sendPushMessage 成功：不寫 log', async () => {
  const { result, logs } = await withFake('pushMessage', async () => ({}), () => N.sendPushMessage('Utest', []));
  assert.deepEqual(result, { success: true });
  assert.equal(logs.length, 0);
});

await t('sendPushMessage 沒有 LINE ID：不送、不寫 log', async () => {
  let called = false;
  const { result, logs } = await withFake('pushMessage', async () => { called = true; }, () => N.sendPushMessage(null, []));
  assert.deepEqual(result, { success: false, reason: 'no_line_id' });
  assert.ok(!called && logs.length === 0);
});

await t('broadcastLineMessage 失敗：log 有詳細原因', async () => {
  const { result, logs } = await withFake('broadcast', async () => { throw lineError(429, 'Too Many Requests', MONTHLY); }, () => N.broadcastLineMessage([]));
  assert.deepEqual(result, { success: false, reason: '429 - Too Many Requests' });
  assert.equal(logs[0], 'LINE Broadcast 失敗: 429 - Too Many Requests | 原因：You have reached your monthly limit.');
});

await t('multicastLineMessages 失敗：每一批的 log 有詳細原因，統計和以前一樣', async () => {
  const { result, logs } = await withFake('multicast', async () => { throw lineError(429, 'Too Many Requests', MONTHLY); }, () => N.multicastLineMessages(['U1', 'U2'], []));
  assert.deepEqual(result, { success: false, sent: 0, failed: 2, errors: ['429 - Too Many Requests'] });
  assert.equal(logs[0], 'LINE Multicast 失敗 (batch 1): 429 - Too Many Requests | 原因：You have reached your monthly limit.');
});

console.log(`\n全部通過：${passed} 項`);
