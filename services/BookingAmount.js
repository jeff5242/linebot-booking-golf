'use strict';

/**
 * 預約金額（預估）的計算與重算。
 * 建立預約、後台修改預約共用同一套算法：來賓價、週六週日算假日。
 * 計費函式由呼叫端傳入（RateManagement.calculateTotalFee），這裡不連資料庫，方便測試。
 */

const RECALC_FIELDS = ['players_count', 'holes', 'needs_cart', 'needs_caddie', 'date'];

/** 'YYYY-MM-DD' 是不是週六或週日（用 UTC 解析日期字串，不受伺服器時區影響） */
function isWeekend(date) {
  const day = new Date(`${String(date).slice(0, 10)}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** 這次修改的欄位會不會影響金額 */
function needsRecalc(updateData) {
  return RECALC_FIELDS.some(f => updateData && updateData[f] !== undefined);
}

/**
 * 算預約的預估金額。算不出來（沒有費率、計費出錯、結果為 0）時回 null。
 * @param {{date, holes, players_count, needs_cart, needs_caddie}} booking
 * @param {(params: object) => Promise<{totalAmount: number}>} calcFee
 * @returns {Promise<number|null>}
 */
async function estimateAmount(booking, calcFee) {
  try {
    const result = await calcFee({
      tier: 'guest',
      holes: Number(booking.holes),
      isHoliday: isWeekend(booking.date),
      numPlayers: Number(booking.players_count),
      includeCart: !!booking.needs_cart,
      includeCaddy: !!booking.needs_caddie,
    });
    const total = Number(result?.totalAmount);
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch (err) {
    console.warn('[BookingAmount] 金額計算略過:', err.message);
    return null;
  }
}

/**
 * 修改預約時要一起寫回的金額欄位。不必改或不能改時回空物件。
 * 已付款的預約不改金額；算不出來時保留原金額。
 * @param {object} current 修改前的預約
 * @param {object} updateData 這次要改的欄位
 * @param {Function} calcFee
 * @returns {Promise<{amount?: number}>}
 */
async function amountPatch(current, updateData, calcFee) {
  if (!needsRecalc(updateData)) return {};
  if (current?.payment_status === 'paid') return {};
  const amount = await estimateAmount({ ...current, ...updateData }, calcFee);
  return amount === null ? {} : { amount };
}

module.exports = { RECALC_FIELDS, isWeekend, needsRecalc, estimateAmount, amountPatch };
