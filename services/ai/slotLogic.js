'use strict';

/**
 * 空位計算（純函式）。規則和 LINE 預約頁一致（client/src/utils/golfLogic.js）：
 *   - 時段：營業開始到結束，每 interval 分鐘一個
 *   - 扣掉員工隱藏的時段
 *   - 同一時間已有預約 → 不能約
 *   - 打 18 洞：轉場時間（turn_time）後的那個時段已有預約 → 不能約；太晚開球打不完 → 不能約
 *   - 前面有 18 洞的組會在這個時間轉場過來 → 不能約
 */

const DEFAULT_TURN_TIME = 150;
const PM_START = '12:00';

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm || '').slice(0, 5).split(':').map(Number);
  return h * 60 + m;
};
const toHHMM = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));

/** 當天全部時段 'HH:mm'（含結束時間那一個） */
function buildSlots({ start, end, interval }) {
  const step = Number(interval) > 0 ? Number(interval) : 10;
  const slots = [];
  for (let t = toMinutes(start); t <= toMinutes(end); t += step) slots.push(toHHMM(t));
  return slots;
}

const activeBookings = (bookings) => (Array.isArray(bookings) ? bookings : []).filter(b => b && b.status !== 'cancelled');
const bookedAt = (bookings, minutes) => bookings.some(b => toMinutes(b.time) === minutes);

/** 這個時段能不能約 */
function isSlotFree(time, bookings, holes, turnTime = DEFAULT_TURN_TIME) {
  const list = activeBookings(bookings);
  const t = toMinutes(time);
  if (bookedAt(list, t)) return false;
  if (Number(holes) === 18 && bookedAt(list, t + turnTime)) return false;
  return !list.some(b => toMinutes(b.time) === t - turnTime && Number(b.holes) === 18);
}

/** 打 18 洞時，這個時間開球是否太晚 */
function isTooLateFor18(time, end, turnTime = DEFAULT_TURN_TIME) {
  return toMinutes(time) > toMinutes(end) - turnTime;
}

/**
 * 某天可以預約的時段。
 * @param {{start, end, interval, hidden?: string[], bookings?: object[], holes?: number,
 *          turnTime?: number, notBeforeMinutes?: number|null}} input
 *   notBeforeMinutes：查今天時傳現在的時間（分鐘），已經過去的時段不列
 * @returns {string[]}
 */
function availableSlots({ start, end, interval, hidden = [], bookings = [], holes = 18, turnTime = DEFAULT_TURN_TIME, notBeforeMinutes = null }) {
  const hiddenSet = new Set(hidden || []);
  return buildSlots({ start, end, interval })
    .filter(t => !hiddenSet.has(t))
    .filter(t => notBeforeMinutes === null || toMinutes(t) > notBeforeMinutes)
    .filter(t => !(Number(holes) === 18 && isTooLateFor18(t, end, turnTime)))
    .filter(t => isSlotFree(t, bookings, holes, turnTime));
}

/** 上午（12:00 前）或下午 */
function filterPeriod(slots, period) {
  if (period === 'am') return slots.filter(t => t < PM_START);
  if (period === 'pm') return slots.filter(t => t >= PM_START);
  return slots;
}

/** 離想要的時間最近的 n 個時段（照時間先後排） */
function nearestSlots(slots, aroundTime, n = 3) {
  if (!isTime(aroundTime)) return slots.slice(0, n);
  const target = toMinutes(aroundTime);
  return slots
    .map(t => ({ t, d: Math.abs(toMinutes(t) - target) }))
    .sort((a, b) => a.d - b.d || a.t.localeCompare(b.t))
    .slice(0, n)
    .map(x => x.t)
    .sort();
}

module.exports = {
  DEFAULT_TURN_TIME, PM_START, toMinutes, toHHMM, isTime,
  buildSlots, isSlotFree, isTooLateFor18, availableSlots, filterPeriod, nearestSlots,
};
