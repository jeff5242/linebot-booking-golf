// 單元測試：預約金額重算 + 客人取消的檢查（純函式，不連 DB）。node test/booking_fixes/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const BA = require('../../services/BookingAmount.js');
const BC = require('../../services/BookingCancel.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }
console.log('預約金額重算 / 客人取消');

const fakeCalc = async (p) => ({ totalAmount: (p.isHoliday ? 2000 : 1000) * p.numPlayers + (p.includeCart ? 100 : 0) + (p.includeCaddy ? 10 : 0) + (p.holes === 9 ? -1 : 0) });
const base = { date: '2026-12-02', holes: 18, players_count: 3, needs_cart: true, needs_caddie: false, amount: 3100, payment_status: 'pending' };

await t('isWeekend：週六週日算假日，用日期字串判斷不受時區影響', () => {
  assert.equal(BA.isWeekend('2026-12-05'), true);  // 週六
  assert.equal(BA.isWeekend('2026-12-06'), true);  // 週日
  assert.equal(BA.isWeekend('2026-12-02'), false); // 週三
});

await t('needsRecalc：改人數、洞數、球車、桿弟、日期才要重算；只改名單或時間不用', () => {
  for (const k of ['players_count', 'holes', 'needs_cart', 'needs_caddie', 'date']) assert.equal(BA.needsRecalc({ [k]: 1 }), true, k);
  assert.equal(BA.needsRecalc({ players_info: [] }), false);
  assert.equal(BA.needsRecalc({ time: '08:00' }), false);
});

await t('estimateAmount：依人數、洞數、平假日、球車、桿弟計算', async () => {
  assert.equal(await BA.estimateAmount(base, fakeCalc), 3100);
  assert.equal(await BA.estimateAmount({ ...base, date: '2026-12-05', players_count: 2 }, fakeCalc), 4100);
});

await t('estimateAmount：費率算不出來時回 null（呼叫端保留原金額）', async () => {
  assert.equal(await BA.estimateAmount(base, async () => { throw new Error('no rate'); }), null);
  assert.equal(await BA.estimateAmount(base, async () => ({ totalAmount: 0 })), null);
});

await t('amountPatch：3 人改 4 人 → 回新的金額', async () => {
  assert.deepEqual(await BA.amountPatch(base, { players_count: 4 }, fakeCalc), { amount: 4100 });
});

await t('amountPatch：只改名單 → 不動金額', async () => {
  assert.deepEqual(await BA.amountPatch(base, { players_info: [{ name: '甲' }] }, fakeCalc), {});
});

await t('amountPatch：已付款的預約不改金額', async () => {
  assert.deepEqual(await BA.amountPatch({ ...base, payment_status: 'paid' }, { players_count: 4 }, fakeCalc), {});
});

await t('amountPatch：費率算不出來 → 不動金額', async () => {
  assert.deepEqual(await BA.amountPatch(base, { players_count: 4 }, async () => { throw new Error('x'); }), {});
});

const booking = { id: 'b1', user_id: 'u1', status: 'confirmed' };
await t('checkCustomerCancel：本人的預約、還沒報到 → 可以取消', () => {
  assert.deepEqual(BC.checkCustomerCancel(booking, ['u1', 'u9']), { ok: true });
});
await t('checkCustomerCancel：不是本人的預約 → 拒絕', () => {
  assert.equal(BC.checkCustomerCancel(booking, ['u2']).ok, false);
  assert.equal(BC.checkCustomerCancel(booking, ['u2']).status, 403);
});
await t('checkCustomerCancel：找不到預約 → 404', () => {
  assert.equal(BC.checkCustomerCancel(null, ['u1']).status, 404);
});
await t('checkCustomerCancel：已報到不能取消；已取消視為成功但不重複通知候補', () => {
  assert.equal(BC.checkCustomerCancel({ ...booking, status: 'checked_in' }, ['u1']).status, 400);
  assert.deepEqual(BC.checkCustomerCancel({ ...booking, status: 'cancelled' }, ['u1']), { ok: true, alreadyCancelled: true });
});
await t('normalizePhone：只留數字，格式錯誤回 null', () => {
  assert.equal(BC.normalizePhone('0912-345-678'), '0912345678');
  assert.equal(BC.normalizePhone('12345'), null);
  assert.equal(BC.normalizePhone(undefined), null);
});

// 客人頁面是用「資料庫裡原本的手機字串」找到自己的預約，取消時也必須用同一個字串找得到人
await t('phoneLookupValues：標準手機 → 只查一個值', () => {
  assert.deepEqual(BC.phoneLookupValues('0912345678'), ['0912345678']);
});
await t('phoneLookupValues：有橫線的手機 → 原字串和純數字都查', () => {
  assert.deepEqual(BC.phoneLookupValues('0912-345-678'), ['0912-345-678', '0912345678']);
});
await t('phoneLookupValues：市話、後面多空白 → 照原字串查（舊資料也能取消）', () => {
  assert.deepEqual(BC.phoneLookupValues('04-2345-6789'), ['04-2345-6789']);
  assert.deepEqual(BC.phoneLookupValues('0412345678 '), ['0412345678 ']);
});
await t('phoneLookupValues：空白、不是字串、太長 → 不查', () => {
  assert.deepEqual(BC.phoneLookupValues(''), []);
  assert.deepEqual(BC.phoneLookupValues('   '), []);
  assert.deepEqual(BC.phoneLookupValues(null), []);
  assert.deepEqual(BC.phoneLookupValues(undefined), []);
  assert.deepEqual(BC.phoneLookupValues(912345678), []);
  assert.deepEqual(BC.phoneLookupValues({ phone: '0912345678' }), []);
  assert.deepEqual(BC.phoneLookupValues('0'.repeat(BC.MAX_PHONE_LENGTH + 1)), []);
});

console.log(`\n通過 ${passed} 項`);
