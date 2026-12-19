// 單元測試：擋下過去日期與已過時段的預約（純函式，不連 DB）。node test/booking_time_guard/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const G = require('../../services/BookingTimeGuard.js');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ✓', name); }
console.log('預約時間檢查');

// 台灣時間 2026-12-19 15:00 = UTC 2026-12-19 07:00
const afternoon = new Date('2026-12-19T07:00:00Z');
// 台灣時間 2026-12-19 03:00 = UTC 2026-12-18 19:00（伺服器用 UTC 會以為今天還是 12/18）
const earlyMorning = new Date('2026-12-18T19:00:00Z');

t('過去的日期被擋下', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-17', time: '08:00:00', now: afternoon }), G.PAST_DATE_ERROR);
});

t('台灣時間凌晨（UTC 還在前一天）：昨天的日期仍被擋下', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-18', time: '08:00:00', now: earlyMorning }), G.PAST_DATE_ERROR);
});

t('台灣時間凌晨：今天稍晚的時段可以預約', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-19', time: '06:00:00', now: earlyMorning }), null);
});

t('今天已過的時段被擋下', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-19', time: '05:30:00', now: afternoon }), G.PAST_TIME_ERROR);
});

t('今天剛好現在這一分鐘的時段被擋下', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-19', time: '15:00', now: afternoon }), G.PAST_TIME_ERROR);
});

t('今天還沒到的時段可以預約', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-19', time: '15:10:00', now: afternoon }), null);
});

t('未來的日期可以預約，不看時段', () => {
  assert.equal(G.pastBookingError({ date: '2026-12-20', time: '05:30:00', now: afternoon }), null);
});

t('日期或時間格式錯誤時回報格式錯誤', () => {
  assert.equal(G.pastBookingError({ date: '12/20', time: '05:30', now: afternoon }), G.BAD_FORMAT_ERROR);
  assert.equal(G.pastBookingError({ date: '2026-12-20', time: 'abc', now: afternoon }), G.BAD_FORMAT_ERROR);
  assert.equal(G.pastBookingError({ date: '2026-13-40', time: '05:30', now: afternoon }), G.BAD_FORMAT_ERROR);
});

console.log(`\n${passed} 項通過`);
