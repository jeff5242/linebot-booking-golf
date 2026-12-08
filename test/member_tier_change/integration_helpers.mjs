// 整合測試用的純函式：依「目前的續約期限設定」算出預期結果，測試就不必去改正式設定。
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const MTC = require('../../services/MemberTierChange.js');

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/**
 * 一個「不管期限設成幾個月都算停權」的上次購買日：
 * 往前推 套本期限 + 期限上限 + 1 個月。用今天去算，測試不會因為日子過去而壞掉。
 * @param {Date} now
 * @returns {string} YYYY-MM-DD
 */
export function longLapsedPurchaseDate(now = new Date()) {
  const months = MTC.EXPIRY_MONTHS + MTC.MAX_GRACE_MONTHS + 1;
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  return ymd(d);
}

/**
 * 目前的設定下，「很久沒買的白金會員買 B 套本」預期的身分變更。
 * 不限（null）→ 不會停權 → 不改身分（null）；有期限 → 改金卡。
 * @param {*} graceMonths voucher_issue_settings.renewal_grace_months（原始值）
 * @returns {{from: string, to: string, changed: true}|null}
 */
export function expectedTierChangeForLapsed(graceMonths) {
  if (MTC.normalizeGraceMonths(graceMonths) === null) return null;
  return { from: MTC.PLATINUM, to: MTC.GOLD, changed: true };
}

/** 整合測試會寫正式資料庫，必須明確要求才執行 */
export function isIntegrationEnabled(env = process.env) {
  return env.RUN_INTEGRATION === '1';
}
