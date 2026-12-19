/**
 * 預約時間檢查：擋下過去的日期、今天已經過去的時段，以及今天一小時內的時段。
 * 一律用台灣時間（UTC+8）判斷。伺服器跑在 UTC，直接用伺服器的「今天」
 * 會在台灣時間 00:00~08:00 之間把昨天當成今天。
 */
const TAIWAN_OFFSET_MS = 8 * 60 * 60 * 1000;
// 今天的時段必須超過這個分鐘數之後才能預約（和前端 Booking.jsx 的 isTooSoon 一致）
const MIN_LEAD_MINUTES = 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/;

const PAST_DATE_ERROR = '不可預約過去的日期';
const PAST_TIME_ERROR = '此時段已過，請選擇其他時段';
const TOO_SOON_ERROR = '今天只能預約一小時後的時段，請選擇其他時段';
const BAD_FORMAT_ERROR = '日期或時間格式不正確';

/** 台灣時間的今天日期（YYYY-MM-DD）與現在是當天第幾分鐘 */
function taiwanNow(now) {
  const tw = new Date(now.getTime() + TAIWAN_OFFSET_MS);
  return { date: tw.toISOString().slice(0, 10), minutes: tw.getUTCHours() * 60 + tw.getUTCMinutes() };
}

/**
 * @returns {string|null} 不可預約時回傳給客人看的錯誤訊息；可以預約回傳 null
 */
function pastBookingError({ date, time, now = new Date() }) {
  const dateStr = String(date || '');
  const timeMatch = TIME_RE.exec(String(time || ''));
  if (!DATE_RE.test(dateStr) || Number.isNaN(Date.parse(`${dateStr}T00:00:00Z`)) || !timeMatch) {
    return BAD_FORMAT_ERROR;
  }

  const today = taiwanNow(now);
  if (dateStr < today.date) return PAST_DATE_ERROR;
  if (dateStr > today.date) return null;

  const slotMinutes = Number(timeMatch[1]) * 60 + Number(timeMatch[2]);
  if (slotMinutes <= today.minutes) return PAST_TIME_ERROR;
  if (slotMinutes <= today.minutes + MIN_LEAD_MINUTES) return TOO_SOON_ERROR;
  return null;
}

/**
 * 用一筆既有預約自己的日期與時間做同樣的檢查（併入別人的組時使用）。
 * @param {{date:string,time:string}|null} booking
 * @returns {string|null}
 */
function bookingSlotError(booking, now = new Date()) {
  return pastBookingError({ date: booking?.date, time: booking?.time, now });
}

module.exports = {
  pastBookingError, bookingSlotError, taiwanNow, MIN_LEAD_MINUTES,
  PAST_DATE_ERROR, PAST_TIME_ERROR, TOO_SOON_ERROR, BAD_FORMAT_ERROR,
};
