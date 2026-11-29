// 單元測試：LINE AI 回覆的開關設定與短期對話狀態（不連 DB）。node test/line_ai/config_store.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const C = require('../../services/ai/lineReplyConfig.js');
const { createStore } = require('../../services/ai/conversationStore.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }
const MIN = 60 * 1000;

console.log('LINE AI 回覆：設定');

await t('normalizeConfig：沒有資料 → 預設關閉、只回覆測試名單', () => {
  assert.deepEqual(C.normalizeConfig(undefined), { enabled: false, audience: 'testers', testerPhones: [], pauseAfterHandoffMinutes: 180, dailyLimitPerUser: 20 });
});
await t('normalizeConfig：enabled 只認 true（字串 "true" 不算）', () => {
  assert.equal(C.normalizeConfig({ enabled: 'true' }).enabled, false);
  assert.equal(C.normalizeConfig({ enabled: 1 }).enabled, false);
  assert.equal(C.normalizeConfig({ enabled: true }).enabled, true);
});
await t('normalizeConfig：不認得的對象 → testers（不會意外對所有客人開放）', () => {
  assert.equal(C.normalizeConfig({ audience: 'everyone' }).audience, 'testers');
  assert.equal(C.normalizeConfig({ audience: 'all' }).audience, 'all');
});
await t('normalizeConfig：測試名單只留數字、去重複、去空白、最多 50 筆', () => {
  assert.deepEqual(C.normalizeConfig({ testerPhones: ['0912-345-678', ' 0912345678 ', '', null, '0987654321'] }).testerPhones, ['0912345678', '0987654321']);
  const many = Array.from({ length: 80 }, (_, i) => `09${String(i).padStart(8, '0')}`);
  assert.equal(C.normalizeConfig({ testerPhones: many }).testerPhones.length, C.MAX_TESTERS);
  assert.deepEqual(C.normalizeConfig({ testerPhones: '0912345678' }).testerPhones, []);
});
await t('normalizeConfig：暫停分鐘 0 到 1440、每日上限 1 到 200，超出用預設', () => {
  assert.equal(C.normalizeConfig({ pauseAfterHandoffMinutes: 0 }).pauseAfterHandoffMinutes, 0);
  assert.equal(C.normalizeConfig({ pauseAfterHandoffMinutes: '60' }).pauseAfterHandoffMinutes, 60);
  assert.equal(C.normalizeConfig({ pauseAfterHandoffMinutes: 5000 }).pauseAfterHandoffMinutes, 180);
  assert.equal(C.normalizeConfig({ pauseAfterHandoffMinutes: 1.5 }).pauseAfterHandoffMinutes, 180);
  assert.equal(C.normalizeConfig({ dailyLimitPerUser: 0 }).dailyLimitPerUser, 20);
  assert.equal(C.normalizeConfig({ dailyLimitPerUser: 5 }).dailyLimitPerUser, 5);
});
await t('isAudienceAllowed：關閉時一律不回覆', () => {
  assert.equal(C.isAudienceAllowed(C.normalizeConfig({ enabled: false, audience: 'all' }), '0912345678'), false);
  assert.equal(C.isAudienceAllowed(null, '0912345678'), false);
});
await t('isAudienceAllowed：測試名單模式只回覆名單內的手機；沒註冊的人不回覆', () => {
  const cfg = C.normalizeConfig({ enabled: true, audience: 'testers', testerPhones: ['0912345678'] });
  assert.equal(C.isAudienceAllowed(cfg, '0912345678'), true);
  assert.equal(C.isAudienceAllowed(cfg, '0912-345-678'), true);
  assert.equal(C.isAudienceAllowed(cfg, '0999999999'), false);
  assert.equal(C.isAudienceAllowed(cfg, null), false);
  assert.equal(C.isAudienceAllowed(cfg, ''), false);
});
await t('isAudienceAllowed：所有客人模式，沒註冊的人也回覆', () => {
  const cfg = C.normalizeConfig({ enabled: true, audience: 'all' });
  assert.equal(C.isAudienceAllowed(cfg, null), true);
});
await t('getConfig：資料庫出錯 → 視為關閉，不丟錯', async () => {
  const broken = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'boom' } }) }) }) }) };
  const origError = console.error; console.error = () => {};
  try { assert.equal((await C.getConfig(broken)).enabled, false); } finally { console.error = origError; }
});
await t('saveConfig：存進去的是整理過的內容', async () => {
  let saved = null;
  const db = { from: () => ({ upsert: async (row) => { saved = row; return { error: null }; } }) };
  const out = await C.saveConfig({ enabled: true, audience: 'all', testerPhones: ['0912 345 678'], extra: 'x' }, db);
  assert.equal(saved.key, 'ai_line_reply');
  assert.deepEqual(saved.value, out);
  assert.equal(saved.value.extra, undefined);
  assert.deepEqual(saved.value.testerPhones, ['0912345678']);
});

