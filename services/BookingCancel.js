'use strict';

/**
 * 客人自己取消預約的檢查（純函式）。
 * 客人取消要走後端，才能在取消後通知候補名單（processWaitlist）。
 */

/** 只留數字；不是 09 開頭的 10 碼手機時回 null */
function normalizePhone(phone) {
  const clean = String(phone || '').replace(/[^0-9]/g, '');
  return /^09\d{8}$/.test(clean) ? clean : null;
}

const MAX_PHONE_LENGTH = 30;

/**
 * 用客人送來的手機，要拿哪些值去查會員。
 * 客人頁面存的是資料庫裡原本的手機字串（舊資料有市話、橫線、多餘空白），
 * 也是用這個字串找到自己的預約；所以這裡照原字串查，另外加查純數字的寫法。
 * @param {*} phone 外部輸入，不可信
 * @returns {string[]} 空陣列 = 沒有可查的值
 */
function phoneLookupValues(phone) {
  if (typeof phone !== 'string' || !phone.trim() || phone.length > MAX_PHONE_LENGTH) return [];
  const normalized = normalizePhone(phone);
  return [...new Set([phone, normalized].filter(Boolean))];
}

/**
 * 這位客人能不能取消這筆預約。
 * @param {{user_id: string, status: string}|null} booking
 * @param {string[]} userIds 這支手機對到的會員 id（重複註冊時會有多筆）
 * @returns {{ok: true, alreadyCancelled?: boolean} | {ok: false, status: number, error: string}}
 */
function checkCustomerCancel(booking, userIds) {
  if (!booking) return { ok: false, status: 404, error: '找不到這筆預約' };
  if (!Array.isArray(userIds) || !userIds.includes(booking.user_id)) {
    return { ok: false, status: 403, error: '只能取消自己的預約' };
  }
  if (booking.status === 'cancelled') return { ok: true, alreadyCancelled: true };
  if (booking.status === 'checked_in') return { ok: false, status: 400, error: '已報到的預約不能取消，請洽櫃台' };
  return { ok: true };
}

module.exports = { MAX_PHONE_LENGTH, normalizePhone, phoneLookupValues, checkCustomerCancel };
