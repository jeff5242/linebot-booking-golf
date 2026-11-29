'use strict';

/**
 * AI 查詢工具層（第一版）：LINE 的 AI 回覆與 MCP 介面共用。
 *
 * 原則：時段與金額一律由這裡查資料算出來，AI 只負責聽懂問題和組句子。
 * 第一版 5 個工具：check_availability、quote_price、get_course_status、get_faq、handoff_to_staff。
 * 只有 handoff_to_staff 會寫資料（轉給員工的紀錄，存 system_settings，不動 schema）。
 *
 * 每個工具的資料來源都由 deps 注入，方便用假資料測試；正式環境用 defaultDeps()。
 */

const slotLogic = require('./ai/slotLogic');
const priceLogic = require('./ai/priceLogic');

const FAQ_KEY = 'ai_faq';
const HANDOFF_KEY = 'ai_handoffs';
const MAX_HANDOFFS = 300;
const MAX_WRITE_ATTEMPTS = 5;
const MAX_SLOTS_RETURNED = 40;
const MAX_SUMMARY_LENGTH = 500;
const MAX_CUSTOMER_LABEL_LENGTH = 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const CLOSED_STATUSES = ['closed', 'emergency_closed'];
const TIERS = Object.keys(priceLogic.TIER_LABELS);
const HANDOFF_CATEGORIES = ['booking_request', 'change_request', 'lost_item', 'complaint', 'membership', 'other'];

class ToolError extends Error {}

// ── 共用小工具 ──

/** 台灣時間的今天日期與現在幾點幾分 */
function taiwanNow(now) {
  const tw = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return { date: tw.toISOString().slice(0, 10), minutes: tw.getUTCHours() * 60 + tw.getUTCMinutes() };
}
const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
const isWeekend = (date) => [0, 6].includes(weekdayOf(date));

function requireDate(value) {
  if (!DATE_RE.test(String(value || '')) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ToolError('date 必須是 YYYY-MM-DD');
  }
  return value;
}
function parseHoles(value) {
  const holes = value === undefined ? 18 : Number(value);
  if (![9, 18].includes(holes)) throw new ToolError('holes 必須是 9 或 18');
  return holes;
}
function parsePlayers(value, fallback) {
  const players = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(players) || players < 1 || players > 4) throw new ToolError('players 必須是 1 到 4');
  return players;
}

function statusSummary(date, status) {
  const closed = CLOSED_STATUSES.includes(status?.status);
  return {
    date,
    weekday: WEEKDAYS[weekdayOf(date)],
    is_closed: closed,
    status: status?.status || 'normal',
    closure_reason: closed ? (status.closure_reason || status.notes || null) : null,
    open_time: closed ? null : status?.start_time || null,
    last_tee_time: closed ? null : status?.end_time || null,
  };
}

// ── 工具 ──

async function checkAvailability(args, deps) {
  const date = requireDate(args.date);
  const holes = parseHoles(args.holes);
  const players = parsePlayers(args.players, 1);
  const period = ['am', 'pm'].includes(args.period) ? args.period : 'all';
  const today = taiwanNow(deps.now());
  if (date < today.date) throw new ToolError('不能查過去的日期');

  const settings = await deps.getSettings();
  const status = await deps.getDateStatus(date, settings);
  const base = statusSummary(date, status);
  if (base.is_closed) return { ...base, holes, period, is_full: false, available_count: 0, slots: [], nearest: [] };

  const [hidden, bookings, gm] = await Promise.all([deps.getHiddenSlots(date), deps.getBookings(date), deps.getGroupMatching(date)]);
  const all = slotLogic.availableSlots({
    start: status.start_time, end: status.end_time, interval: status.interval,
    hidden, bookings, holes,
    turnTime: Number(settings.turn_time) || slotLogic.DEFAULT_TURN_TIME,
    notBeforeMinutes: date === today.date ? today.minutes : null,
  });
  const slots = slotLogic.filterPeriod(all, period);

  return {
    ...base,
    holes,
    period,
    is_full: slots.length === 0,
    available_count: slots.length,
    slots: slots.slice(0, MAX_SLOTS_RETURNED),
    nearest: slotLogic.nearestSlots(slots, args.around_time, 3),
    other_period_available: period === 'all' ? null : all.length - slots.length,
    group_matching: { active: !!gm.active, must_join_group: !!gm.active && !!gm.force && players <= 2 },
    note: '「可以預約」＝當天開放（沒被隱藏）且還沒被約走的時段。',
  };
}

