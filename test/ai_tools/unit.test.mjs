// 單元測試：AI 查詢工具層 + MCP 介面（用假資料，不連 DB）。node test/ai_tools/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../services/ai/slotLogic.js');
const P = require('../../services/ai/priceLogic.js');
const T = require('../../services/AiTools.js');
const M = require('../../services/McpServer.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }
console.log('AI 查詢工具 / MCP');

// ── 空位計算 ──
const day = { start: '06:00', end: '15:30', interval: 30 };
await t('buildSlots：含開始與結束時間', () => {
  const s = S.buildSlots({ start: '06:00', end: '07:00', interval: 30 });
  assert.deepEqual(s, ['06:00', '06:30', '07:00']);
});
await t('availableSlots：扣掉隱藏的時段和已被約走的時段', () => {
  const s = S.availableSlots({ ...day, holes: 9, hidden: ['06:30'], bookings: [{ time: '07:00:00', holes: 9, status: 'confirmed' }] });
  assert.ok(!s.includes('06:30') && !s.includes('07:00'));
  assert.ok(s.includes('06:00') && s.includes('07:30'));
});
await t('availableSlots：已取消的預約不佔時段', () => {
  const s = S.availableSlots({ ...day, holes: 9, bookings: [{ time: '07:00:00', holes: 9, status: 'cancelled' }] });
  assert.ok(s.includes('07:00'));
});
await t('18 洞：轉場後的時段有人 → 不能約；9 洞不受影響', () => {
  const bookings = [{ time: '09:00:00', holes: 9, status: 'confirmed' }]; // 06:30 + 150 分 = 09:00
  assert.equal(S.isSlotFree('06:30', bookings, 18, 150), false);
  assert.equal(S.isSlotFree('06:30', bookings, 9, 150), true);
});
await t('前面有 18 洞的組會轉場過來 → 這個時段不能約', () => {
  const bookings = [{ time: '06:00:00', holes: 18, status: 'confirmed' }]; // 轉場到 08:30
  assert.equal(S.isSlotFree('08:30', bookings, 9, 150), false);
  assert.equal(S.isSlotFree('08:30', [{ time: '06:00:00', holes: 9, status: 'confirmed' }], 9, 150), true);
});
await t('18 洞太晚開球打不完 → 不列', () => {
  const s18 = S.availableSlots({ ...day, holes: 18 });
  assert.equal(s18[s18.length - 1], '13:00'); // 15:30 - 150 分
  const s9 = S.availableSlots({ ...day, holes: 9 });
  assert.equal(s9[s9.length - 1], '15:30');
});
await t('查今天：已經過去的時段不列', () => {
  const s = S.availableSlots({ ...day, holes: 9, notBeforeMinutes: 10 * 60 });
  assert.equal(s[0], '10:30');
});
await t('filterPeriod / nearestSlots', () => {
  const s = ['06:00', '10:20', '10:40', '11:00', '13:00'];
  assert.deepEqual(S.filterPeriod(s, 'am'), ['06:00', '10:20', '10:40', '11:00']);
  assert.deepEqual(S.filterPeriod(s, 'pm'), ['13:00']);
  assert.deepEqual(S.nearestSlots(s, '10:30', 3), ['10:20', '10:40', '11:00']);
  assert.deepEqual(S.nearestSlots(s, 'abc', 2), ['06:00', '10:20']);
});

// ── 費用 ──
const rate = {
  green_fees: { guest: { 9: { weekday: 800, holiday: 1000 }, 18: { weekday: 1500, holiday: 2000 } }, platinum: { 18: { weekday: 500, holiday: 800 } } },
  caddy_fees: { '1:1': { 18: 1200 }, '1:4': { 18: 400 } },
  base_fees: { cleaning: { 9: 50, 18: 100 }, cart_per_person: { 9: 150, 18: 300 } },
  tax_config: { entertainment_tax: 0.05 },
};
await t('quoteTier：每人明細與整組合計（假日 18 洞 4 人含車含桿弟）', () => {
  const q = P.quoteTier(rate, { tier: 'guest', holes: 18, isHoliday: true, players: 4, includeCart: true, includeCaddie: true });
  assert.deepEqual(q.per_person, { green_fee: 2000, cleaning_fee: 100, cart_fee: 300, caddie_fee: 400, entertainment_tax: 115, total: 2915 });
  assert.equal(q.group_total, 11660);
  assert.equal(q.tier_label, '來賓');
});
await t('quoteTier：桿弟費依人數配比；不含車、不含桿弟時為 0，娛樂稅也跟著變', () => {
  const one = P.quoteTier(rate, { tier: 'guest', holes: 18, isHoliday: false, players: 1, includeCart: true, includeCaddie: true });
  assert.equal(one.per_person.caddie_fee, 1200);
  const none = P.quoteTier(rate, { tier: 'guest', holes: 18, isHoliday: false, players: 1, includeCart: false, includeCaddie: false });
  assert.deepEqual(none.per_person, { green_fee: 1500, cleaning_fee: 100, cart_fee: 0, caddie_fee: 0, entertainment_tax: 75, total: 1675 });
});
await t('quoteTier：費率表沒有這個身分或洞數 → null', () => {
  assert.equal(P.quoteTier(rate, { tier: 'platinum', holes: 9, isHoliday: false, players: 1 }), null);
  assert.equal(P.quoteTier(rate, { tier: 'gold', holes: 18, isHoliday: false, players: 1 }), null);
});

// ── 工具 ──
const NOW = new Date('2026-12-01T02:00:00Z'); // 台灣時間 2026-12-01 10:00（週二）
const makeDeps = (over = {}) => {
  const handoffs = [];
  return {
    handoffs,
    source: 'test',
    now: () => NOW,
    randomId: () => 'abc123',
    getSettings: async () => ({ turn_time: 150 }),
    getDateStatus: async (date) => ({ date, status: 'normal', start_time: '06:00', end_time: '15:30', interval: 30 }),
    getHiddenSlots: async () => [],
    getBookings: async () => [],
    getGroupMatching: async () => ({ active: false, force: false }),
    getRateConfig: async () => rate,
    getFaqRaw: async () => ({ items: [{ topic: '繞場費', keywords: ['繞場', '陪同'], answer: '每位 300 元' }, { topic: '壞資料' }] }),
    appendHandoff: async (e) => { handoffs.push(e); },
    ...over,
  };
};

await t('taiwanNow：UTC 轉台灣時間', () => {
  assert.deepEqual(T.taiwanNow(new Date('2026-12-01T17:30:00Z')), { date: '2026-12-02', minutes: 90 });
});
await t('check_availability：有空位時回時段與最接近的 3 個', async () => {
  const r = await T.callTool('check_availability', { date: '2026-12-05', holes: 9, around_time: '10:30' }, makeDeps());
  assert.equal(r.is_closed, false);
  assert.equal(r.is_full, false);
  assert.equal(r.weekday, '六');
  assert.deepEqual(r.nearest, ['10:00', '10:30', '11:00']);
});
await t('check_availability：開放的時段都被約走 → is_full', async () => {
  const deps = makeDeps({
    getDateStatus: async (date) => ({ date, status: 'normal', start_time: '06:00', end_time: '07:00', interval: 30 }),
    getHiddenSlots: async () => ['07:00'],
    getBookings: async () => [{ time: '06:00:00', holes: 9, status: 'confirmed' }, { time: '06:30:00', holes: 9, status: 'confirmed' }],
  });
  const r = await T.callTool('check_availability', { date: '2026-12-05', holes: 9 }, deps);
  assert.equal(r.is_full, true);
  assert.deepEqual(r.slots, []);
});
await t('check_availability：休場日', async () => {
  const deps = makeDeps({ getDateStatus: async (date) => ({ date, status: 'closed', closure_reason: '場地維護' }) });
  const r = await T.callTool('check_availability', { date: '2026-12-07' }, deps);
  assert.equal(r.is_closed, true);
  assert.equal(r.closure_reason, '場地維護');
  assert.equal(r.available_count, 0);
});
await t('check_availability：查今天只列還沒過的時段；上午已滿時告知下午還有幾個', async () => {
  const r = await T.callTool('check_availability', { date: '2026-12-01', holes: 9, period: 'am' }, makeDeps());
  assert.deepEqual(r.slots, ['10:30', '11:00', '11:30']);
  assert.ok(r.other_period_available > 0);
});
await t('check_availability：強制併組日，1 到 2 人必須併組', async () => {
  const deps = makeDeps({ getGroupMatching: async () => ({ active: true, force: true }) });
  assert.equal((await T.callTool('check_availability', { date: '2026-12-05', players: 2 }, deps)).group_matching.must_join_group, true);
  assert.equal((await T.callTool('check_availability', { date: '2026-12-05', players: 3 }, deps)).group_matching.must_join_group, false);
});
await t('check_availability：日期格式錯誤、過去的日期、洞數錯誤 → ToolError', async () => {
  for (const args of [{ date: '12/5' }, { date: '2026-11-30' }, { date: '2026-12-05', holes: 12 }, { date: '2026-12-05', players: 5 }]) {
    await assert.rejects(T.callTool('check_availability', args, makeDeps()), T.ToolError);
  }
});
await t('quote_price：用日期判斷平假日，可同時算多種身分', async () => {
  const r = await T.callTool('quote_price', { date: '2026-12-05', holes: 18, players: 4, tiers: ['guest', 'platinum'] }, makeDeps());
  assert.equal(r.day_type, 'holiday');
  assert.deepEqual(r.quotes.map(q => q.tier), ['guest', 'platinum']);
  assert.equal(r.quotes[0].group_total, 11660);
});
await t('quote_price：沒給日期也沒給平假日、不認識的身分 → ToolError', async () => {
  await assert.rejects(T.callTool('quote_price', { holes: 18 }, makeDeps()), T.ToolError);
  await assert.rejects(T.callTool('quote_price', { day_type: 'weekday', tiers: ['vip'] }, makeDeps()), T.ToolError);
});
await t('get_course_status：營業日回營業時間', async () => {
  const r = await T.callTool('get_course_status', { date: '2026-12-05' }, makeDeps());
  assert.deepEqual([r.is_closed, r.open_time, r.last_tee_time], [false, '06:00', '15:30']);
});
await t('get_faq：關鍵字找得到答案；找不到時要求轉給員工；壞資料略過', async () => {
  const hit = await T.callTool('get_faq', { topic: '眷屬陪同要錢嗎' }, makeDeps());
  assert.deepEqual(hit, { found: true, answers: [{ topic: '繞場費', answer: '每位 300 元' }] });
  const miss = await T.callTool('get_faq', { topic: '入會' }, makeDeps());
  assert.equal(miss.found, false);
  assert.deepEqual(miss.topics, ['繞場費']);
  assert.match(miss.note, /handoff_to_staff/);
});
await t('handoff_to_staff：記錄類別與摘要；類別不認識時歸到 other；摘要必填', async () => {
  const deps = makeDeps();
  const r = await T.callTool('handoff_to_staff', { category: 'lost_item', summary: '  找藍色手巾  ' }, deps);
  assert.equal(r.recorded, true);
  assert.deepEqual(deps.handoffs[0], { id: r.id, at: NOW.toISOString(), category: 'lost_item', summary: '找藍色手巾', source: 'test', status: 'open' });
  assert.equal((await T.callTool('handoff_to_staff', { category: 'x', summary: 'a' }, deps)).category, 'other');
  await assert.rejects(T.callTool('handoff_to_staff', { summary: '   ' }, deps), T.ToolError);
});
await t('handoff_to_staff：有客人標示時一起記下（由後端提供，AI 傳的 customer 參數不採用）', async () => {
  const deps = { ...makeDeps(), source: 'line', customerLabel: '  王小明（手機末 3 碼 678）  ' };
  await T.callTool('handoff_to_staff', { summary: '要改名單', customer: '冒名的人' }, deps);
  assert.equal(deps.handoffs[0].customer, '王小明（手機末 3 碼 678）');
  assert.equal(deps.handoffs[0].source, 'line');
  const long = { ...makeDeps(), customerLabel: '名'.repeat(200) };
  await T.callTool('handoff_to_staff', { summary: 's' }, long);
  assert.equal(long.handoffs[0].customer.length, 60);
});
await t('appendHandoffItem：新的放最前面，只留最新 300 筆，不改原本的物件', () => {
  const old = { items: Array.from({ length: 300 }, (_, i) => ({ id: `o${i}` })) };
  const next = T.appendHandoffItem(old, { id: 'new' });
  assert.equal(next.items.length, 300);
  assert.equal(next.items[0].id, 'new');
  assert.equal(old.items[0].id, 'o0');
});
await t('callTool：沒有這個工具 → ToolError', async () => {
  await assert.rejects(T.callTool('delete_everything', {}, makeDeps()), T.ToolError);
});

// ── MCP ──
await t('MCP initialize：回協定版本與工具能力', async () => {
  const r = await M.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, makeDeps());
  assert.equal(r.result.protocolVersion, '2025-03-26');
  assert.deepEqual(r.result.capabilities, { tools: {} });
  const other = await M.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, makeDeps());
  assert.equal(other.result.protocolVersion, M.SUPPORTED_VERSIONS[0]);
});
await t('MCP tools/list：5 個工具，每個都有 inputSchema，不外洩 handler', async () => {
  const r = await M.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, makeDeps());
  assert.deepEqual(r.result.tools.map(x => x.name), ['check_availability', 'quote_price', 'get_course_status', 'get_faq', 'handoff_to_staff']);
  assert.ok(r.result.tools.every(x => x.inputSchema.type === 'object' && !('handler' in x)));
});
await t('MCP tools/call：成功回 JSON 文字；參數錯誤回 isError', async () => {
  const good = await M.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_course_status', arguments: { date: '2026-12-05' } } }, makeDeps());
  assert.equal(good.result.isError, false);
  assert.equal(JSON.parse(good.result.content[0].text).is_closed, false);
  const bad = await M.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_course_status', arguments: {} } }, makeDeps());
  assert.equal(bad.result.isError, true);
});
await t('MCP tools/call：系統出錯時不外洩錯誤內容', async () => {
  const deps = makeDeps({ getSettings: async () => { throw new Error('db password=secret'); } });
  const r = await M.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_course_status', arguments: { date: '2026-12-05' } } }, deps);
  assert.equal(r.result.isError, true);
  assert.ok(!r.result.content[0].text.includes('secret'));
});
await t('MCP：通知不回應；不認識的方法回 -32601；格式錯誤回 -32600', async () => {
  assert.equal(await M.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, makeDeps()), null);
  assert.equal((await M.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, makeDeps())).error.code, -32601);
  assert.equal((await M.handleMessage({ id: 1, method: 'ping' }, makeDeps())).error.code, -32600);
  assert.equal(await M.handleBody([{ jsonrpc: '2.0', method: 'notifications/initialized' }], makeDeps()), null);
});
await t('MCP 金鑰：正確才通過；沒設定金鑰時一律拒絕', () => {
  assert.equal(M.isAuthorized('Bearer k1', 'k1'), true);
  assert.equal(M.isAuthorized('Bearer k2', 'k1'), false);
  assert.equal(M.isAuthorized('k1', 'k1'), false);
  assert.equal(M.isAuthorized(undefined, 'k1'), false);
  assert.equal(M.isAuthorized('Bearer ', ''), false);
});
const fakeRes = () => { const r = { code: 200, body: undefined, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; }, end() { return r; } }; return r; };
await t('MCP HTTP：沒設定金鑰 503；金鑰錯 401；正確 200；通知 202', async () => {
  const deps = makeDeps();
  const off = M.createHandler({ getKey: () => undefined, getDeps: () => deps });
  const on = M.createHandler({ getKey: () => 'k1', getDeps: () => deps });
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  let res = fakeRes(); await off({ headers: {}, body: ping }, res); assert.equal(res.code, 503);
  res = fakeRes(); await on({ headers: { authorization: 'Bearer nope' }, body: ping }, res); assert.equal(res.code, 401);
  res = fakeRes(); await on({ headers: { authorization: 'Bearer k1' }, body: ping }, res); assert.deepEqual([res.code, res.body.result], [200, {}]);
  res = fakeRes(); await on({ headers: { authorization: 'Bearer k1' }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } }, res); assert.equal(res.code, 202);
});

console.log(`\n通過 ${passed} 項`);
