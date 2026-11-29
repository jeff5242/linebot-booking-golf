'use strict';

/**
 * 後台「AI 回覆」分頁（AiReplyAdmin）
 *
 * 1. 固定答案：員工編輯 AI 工具 get_faq 會回的答案（system_settings.key='ai_faq'）。
 * 2. 轉給員工的清單：AI 工具 handoff_to_staff 記下的需求（system_settings.key='ai_handoffs'），
 *    員工在這裡標「已處理」。
 *
 * 兩個 key 與 services/AiTools.js 共用，不動 schema。
 */

const { createClient } = require('@supabase/supabase-js');
const { FAQ_KEY, HANDOFF_KEY, HANDOFF_CATEGORIES } = require('./AiTools');

const MAX_FAQ_ITEMS = 50;
const MAX_TOPIC_LENGTH = 40;
const MAX_ANSWER_LENGTH = 1000;
const MAX_KEYWORDS = 10;
const MAX_KEYWORD_LENGTH = 20;
const MAX_WRITE_ATTEMPTS = 5;
const HANDOFF_STATUSES = ['open', 'done'];
const UNIQUE_VIOLATION = '23505';

/** 送進來的內容不合格（HTTP 400） */
class InputError extends Error {}
/** 別人先改過，畫面上的資料是舊的（HTTP 409） */
class ConflictError extends Error {}
/** 找不到這一筆（HTTP 404） */
class NotFoundError extends Error {}

// 延遲初始化：純函式可以在沒有 env 的情況下被單元測試 require。
let _supabase = null;
function getSupabase() {
  if (!_supabase) {
    _supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
    );
  }
  return _supabase;
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function cleanKeywords(raw, label) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new InputError(`${label}：關鍵字格式錯誤`);
  const keywords = [...new Set(raw.map(text).filter(Boolean))];
  if (keywords.length > MAX_KEYWORDS) throw new InputError(`${label}：關鍵字最多 ${MAX_KEYWORDS} 個`);
  const tooLong = keywords.find(k => k.length > MAX_KEYWORD_LENGTH);
  if (tooLong) throw new InputError(`${label}：關鍵字「${tooLong.slice(0, 10)}…」超過 ${MAX_KEYWORD_LENGTH} 個字`);
  return keywords;
}

/**
 * 檢查並整理固定答案清單（純函式，回傳新陣列）。不合格就丟 InputError，訊息給員工看。
 * @param {*} raw 外部輸入，不可信
 * @returns {Array<{topic: string, keywords: string[], answer: string}>}
 */
function validateFaqItems(raw) {
  if (!Array.isArray(raw)) throw new InputError('固定答案的格式錯誤');
  if (raw.length > MAX_FAQ_ITEMS) throw new InputError(`固定答案最多 ${MAX_FAQ_ITEMS} 筆`);
  const seen = new Set();
  return raw.map((item, index) => {
    const label = `第 ${index + 1} 筆`;
    const topic = text(item?.topic);
    const answer = text(item?.answer);
    if (!topic) throw new InputError(`${label}：請填主題`);
    if (!answer) throw new InputError(`${label}：請填答案`);
    if (topic.length > MAX_TOPIC_LENGTH) throw new InputError(`${label}：主題最多 ${MAX_TOPIC_LENGTH} 個字`);
    if (answer.length > MAX_ANSWER_LENGTH) throw new InputError(`${label}：答案最多 ${MAX_ANSWER_LENGTH} 個字`);
    if (seen.has(topic)) throw new InputError(`${label}：主題「${topic}」重複了`);
    seen.add(topic);
    return { topic, keywords: cleanKeywords(item?.keywords, label), answer };
  });
}

async function readRow(key, client) {
  const { data, error } = await client
    .from('system_settings').select('value, updated_at').eq('key', key).maybeSingle();
  if (error) throw new Error(`讀取失敗：${error.message}`);
  return data;
}

/** 新增或改寫；別人剛好也在寫（樂觀鎖失敗）時回 null */
async function tryWrite(key, row, value, client) {
  const stamp = new Date().toISOString();
  if (!row) {
    const { error } = await client.from('system_settings').insert({ key, value, updated_at: stamp });
    if (!error) return stamp;
    if (error.code === UNIQUE_VIOLATION) return null;
    throw new Error(`儲存失敗：${error.message}`);
  }
  const { data, error } = await client
    .from('system_settings')
    .update({ value, updated_at: stamp })
    .eq('key', key)
    .eq('updated_at', row.updated_at)
    .select('key');
  if (error) throw new Error(`儲存失敗：${error.message}`);
  return Array.isArray(data) && data.length === 1 ? stamp : null;
}

// ── 固定答案 ──

function faqItemsOf(value) {
  try {
    return validateFaqItems(Array.isArray(value?.items) ? value.items : []);
  } catch {
    // 資料庫裡有不合格的舊資料時，照原樣給員工看、讓員工修正，不讓整頁壞掉
    return (Array.isArray(value?.items) ? value.items : []).map(i => ({
      topic: text(i?.topic),
      keywords: Array.isArray(i?.keywords) ? i.keywords.map(text).filter(Boolean) : [],
      answer: text(i?.answer),
    }));
  }
}

