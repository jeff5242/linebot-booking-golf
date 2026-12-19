// 單元測試：併組也要擋下已過與一小時內的組（純函式，不連 DB）。node test/booking_time_guard/join_group.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const G = require('../../services/BookingTimeGuard.js');
const GM = require('../../services/GroupMatching.js');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('  ✓', name); }
console.log('併組的時間檢查');

// 台灣時間 2026-12-19 15:00
const now = new Date('2026-12-19T07:00:00Z');
const today = '2026-12-19';
const group = (id, time, extra = {}) => ({ id, time, players_count: 2, holes: 18, status: 'confirmed', ...extra });

t('bookingSlotError：用預約自己的日期與時間判斷（資料庫的時間格式 HH:mm:ss）', () => {
  assert.equal(G.bookingSlotError({ date: today, time: '06:00:00' }, now), G.PAST_TIME_ERROR);
  assert.equal(G.bookingSlotError({ date: today, time: '15:30:00' }, now), G.TOO_SOON_ERROR);
  assert.equal(G.bookingSlotError({ date: today, time: '16:10:00' }, now), null);
  assert.equal(G.bookingSlotError({ date: '2026-12-18', time: '16:10:00' }, now), G.PAST_DATE_ERROR);
  assert.equal(G.bookingSlotError({ date: '2026-12-20', time: '06:00:00' }, now), null);
});

t('bookingSlotError：沒有傳預約資料時回報格式錯誤，不會當成可以併', () => {
  assert.equal(G.bookingSlotError(null, now), G.BAD_FORMAT_ERROR);
  assert.equal(G.bookingSlotError({ date: today }, now), G.BAD_FORMAT_ERROR);
});

t('filterJoinableByTime：今天只留下超過一小時後的組', () => {
  const bookings = [group(1, '06:00:00'), group(2, '15:30:00'), group(3, '16:00:00'), group(4, '16:10:00'), group(5, '17:00:00')];
  assert.deepEqual(GM.filterJoinableByTime(bookings, today, now).map(b => b.id), [4, 5]);
});

t('filterJoinableByTime：明天的組全部留下', () => {
  const bookings = [group(1, '06:00:00'), group(2, '15:30:00')];
  assert.deepEqual(GM.filterJoinableByTime(bookings, '2026-12-20', now).map(b => b.id), [1, 2]);
});

t('filterJoinableByTime：過去日期的組全部排除', () => {
  assert.deepEqual(GM.filterJoinableByTime([group(1, '17:00:00')], '2026-12-18', now), []);
});

t('filterJoinableByTime：不改動傳入的陣列，空值回空陣列', () => {
  const bookings = [group(1, '06:00:00'), group(2, '17:00:00')];
  GM.filterJoinableByTime(bookings, today, now);
  assert.equal(bookings.length, 2);
  assert.deepEqual(GM.filterJoinableByTime(null, today, now), []);
});

t('可併組清單：已過的組不會出現在排序結果裡', () => {
  const bookings = GM.filterJoinableByTime([group(1, '06:00:00'), group(2, '17:00:00')], today, now);
  const ranked = GM.rankMergeable(bookings, '17:00:00', null, null, 4, new Set(), 1);
  assert.deepEqual(ranked.map(c => c.booking_id), [2]);
});

console.log(`\n${passed} 項通過`);
