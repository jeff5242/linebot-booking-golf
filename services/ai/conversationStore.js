'use strict';

/**
 * LINE AI 回覆的短期狀態（放在記憶體，不寫資料庫）：
 * - 每位客人最近幾輪的對話，讓 AI 看得懂「那下午呢？」這種接續的問題
 * - 轉給員工後的暫停時間
 * - 每位客人當天已經回覆幾則
 * 後端重啟後會清空：對話從頭開始、暫停解除、當天次數歸零。這是可以接受的代價。
 */

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TURNS = 6;
const DEFAULT_MAX_USERS = 2000;

function createStore({ now = Date.now, ttlMs = DEFAULT_TTL_MS, maxTurns = DEFAULT_MAX_TURNS, maxUsers = DEFAULT_MAX_USERS } = {}) {
  const users = new Map(); // userId → { turns, touchedAt, pausedUntil, dayKey, dayCount }

  const blank = () => ({ turns: [], touchedAt: now(), pausedUntil: 0, dayKey: '', dayCount: 0 });
  const read = (userId) => users.get(userId) || blank();

  function write(userId, state) {
    users.delete(userId); // 重新放到最後面，Map 的順序就是「最久沒用的在最前面」
    users.set(userId, { ...state, touchedAt: now() });
    while (users.size > maxUsers) users.delete(users.keys().next().value);
  }

  /** 最近的對話（Claude messages 格式）。太久沒說話就當作新的對話。 */
  function getHistory(userId) {
    const state = read(userId);
    if (now() - state.touchedAt > ttlMs) return [];
    return state.turns.flatMap(t => [{ role: 'user', content: t.user }, { role: 'assistant', content: t.assistant }]);
  }

  function appendTurn(userId, user, assistant) {
    const state = read(userId);
    const kept = now() - state.touchedAt > ttlMs ? [] : state.turns;
    write(userId, { ...state, turns: [...kept, { user, assistant }].slice(-maxTurns) });
  }

  function pause(userId, minutes) {
    if (!(minutes > 0)) return;
    write(userId, { ...read(userId), pausedUntil: now() + minutes * 60 * 1000 });
  }

  const isPaused = (userId) => read(userId).pausedUntil > now();

  /** 當天還有額度就記一次並回 true；額度用完回 false。dayKey 是台灣日期。 */
  function tryConsume(userId, dayKey, limit) {
    const state = read(userId);
    const count = state.dayKey === dayKey ? state.dayCount : 0;
    if (count >= limit) return false;
    write(userId, { ...state, dayKey, dayCount: count + 1 });
    return true;
  }

  return { getHistory, appendTurn, pause, isPaused, tryConsume, size: () => users.size };
}

module.exports = { createStore, DEFAULT_TTL_MS, DEFAULT_MAX_TURNS, DEFAULT_MAX_USERS };
