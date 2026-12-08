'use strict';

/**
 * 費用試算（純函式）。算法和 LINE 預約頁的費用明細一致：
 * 每人 = 果嶺費 + 清潔費 + 球車費 + 桿弟費 + 娛樂稅；桿弟費依一組人數對應配比（1:人數）。
 */

const TIER_LABELS = { guest: '來賓', platinum: '白金會員', gold: '金卡會員', team_friend: '團友' };
const GOLFER_TYPE_TO_TIER = {
  白金會員: 'platinum', 金卡會員: 'gold', 社區會員: 'gold', 'VIP-A': 'gold', 'VIP-B': 'gold', 團友: 'team_friend', 來賓: 'guest',
};
const DEFAULT_TAX_RATE = 0.05;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 算一種身分的每人費用與整組合計。費率表沒有這種身分或洞數時回 null。
 * @param {object} rateConfig 生效中的費率表
 * @param {{tier, holes, isHoliday, players, includeCart, includeCaddie}} p
 */
function quoteTier(rateConfig, { tier, holes, isHoliday, players, includeCart, includeCaddie }) {
  const holesKey = String(holes);
  const greenFee = rateConfig?.green_fees?.[tier]?.[holesKey]?.[isHoliday ? 'holiday' : 'weekday'];
  if (!Number.isFinite(Number(greenFee))) return null;

  const cleaningFee = num(rateConfig.base_fees?.cleaning?.[holesKey]);
  const cartFee = includeCart ? num(rateConfig.base_fees?.cart_per_person?.[holesKey]) : 0;
  const caddieFee = includeCaddie ? num(rateConfig.caddy_fees?.[`1:${players}`]?.[holesKey]) : 0;
  const taxRate = Number.isFinite(Number(rateConfig.tax_config?.entertainment_tax))
    ? Number(rateConfig.tax_config.entertainment_tax) : DEFAULT_TAX_RATE;
  const entertainmentTax = Math.round((num(greenFee) + cartFee) * taxRate);
  const perPerson = num(greenFee) + cleaningFee + cartFee + caddieFee + entertainmentTax;

  return {
    tier,
    tier_label: TIER_LABELS[tier] || tier,
    per_person: { green_fee: num(greenFee), cleaning_fee: cleaningFee, cart_fee: cartFee, caddie_fee: caddieFee, entertainment_tax: entertainmentTax, total: perPerson },
    players,
    group_total: perPerson * players,
  };
}

/** 一次算多種身分；算不出來的身分略過 */
function quoteTiers(rateConfig, params, tiers) {
  return tiers.map(tier => quoteTier(rateConfig, { ...params, tier })).filter(Boolean);
}

module.exports = { TIER_LABELS, GOLFER_TYPE_TO_TIER, quoteTier, quoteTiers };