async function quotePrice(args, deps) {
  const holes = parseHoles(args.holes);
  const players = parsePlayers(args.players, 1);
  let isHoliday;
  if (args.date !== undefined) isHoliday = isWeekend(requireDate(args.date));
  else if (['weekday', 'holiday'].includes(args.day_type)) isHoliday = args.day_type === 'holiday';
  else throw new ToolError('必須提供 date 或 day_type（weekday / holiday）');

  const tiers = Array.isArray(args.tiers) && args.tiers.length ? args.tiers : ['guest'];
  const unknown = tiers.filter(t => !TIERS.includes(t));
  if (unknown.length) throw new ToolError(`不認識的身分：${unknown.join(', ')}（可用：${TIERS.join(', ')}）`);

  const rateConfig = await deps.getRateConfig();
  const quotes = priceLogic.quoteTiers(rateConfig, {
    holes, isHoliday, players,
    includeCart: args.include_cart !== false,
    includeCaddie: args.include_caddie !== false,
  }, [...new Set(tiers)]);
  if (!quotes.length) throw new ToolError('費率表沒有這個條件的金額，請轉給服務人員');

  return {
    day_type: isHoliday ? 'holiday' : 'weekday',
    holes,
    players,
    include_cart: args.include_cart !== false,
    include_caddie: args.include_caddie !== false,
    quotes,
    note: '預估金額，實際以現場為準。假日只判斷週六、週日，國定假日請以球場公告為準。',
  };
}

async function getCourseStatus(args, deps) {
  const date = requireDate(args.date);
  const settings = await deps.getSettings();
  return statusSummary(date, await deps.getDateStatus(date, settings));
}

function normalizeFaqItems(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return items
    .filter(i => i && typeof i.topic === 'string' && i.topic.trim() && typeof i.answer === 'string' && i.answer.trim())
    .map(i => ({
      topic: i.topic.trim(),
      keywords: Array.isArray(i.keywords) ? i.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()) : [],
      answer: i.answer.trim(),
    }));
}

async function getFaq(args, deps) {
  const items = normalizeFaqItems(await deps.getFaqRaw());
  const topics = items.map(i => i.topic);
  const query = String(args.topic || '').trim();
  if (!query) return { found: false, topics, note: '沒有指定主題。topics 是球場已提供答案的主題。' };

  const matched = items.filter(i => [i.topic, ...i.keywords].some(k => query.includes(k) || k.includes(query)));
  if (!matched.length) {
    return { found: false, topics, note: '球場沒有提供這個主題的答案。不得自己編答案，請用 handoff_to_staff 轉給服務人員。' };
  }
  return { found: true, answers: matched.map(({ topic, answer }) => ({ topic, answer })) };
}

async function handoffToStaff(args, deps) {
  const category = HANDOFF_CATEGORIES.includes(args.category) ? args.category : 'other';
  const summary = String(args.summary || '').trim().slice(0, MAX_SUMMARY_LENGTH);
  if (!summary) throw new ToolError('summary 必須寫出客人的需求');
  const at = deps.now().toISOString();
  const customer = String(deps.customerLabel || '').trim().slice(0, MAX_CUSTOMER_LABEL_LENGTH);
  const entry = {
    id: `h_${Date.parse(at).toString(36)}_${deps.randomId()}`, at, category, summary,
    source: deps.source || 'mcp', status: 'open',
    // LINE 來的需求會帶客人標示（由後端填，不是 AI 填的），員工才知道要回覆誰
    ...(customer ? { customer } : {}),
  };
  await deps.appendHandoff(entry);
  return { recorded: true, id: entry.id, category, note: '已記錄，服務人員會處理。' };
}

/** 把新的一筆放最前面，只留最新 MAX_HANDOFFS 筆（純函式） */
function appendHandoffItem(raw, entry) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return { items: [entry, ...items].slice(0, MAX_HANDOFFS) };
}

// ── 工具定義（MCP 的 tools/list 與 Claude API 的 tools 共用）──

