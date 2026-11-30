'use strict';

/**
 * LINE AI 自動回覆的開關設定（system_settings.key='ai_line_reply'，不動 schema）。
 * 預設關閉：沒開啟時，LINE 的文字訊息完全照原本的自動回覆處理。
 */

const SETTINGS_KEY = 'ai_line_reply';
const AUDIENCES = ['testers', 'all'];
const MAX_TESTERS = 50;
const MAX_PAUSE_MINUTES = 24 * 60;
const MAX_DAILY_LIMIT = 200;

const DEFAULT_CONFIG = {
  enabled: false,                 // 總開關
  audience: 'testers',            // testers = 只回覆測試名單；all = 回覆所有客人
  testerPhones: [],               // 測試名單（會員手機）
  pauseAfterHandoffMinutes: 180,  // AI 把需求轉給員工後，暫停回覆這位客人多久（避免和員工的回覆打架）
  dailyLimitPerUser: 20,          // 每位客人每天最多由 AI 回覆幾則
};

const digits = (v) => String(v ?? '').replace(/[^0-9]/g, '');

function intInRange(value, min, max, fallback) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** 正規化＋補預設（外部資料不可信）。回傳新物件。 */
function normalizeConfig(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const phones = Array.isArray(v.testerPhones) ? v.testerPhones.map(digits).filter(Boolean) : [];
  return {
    enabled: v.enabled === true,
    audience: AUDIENCES.includes(v.audience) ? v.audience : DEFAULT_CONFIG.audience,
    testerPhones: [...new Set(phones)].slice(0, MAX_TESTERS),
    pauseAfterHandoffMinutes: intInRange(v.pauseAfterHandoffMinutes, 0, MAX_PAUSE_MINUTES, DEFAULT_CONFIG.pauseAfterHandoffMinutes),
    dailyLimitPerUser: intInRange(v.dailyLimitPerUser, 1, MAX_DAILY_LIMIT, DEFAULT_CONFIG.dailyLimitPerUser),
  };
}

/** 這位客人在不在回覆對象裡（純函式）。phone 是會員資料的手機，沒註冊的人傳 null。 */
function isAudienceAllowed(config, phone) {
  if (!config?.enabled) return false;
  if (config.audience === 'all') return true;
  const p = digits(phone);
  return Boolean(p) && config.testerPhones.includes(p);
}

function createSupabase() {
  const { createClient } = require('@supabase/supabase-js');
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY);
}
let _supabase = null;
const getSupabase = () => (_supabase || (_supabase = createSupabase()));

/** 讀設定。讀不到或出錯時回預設（關閉），確保不影響原本的回覆。 */
async function getConfig(client = getSupabase()) {
  try {
    const { data, error } = await client.from('system_settings').select('value').eq('key', SETTINGS_KEY).maybeSingle();
    if (error) throw new Error(error.message);
    return normalizeConfig(data?.value);
  } catch (err) {
    console.error('[LineAiReply] 讀取設定失敗，視為關閉:', err.message);
    return { ...DEFAULT_CONFIG };
  }
}

async function saveConfig(raw, client = getSupabase()) {
  const clean = normalizeConfig(raw);
  const { error } = await client.from('system_settings')
    .upsert({ key: SETTINGS_KEY, value: clean, updated_at: new Date().toISOString() });
  if (error) throw new Error(`儲存 LINE 自動回覆設定失敗：${error.message}`);
  return clean;
}

module.exports = {
  SETTINGS_KEY, AUDIENCES, DEFAULT_CONFIG, MAX_TESTERS, MAX_PAUSE_MINUTES, MAX_DAILY_LIMIT,
  normalizeConfig, isAudienceAllowed, getConfig, saveConfig,
};
