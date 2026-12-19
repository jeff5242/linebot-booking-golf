/**
 * 預約時間檢查：擋下過去的日期，以及今天已經過去的時段。
 * 一律用台灣時間（UTC+8）判斷。伺服器跑在 UTC，直接用伺服器的「今天」
 * 會在台灣時間 00:00~08:00 之間把昨天當成今天。
 */
const TAIWAN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/;

const PAST_DATE_ERROR = '不可預約過去的日期';
const PAST_TIME_ERROR = '此時段已過，請選擇其他時段';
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
  return slotMinutes <= today.minutes ? PAST_TIME_ERROR : null;
}

module.exports = { pastBookingError, taiwanNow, PAST_DATE_ERROR, PAST_TIME_ERROR, BAD_FORMAT_ERROR };