async function getFaq(client = getSupabase()) {
  const row = await readRow(FAQ_KEY, client);
  return {
    items: faqItemsOf(row?.value),
    updatedAt: row?.updated_at || null,
    updatedBy: text(row?.value?.updatedBy) || null,
  };
}

const STALE_FAQ_MESSAGE = '其他人剛剛改過固定答案。請重新整理後再修改，這次的修改沒有存。';

/**
 * 儲存整份固定答案。
 * expectedUpdatedAt 是員工打開畫面時的版本；和資料庫不同就拒絕，避免蓋掉別人的修改。
 * @param {{items: *, expectedUpdatedAt: string|null, updatedBy?: string}} input
 */
async function saveFaq({ items, expectedUpdatedAt, updatedBy }, client = getSupabase()) {
  const clean = validateFaqItems(items);
  const row = await readRow(FAQ_KEY, client);
  if ((row?.updated_at || null) !== (expectedUpdatedAt || null)) throw new ConflictError(STALE_FAQ_MESSAGE);

  const by = text(updatedBy) || null;
  const stamp = await tryWrite(FAQ_KEY, row, { items: clean, updatedBy: by }, client);
  if (!stamp) throw new ConflictError(STALE_FAQ_MESSAGE);
  return { items: clean, updatedAt: stamp, updatedBy: by };
}

// ── 轉給員工的清單 ──

function normalizeHandoff(raw) {
  return {
    id: raw.id,
    at: text(raw.at),
    category: HANDOFF_CATEGORIES.includes(raw.category) ? raw.category : 'other',
    summary: text(raw.summary),
    source: text(raw.source),
    customer: text(raw.customer) || null,
    status: raw.status === 'done' ? 'done' : 'open',
    handledAt: raw.status === 'done' ? (text(raw.handledAt) || null) : null,
    handledBy: raw.status === 'done' ? (text(raw.handledBy) || null) : null,
  };
}

/** 整理成畫面要用的清單（純函式）。順序照存的順序：最新的在最前面。 */
function normalizeHandoffs(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return items.filter(i => i && typeof i.id === 'string' && i.id).map(normalizeHandoff);
}

function summarizeHandoffs(items) {
  const open = items.filter(i => i.status === 'open').length;
  return { total: items.length, open, done: items.length - open };
}

/**
 * 改某一筆的處理狀態（純函式，回傳新的 value，不改原本的物件）。
 * @param {*} raw system_settings 的 value
 * @param {string} id
 * @param {'open'|'done'} status
 * @param {{at?: string, by?: string}} meta 標「已處理」時記下的時間和員工
 */
function applyHandoffStatus(raw, id, status, { at, by } = {}) {
  if (!HANDOFF_STATUSES.includes(status)) throw new InputError('狀態只可以是「待處理」或「已處理」');
  const items = Array.isArray(raw?.items) ? raw.items : [];
  if (!items.some(i => i && i.id === id)) throw new NotFoundError('找不到這一筆紀錄，可能已經被較新的紀錄擠掉了');
  return {
    items: items.map(i => {
      if (!i || i.id !== id) return i;
      const { handledAt: _at, handledBy: _by, ...rest } = i;
      if (status === 'open') return { ...rest, status };
      return { ...rest, status, handledAt: at || null, handledBy: text(by) || null };
    }),
  };
}

function handoffView(value) {
  const items = normalizeHandoffs(value);
  return { items, counts: summarizeHandoffs(items) };
}

async function getHandoffs(client = getSupabase()) {
  const row = await readRow(HANDOFF_KEY, client);
  return handoffView(row?.value);
}

/**
 * 把某一筆標成已處理 / 改回待處理。AI 可能同時在新增紀錄，所以用樂觀鎖，衝突就重讀再寫。
 * @param {{id: string, status: string, by?: string, nowIso?: string}} input
 */
async function setHandoffStatus({ id, status, by, nowIso }, client = getSupabase()) {
  if (typeof id !== 'string' || !id) throw new InputError('缺少紀錄編號');
  const at = nowIso || new Date().toISOString();
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const row = await readRow(HANDOFF_KEY, client);
    const next = applyHandoffStatus(row?.value, id, status, { at, by });
    if (await tryWrite(HANDOFF_KEY, row, next, client)) return handoffView(next);
  }
  throw new Error('同時有其他人在更新，請再按一次');
}

module.exports = {
  FAQ_KEY,
  HANDOFF_KEY,
  HANDOFF_STATUSES,
  MAX_FAQ_ITEMS,
  MAX_TOPIC_LENGTH,
  MAX_ANSWER_LENGTH,
  MAX_KEYWORDS,
  MAX_KEYWORD_LENGTH,
  InputError,
  ConflictError,
  NotFoundError,
  validateFaqItems,
  getFaq,
  saveFaq,
  normalizeHandoffs,
  summarizeHandoffs,
  applyHandoffStatus,
  getHandoffs,
  setHandoffStatus,
};
