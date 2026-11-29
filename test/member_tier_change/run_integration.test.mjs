// 整合測試（連 .env 的 Supabase）：建測試會員 → 發 B 套本 → 驗身分、紀錄、同步保護 → 清除。
// 會寫資料庫，所以必須明確要求才執行：
//   RUN_INTEGRATION=1 node test/member_tier_change/run_integration.test.mjs
// 只讀「套本續約期限」設定、照目前的設定算預期結果；不改任何設定。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { longLapsedPurchaseDate, expectedTierChangeForLapsed, isIntegrationEnabled } from './integration_helpers.mjs';
const require = createRequire(import.meta.url);
require('dotenv').config({ quiet: true });
const MTC = require('../../services/MemberTierChange.js');
const VoucherOps = require('../../services/VoucherOps.js');
const { sb } = require('../../services/UserSettingsLog.js');
const { buildUserRow } = require('../../scripts/syncUsers.js');

const PHONES = { lapsed: '0999000112', active: '0999000113' };
const db = sb();
const userIds = [];
let logRowExisted = false;
let passed = 0;
const t = async (n, fn) => { await fn(); passed++; console.log('  ✓', n); };

async function createMember(phone, lastPurchase) {
  const { data: u, error } = await db.from('users')
    .insert({ phone, display_name: `測試身分${phone.slice(-1)}`, golfer_type: '白金會員' }).select('id').single();
  if (error) throw error;
  userIds.push(u.id);
  const { error: vErr } = await db.from('vouchers').insert({
    code: `TEST-${phone}`, product_id: 0, product_name: '測試舊券', user_id: u.id,
    status: 'expired', source_type: 'paper_converted', price: 0, purchase_date: lastPurchase,
  });
  if (vErr) throw vErr;
  return u.id;
}

async function cleanup() {
  if (userIds.length) {
    const { data: vs } = await db.from('vouchers').select('id').in('user_id', userIds);
    const ids = (vs || []).map(v => v.id);
    if (ids.length) await db.from('voucher_logs').delete().in('voucher_id', ids);
    await db.from('vouchers').delete().in('user_id', userIds);
    await db.from('voucher_packages').delete().in('user_id', userIds);
    const { data: row } = await db.from('system_settings').select('value').eq('key', MTC.LOG_KEY).maybeSingle();
    if (row) {
      const rest = Object.fromEntries(Object.entries(row.value || {}).filter(([k]) => !userIds.includes(k)));
      if (!logRowExisted && Object.keys(rest).length === 0) {
        await db.from('system_settings').delete().eq('key', MTC.LOG_KEY);
      } else {
        await db.from('system_settings').update({ value: rest, updated_at: new Date().toISOString() }).eq('key', MTC.LOG_KEY);
      }
    }
  }
  await db.from('users').delete().in('phone', Object.values(PHONES));
}

async function main() {
  console.log('MemberTierChange 整合測試');
  const { data: existing } = await db.from('users').select('id').in('phone', Object.values(PHONES));
  assert.equal(existing.length, 0, '測試電話已存在，中止以免動到真實資料');
  const { data: logRow } = await db.from('system_settings').select('key').eq('key', MTC.LOG_KEY).maybeSingle();
  logRowExisted = Boolean(logRow);

  // 只讀取目前的續約期限設定，照它算預期結果；測試不改這個設定。
  const settingsBefore = await VoucherOps.getIssueSettings();
  const graceMonths = MTC.normalizeGraceMonths(settingsBefore?.renewal_grace_months); // 沒設定過 = 不限
  const expected = expectedTierChangeForLapsed(graceMonths);
  console.log(`  目前的續約期限設定：${graceMonths === null ? '不限' : `${graceMonths} 個月`}`);

  const lapsedId = await createMember(PHONES.lapsed, longLapsedPurchaseDate());
  const activeId = await createMember(PHONES.active, new Date().toISOString().slice(0, 10));

  const lapsedCase = expected
    ? '很久沒買的白金發 B 套本（有期限）：券照發、身分改金卡會員'
    : '很久沒買的白金發 B 套本（不限）：券照發、身分不變、不留紀錄';
  await t(lapsedCase, async () => {
    const r = await VoucherOps.issuePackage({ userId: lapsedId, packageIndex: 1, operatorName: '測試員', invoiceNumber: 'TT00000001' });
    assert.equal(r.green_fee.count, 9);
    assert.equal(r.product.count, 10);
    assert.deepEqual(r.tierChange, expected);
    const { data: u } = await db.from('users').select('golfer_type').eq('id', lapsedId).single();
    assert.equal(u.golfer_type, expected ? MTC.GOLD : MTC.PLATINUM);
    if (!expected) assert.equal((await MTC.getTierLog())[lapsedId], undefined);
  });

  // 設定是「不限」時，發套本不會改身分。改身分後的紀錄與同步保護，
  // 改成直接呼叫 applyTierChange（發套本改身分時呼叫的同一個函式）來測，不必去改設定。
  if (!expected) {
    await t('直接改身分（白金 → 金卡）：只動測試會員', async () => {
      const r = await MTC.applyTierChange({ userId: lapsedId, from: MTC.PLATINUM, to: MTC.GOLD, operator: '測試員', reason: '整合測試' });
      assert.equal(r.changed, true);
      const { data: u } = await db.from('users').select('golfer_type').eq('id', lapsedId).single();
      assert.equal(u.golfer_type, MTC.GOLD);
    });
  }

  await t('身分變更留紀錄，電話列入同步保護', async () => {
    const log = await MTC.getTierLog();
    assert.equal(log[lapsedId].length, 1);
    assert.equal(log[lapsedId][0].operator, '測試員');
    assert.equal(log[lapsedId][0].phone, PHONES.lapsed);
    assert.ok((await MTC.getTierLockedPhones()).has(PHONES.lapsed));
  });

  await t('同步 upsert：受保護的電話不會被試算表改回白金', async () => {
    const row = buildUserRow({ phone: PHONES.lapsed, name: '測試身分2', golferType: '白金會員' }, new Set(), await MTC.getTierLockedPhones());
    const { error } = await db.from('users').upsert(row, { onConflict: 'phone' });
    if (error) throw error;
    const { data: u } = await db.from('users').select('golfer_type').eq('id', lapsedId).single();
    assert.equal(u.golfer_type, MTC.GOLD);
  });

  await t('剛買過的白金發 B 套本：身分不變、不留紀錄', async () => {
    const r = await VoucherOps.issuePackage({ userId: activeId, packageIndex: 1, operatorName: '測試員', invoiceNumber: 'TT00000002' });
    assert.equal(r.tierChange, null);
    const { data: u } = await db.from('users').select('golfer_type').eq('id', activeId).single();
    assert.equal(u.golfer_type, MTC.PLATINUM);
    assert.equal((await MTC.getTierLog())[activeId], undefined);
  });

  await t('測試前後，發券設定（含續約期限）沒有變', async () => {
    assert.deepEqual(await VoucherOps.getIssueSettings(), settingsBefore);
  });
}

if (!isIntegrationEnabled()) {
  console.log('跳過 MemberTierChange 整合測試：這個測試會在 .env 指到的資料庫建立、刪除測試會員。');
  console.log('要執行請用：RUN_INTEGRATION=1 node test/member_tier_change/run_integration.test.mjs');
  process.exit(0);
}

main()
  .then(() => console.log(`\n${passed} passed`))
  .catch(err => { console.error('FAILED:', err); process.exitCode = 1; })
  .finally(cleanup);
