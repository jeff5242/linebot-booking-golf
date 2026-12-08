// 單元測試：後台「AI 回覆」分頁的前端純函式。node test/ai_reply/frontend.test.mjs
import assert from 'node:assert/strict';
import {
  textToKeywords, keywordsToText, toDraftRows, toFaqItems, isFaqDirty,
  findFaqProblem, filterHandoffs, formatTaiwanTime, textToPhones, phonesToText, lineReplyStatus,
} from '../../client/src/utils/aiReply.js';

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ✓', name); }
let seq = 0;
const makeId = () => `r${++seq}`;

console.log('AI 回覆分頁：前端');

t('textToKeywords：逗號、頓號、空白、換行都可以分開；去重複', () => {
  assert.deepEqual(textToKeywords('繞場, 陪打、繞場　觀摩\n陪同'), ['繞場', '陪打', '觀摩', '陪同']);
  assert.deepEqual(textToKeywords(''), []);
  assert.deepEqual(textToKeywords(null), []);
});

t('keywordsToText：用頓號接起來，轉回來內容相同', () => {
  assert.equal(keywordsToText(['繞場', '陪打']), '繞場、陪打');
  assert.deepEqual(textToKeywords(keywordsToText(['繞場', '陪打'])), ['繞場', '陪打']);
});

t('toDraftRows → toFaqItems：來回一趟內容不變', () => {
  const items = [{ topic: '繞場費', keywords: ['繞場', '陪打'], answer: '每人 500 元' }];
  const rows = toDraftRows(items, makeId);
  assert.ok(rows[0].rowId);
  assert.deepEqual(toFaqItems(rows), items);
});

t('isFaqDirty：沒改 → false；改了答案、加一列、刪一列 → true', () => {
  const items = [{ topic: 'a', keywords: [], answer: 'b' }];
  const rows = toDraftRows(items, makeId);
  assert.equal(isFaqDirty(rows, items), false);
  assert.equal(isFaqDirty([{ ...rows[0], answer: 'c' }], items), true);
  assert.equal(isFaqDirty([...rows, { rowId: 'x', topic: '', keywordsText: '', answer: '' }], items), true);
  assert.equal(isFaqDirty([], items), true);
});

t('isFaqDirty：只多打空白不算修改', () => {
  const items = [{ topic: 'a', keywords: ['k'], answer: 'b' }];
  assert.equal(isFaqDirty([{ rowId: 'x', topic: ' a ', keywordsText: 'k ', answer: 'b\n' }], items), false);
});

t('findFaqProblem：缺主題、缺答案、主題重複', () => {
  const row = (topic, answer) => ({ rowId: makeId(), topic, keywordsText: '', answer });
  assert.equal(findFaqProblem([row('a', 'b')]), '');
  assert.equal(findFaqProblem([]), '');
  assert.match(findFaqProblem([row('a', 'b'), row(' ', 'b')]), /第 2 筆：請填主題/);
  assert.match(findFaqProblem([row('a', '')]), /第 1 筆：請填答案/);
  assert.match(findFaqProblem([row('a', 'b'), row('a ', 'c')]), /重複/);
});

t('filterHandoffs：待處理 / 已處理 / 全部', () => {
  const items = [{ id: '1', status: 'open' }, { id: '2', status: 'done' }, { id: '3', status: 'open' }];
  assert.deepEqual(filterHandoffs(items, 'open').map(i => i.id), ['1', '3']);
  assert.deepEqual(filterHandoffs(items, 'done').map(i => i.id), ['2']);
  assert.equal(filterHandoffs(items, 'all').length, 3);
  assert.deepEqual(filterHandoffs(null, 'open'), []);
});

t('formatTaiwanTime：UTC 轉台灣時間，跨日也正確', () => {
  assert.equal(formatTaiwanTime('2026-11-29T02:05:00.000Z'), '11/29 10:05');
  assert.equal(formatTaiwanTime('2026-11-29T18:30:00.000Z'), '11/30 02:30');
  assert.equal(formatTaiwanTime('不是時間'), '');
  assert.equal(formatTaiwanTime(null), '');
});

t('textToPhones：只留數字、去重複；一行一支，號碼中間的空白和橫線會去掉', () => {
  assert.deepEqual(textToPhones('0912-345-678\n0912345678, 0987 654 321'), ['0912345678', '0987654321']);
  assert.deepEqual(textToPhones('0912-345-678\n0987654321、0911222333'), ['0912345678', '0987654321', '0911222333']);
  assert.deepEqual(textToPhones(''), []);
  assert.equal(phonesToText(['0912345678', '0987654321']), '0912345678\n0987654321');
});

t('lineReplyStatus：關閉、沒金鑰、名單是空的、測試名單、所有客人', () => {
  assert.equal(lineReplyStatus({ enabled: false }, true).tone, 'off');
  assert.equal(lineReplyStatus(null, true).tone, 'off');
  assert.equal(lineReplyStatus({ enabled: true, audience: 'all' }, false).tone, 'warn');
  assert.equal(lineReplyStatus({ enabled: true, audience: 'testers', testerPhones: [] }, true).tone, 'warn');
  const testers = lineReplyStatus({ enabled: true, audience: 'testers', testerPhones: ['1', '2'] }, true);
  assert.equal(testers.tone, 'on'); assert.match(testers.text, /2 支手機/);
  const all = lineReplyStatus({ enabled: true, audience: 'all' }, true);
  assert.equal(all.tone, 'on'); assert.match(all.text, /所有客人/);
});

console.log(`\n全部通過：${passed} 項`);