console.log('LINE AI 回覆：短期對話狀態');

await t('對話紀錄：照順序回傳 user / assistant，只留最近幾輪', () => {
  const s = createStore({ now: () => 0, maxTurns: 2 });
  s.appendTurn('u', '問1', '答1'); s.appendTurn('u', '問2', '答2'); s.appendTurn('u', '問3', '答3');
  assert.deepEqual(s.getHistory('u'), [
    { role: 'user', content: '問2' }, { role: 'assistant', content: '答2' },
    { role: 'user', content: '問3' }, { role: 'assistant', content: '答3' },
  ]);
  assert.deepEqual(s.getHistory('other'), []);
});
await t('對話紀錄：超過 30 分鐘沒說話 → 當作新的對話', () => {
  let clock = 0; const s = createStore({ now: () => clock });
  s.appendTurn('u', '問1', '答1');
  clock = 31 * MIN;
  assert.deepEqual(s.getHistory('u'), []);
  s.appendTurn('u', '問2', '答2');
  assert.equal(s.getHistory('u').length, 2);
});
await t('暫停：時間到自動解除；0 分鐘 = 不暫停', () => {
  let clock = 0; const s = createStore({ now: () => clock });
  s.pause('u', 0); assert.equal(s.isPaused('u'), false);
  s.pause('u', 180); assert.equal(s.isPaused('u'), true);
  clock = 179 * MIN; assert.equal(s.isPaused('u'), true);
  clock = 181 * MIN; assert.equal(s.isPaused('u'), false);
  assert.equal(s.isPaused('other'), false);
});
await t('每日上限：用完回 false，換一天歸零，不同客人分開算', () => {
  const s = createStore({ now: () => 0 });
  assert.equal(s.tryConsume('u', '2026-12-01', 2), true);
  assert.equal(s.tryConsume('u', '2026-12-01', 2), true);
  assert.equal(s.tryConsume('u', '2026-12-01', 2), false);
  assert.equal(s.tryConsume('v', '2026-12-01', 2), true);
  assert.equal(s.tryConsume('u', '2026-12-02', 2), true);
});
await t('暫停和每日次數不會因為記錄新對話而消失', () => {
  const s = createStore({ now: () => 0 });
  s.pause('u', 60); s.tryConsume('u', 'd', 1); s.appendTurn('u', 'q', 'a');
  assert.equal(s.isPaused('u'), true);
  assert.equal(s.tryConsume('u', 'd', 1), false);
});
await t('人數上限：超過時丟掉最久沒用的客人', () => {
  const s = createStore({ now: () => 0, maxUsers: 2 });
  s.appendTurn('a', 'q', 'a'); s.appendTurn('b', 'q', 'a'); s.appendTurn('a', 'q2', 'a2'); s.appendTurn('c', 'q', 'a');
  assert.equal(s.size(), 2);
  assert.deepEqual(s.getHistory('b'), []);
  assert.equal(s.getHistory('a').length, 4);
});

console.log(`\n全部通過：${passed} 項`);
