// 單元測試：整合測試用的純函式（不連 DB）。node test/member_tier_change/integration_helpers.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { longLapsedPurchaseDate, expectedTierChangeForLapsed, isIntegrationEnabled } from './integration_helpers.mjs';
const require = createRequire(import.meta.url);
const MTC = require('../../services/MemberTierChange.js');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ✓', name); }
const GOLD_CHANGE = { from: '白金會員', to: '金卡會員', changed: true };
const NOW = new Date('2026-11-30T03:00:00.000Z');

console.log('整合測試的輔助函式');

t('longLapsedPurchaseDate：回 YYYY-MM-DD，往前推 13 + 24 + 1 個月', () => {
  assert.equal(longLapsedPurchaseDate(NOW), '2023-09-01');
});

t('longLapsedPurchaseDate：跨年、月底都算得對', () => {
  assert.equal(longLapsedPurchaseDate(new Date('2027-01-31T23:00:00.000Z')), '2023-11-01');
  assert.equal(longLapsedPurchaseDate(new Date('2028-03-31T00:00:00.000Z')), '2025-01-01');
});

t('這個購買日在每一種期限（1 到 24 個月）下都算停權', () => {
  const last = longLapsedPurchaseDate(NOW);
  for (let grace = 1; grace <= MTC.MAX_GRACE_MONTHS; grace++) {
    assert.equal(MTC.isLapsed(last, NOW, grace), true, `期限 ${grace} 個月`);
  }
});

t('期限設成不限時，這個購買日也不算停權', () => {
  assert.equal(MTC.isLapsed(longLapsedPurchaseDate(NOW), NOW, null), false);
});

t('expectedTierChangeForLapsed：不限、沒設定、不合格的值 → 不改身分', () => {
  for (const v of [null, undefined, '', 0, 25, 'abc']) assert.equal(expectedTierChangeForLapsed(v), null, String(v));
});

t('expectedTierChangeForLapsed：有期限 → 改金卡', () => {
  assert.deepEqual(expectedTierChangeForLapsed(1), GOLD_CHANGE);
  assert.deepEqual(expectedTierChangeForLapsed(24), GOLD_CHANGE);
});

t('預期結果和正式程式 planTierChange 的判斷一致（不限、1、2、12、24 個月）', () => {
  const last = longLapsedPurchaseDate(NOW);
  for (const grace of [null, 1, 2, 12, 24]) {
    const plan = MTC.planTierChange({ packageIndex: MTC.GOLD_PACKAGE_INDEX, golferType: '白金會員', lastPurchaseDate: last, now: NOW, graceMonths: grace });
    const expected = expectedTierChangeForLapsed(grace);
    assert.deepEqual(plan ? { ...plan, changed: true } : null, expected, `期限 ${grace}`);
  }
});

t('isIntegrationEnabled：只有 RUN_INTEGRATION=1 才執行', () => {
  assert.equal(isIntegrationEnabled({ RUN_INTEGRATION: '1' }), true);
  assert.equal(isIntegrationEnabled({}), false);
  assert.equal(isIntegrationEnabled({ RUN_INTEGRATION: 'true' }), false);
});

console.log(`\n全部通過：${passed} 項`);