const TOOLS = [
  {
    name: 'check_availability',
    description: '查某一天還可以預約的開球時段。回傳是否休場、是否已滿、可預約時段，以及離 around_time 最近的 3 個時段。客人問「還有位置嗎」「滿了嗎」「幾點可以打」時使用。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '日期 YYYY-MM-DD（台灣時間）' },
        holes: { type: 'integer', enum: [9, 18], description: '洞數，預設 18' },
        period: { type: 'string', enum: ['am', 'pm', 'all'], description: '上午（12:00 前）、下午或全天，預設 all' },
        around_time: { type: 'string', description: '客人想要的時間 HH:mm，用來挑最接近的時段' },
        players: { type: 'integer', minimum: 1, maximum: 4, description: '人數，預設 1。假日強制併組時用來判斷是否必須併組' },
      },
      required: ['date'],
    },
    handler: checkAvailability,
  },
  {
    name: 'quote_price',
    description: '試算擊球費用（每人明細與整組合計）。金額來自後台生效中的費率表。客人沒說身分時，可以同時傳 guest 和會員身分一起比較。繞場費、入會費用不在這裡，請用 get_faq。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '日期 YYYY-MM-DD；和 day_type 擇一' },
        day_type: { type: 'string', enum: ['weekday', 'holiday'], description: '平日或假日；沒有日期時使用' },
        holes: { type: 'integer', enum: [9, 18], description: '洞數，預設 18' },
        players: { type: 'integer', minimum: 1, maximum: 4, description: '一組人數，預設 1。會影響桿弟費' },
        tiers: { type: 'array', items: { type: 'string', enum: TIERS }, description: '身分：guest 來賓、platinum 白金會員、gold 金卡會員、team_friend 團友。預設 guest' },
        include_cart: { type: 'boolean', description: '是否含球車費，預設 true' },
        include_caddie: { type: 'boolean', description: '是否含桿弟費，預設 true' },
      },
    },
    handler: quotePrice,
  },
  {
    name: 'get_course_status',
    description: '查某一天球場有沒有營業（營運日曆）。回傳營業或休場、休場原因、營業時間。',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: '日期 YYYY-MM-DD' } },
      required: ['date'],
    },
    handler: getCourseStatus,
  },
  {
    name: 'get_faq',
    description: '查球場提供的固定答案，例如繞場費、入會方案、設施。沒有答案時不得自己編，必須改用 handoff_to_staff。不傳 topic 時回傳已有答案的主題清單。',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', description: '主題或關鍵字，例如「繞場費」' } },
    },
    handler: getFaq,
  },
  {
    name: 'handoff_to_staff',
    description: '把 AI 不能處理的需求記錄下來，轉給服務人員。用於：文字預約或改名單、失物、客訴、會員問題，或 AI 不確定時。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: HANDOFF_CATEGORIES, description: '類別' },
        summary: { type: 'string', description: `客人的需求摘要，最多 ${MAX_SUMMARY_LENGTH} 字` },
      },
      required: ['summary'],
    },
    handler: handoffToStaff,
  },
];

/** 執行工具。參數錯誤丟 ToolError（訊息可以直接給 AI 看）。 */
async function callTool(name, args, deps) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new ToolError(`沒有這個工具：${name}`);
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  return tool.handler(input, deps);
}

const listTools = () => TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

// ── 正式環境的資料來源 ──

function defaultDeps({ source = 'mcp' } = {}) {
  const crypto = require('crypto');
  const { createClient } = require('@supabase/supabase-js');
  const { getSettings } = require('./SystemSettings');
  const OperationalCalendar = require('./OperationalCalendar');
  const RateManagement = require('./RateManagement');
  const GroupMatching = require('./GroupMatching');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY);

  const readSetting = async (key) => {
    const { data, error } = await sb.from('system_settings').select('value, updated_at').eq('key', key).maybeSingle();
    if (error) throw new Error(`讀取 ${key} 失敗：${error.message}`);
    return data;
  };

  return {
    source,
    now: () => new Date(),
    randomId: () => crypto.randomBytes(3).toString('hex'),
    getSettings,
    getDateStatus: (date, settings) => OperationalCalendar.getDateOperationalStatus(date, settings),
    getHiddenSlots: async (date) => {
      const row = await readSetting('hidden_slots');
      return Array.isArray(row?.value?.[date]) ? row.value[date] : [];
    },
    getBookings: async (date) => {
      const { data, error } = await sb.from('bookings').select('time, holes, status').eq('date', date).neq('status', 'cancelled');
      if (error) throw new Error(`讀取預約失敗：${error.message}`);
      return data || [];
    },
    getGroupMatching: async (date) => {
      const config = await GroupMatching.getConfig();
      return { active: GroupMatching.isActiveOn(date, config), force: config.force };
    },
    getRateConfig: () => RateManagement.getActiveRateConfig(),
    getFaqRaw: async () => (await readSetting(FAQ_KEY))?.value || null,
    // 多筆同時寫入時用 updated_at 樂觀鎖，衝突就重讀再寫
    appendHandoff: async (entry) => {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        const row = await readSetting(HANDOFF_KEY);
        const value = appendHandoffItem(row?.value, entry);
        const stamp = new Date().toISOString();
        if (!row) {
          const { error } = await sb.from('system_settings').insert({ key: HANDOFF_KEY, value, updated_at: stamp });
          if (!error) return;
          if (error.code !== '23505') throw new Error(`記錄失敗：${error.message}`);
        } else {
          const { data, error } = await sb.from('system_settings').update({ value, updated_at: stamp })
            .eq('key', HANDOFF_KEY).eq('updated_at', row.updated_at).select('key');
          if (error) throw new Error(`記錄失敗：${error.message}`);
          if (data && data.length === 1) return;
        }
      }
      throw new Error('記錄失敗：同時有其他寫入，請再試一次');
    },
  };
}

module.exports = {
  FAQ_KEY, HANDOFF_KEY, MAX_HANDOFFS, HANDOFF_CATEGORIES, TIERS, ToolError,
  taiwanNow, normalizeFaqItems, appendHandoffItem,
  checkAvailability, quotePrice, getCourseStatus, getFaq, handoffToStaff,
  listTools, callTool, defaultDeps,
};
