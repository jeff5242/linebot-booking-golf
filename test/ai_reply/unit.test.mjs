// 單元測試：services/AiReplyAdmin.js（後台「AI 回覆」分頁：固定答案、轉給員工的清單）。
// 用假的 supabase，不連 DB。
// node test/ai_reply/unit.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AR = require('../../services/AiReplyAdmin.js');
const AiTools = require('../../services/AiTools.js');

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log('  ✓', name); }

// ── 假的 system_settings（只實作這個服務會用到的查詢）──
function fakeDb(initialRows = []) {
  const rows = initialRows.map(r => ({ ...r }));
  const hooks = { beforeUpdate: null };
  function builder() {
    const q = { filters: [], op: 'select', payload: null, single: false };
    const api = {
      select() { return api; },
      eq(k, v) { q.filters.push(r => r[k] === v); return api; },
      maybeSingle() { q.single = true; return api; },
      insert(row) { q.op = 'insert'; q.payload = row; return api; },
      update(patch) { q.op = 'update'; q.payload = patch; return api; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };
    function run() {
      if (q.op === 'insert') {
        if (rows.some(r => r.key === q.payload.key)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        rows.push({ ...q.payload });
        return { data: null, error: null };
      }
      if (q.op === 'update') {
        if (hooks.beforeUpdate) { const h = hooks.beforeUpdate; hooks.beforeUpdate = null; h(rows); }
        const hit = rows.filter(r => q.filters.every(f => f(r)));
        hit.forEach(r => Object.assign(r, q.payload));
        return { data: hit.map(r => ({ key: r.key })), error: null };
      }
      const hit = rows.filter(r => q.filters.every(f => f(r))).map(r => ({ ...r }));
      return { data: q.single ? (hit[0] || null) : hit, error: null };
    }
    return api;
  }
  return { client: { from: () => builder() }, rows, hooks };
}

const faqRow = (items, updated_at = '2026-11-01T00:00:00.000Z') => ({ key: AR.FAQ_KEY, value: { items }, updated_at });
const handoffRow = (items, updated_at = '2026-11-01T00:00:00.000Z') => ({ key: AR.HANDOFF_KEY, value: { items }, updated_at });
const handoff = (id, extra = {}) => ({ id, at: '2026-11-20T02:00:00.000Z', category: 'other', summary: '客人問繞場費', source: 'mcp', status: 'open', ...extra });
const isBadInput = (err) => err instanceof AR.InputError;

console.log('AiReplyAdmin：固定答案');

await t('兩邊用同一組 system_settings key', () => {
  assert.equal(AR.FAQ_KEY, AiTools.FAQ_KEY);
  assert.equal(AR.HANDOFF_KEY, AiTools.HANDOFF_KEY);
});

await t('validateFaqItems：去掉前後空白，關鍵字去空白、去重複', () => {
  const out = AR.validateFaqItems([{ topic: ' 繞場費 ', keywords: [' 繞場 ', '', '繞場', '陪打'], answer: ' 每人 500 元 ' }]);
  assert.deepEqual(out, [{ topic: '繞場費', keywords: ['繞場', '陪打'], answer: '每人 500 元' }]);
});

await t('validateFaqItems：關鍵字可以不填', () => {
  assert.deepEqual(AR.validateFaqItems([{ topic: '設施', answer: '有餐廳' }]), [{ topic: '設施', keywords: [], answer: '有餐廳' }]);
});

await t('validateFaqItems：空清單可以存（全部刪掉）', () => {
  assert.deepEqual(AR.validateFaqItems([]), []);
});

await t('validateFaqItems：不是陣列 → 拒絕', () => {
  assert.throws(() => AR.validateFaqItems({ items: [] }), isBadInput);
  assert.throws(() => AR.validateFaqItems(null), isBadInput);
});

await t('validateFaqItems：缺主題或缺答案 → 拒絕，訊息指出第幾筆', () => {
  assert.throws(() => AR.validateFaqItems([{ topic: '設施', answer: '有' }, { topic: '  ', answer: '有' }]), /第 2 筆/);
  assert.throws(() => AR.validateFaqItems([{ topic: '繞場費', answer: '' }]), /第 1 筆/);
});

await t('validateFaqItems：主題重複 → 拒絕', () => {
  assert.throws(() => AR.validateFaqItems([{ topic: '繞場費', answer: 'a' }, { topic: ' 繞場費', answer: 'b' }]), /重複/);
});

await t('validateFaqItems：超過長度或筆數上限 → 拒絕', () => {
  assert.throws(() => AR.validateFaqItems([{ topic: '長'.repeat(AR.MAX_TOPIC_LENGTH + 1), answer: 'a' }]), isBadInput);
  assert.throws(() => AR.validateFaqItems([{ topic: 't', answer: '長'.repeat(AR.MAX_ANSWER_LENGTH + 1) }]), isBadInput);
  assert.throws(() => AR.validateFaqItems([{ topic: 't', answer: 'a', keywords: Array.from({ length: AR.MAX_KEYWORDS + 1 }, (_, i) => `k${i}`) }]), isBadInput);
  assert.throws(() => AR.validateFaqItems([{ topic: 't', answer: 'a', keywords: ['長'.repeat(AR.MAX_KEYWORD_LENGTH + 1)] }]), isBadInput);
  const many = Array.from({ length: AR.MAX_FAQ_ITEMS + 1 }, (_, i) => ({ topic: `主題${i}`, answer: 'a' }));
  assert.throws(() => AR.validateFaqItems(many), isBadInput);
});

await t('validateFaqItems：不改傳進來的物件', () => {
  const input = [{ topic: ' a ', keywords: [' k '], answer: ' b ' }];
  const copy = JSON.parse(JSON.stringify(input));
  AR.validateFaqItems(input);
  assert.deepEqual(input, copy);
});

await t('getFaq：還沒有資料 → 空清單、updatedAt 為 null', async () => {
  const db = fakeDb();
  assert.deepEqual(await AR.getFaq(db.client), { items: [], updatedAt: null, updatedBy: null });
});

await t('saveFaq：第一次存 → 新增一列，記下誰存的', async () => {
  const db = fakeDb();
  const out = await AR.saveFaq({ items: [{ topic: '繞場費', answer: '500' }], expectedUpdatedAt: null, updatedBy: '櫃台小美' }, db.client);
  assert.equal(db.rows.length, 1);
  assert.deepEqual(db.rows[0].value.items, [{ topic: '繞場費', keywords: [], answer: '500' }]);
  assert.equal(db.rows[0].value.updatedBy, '櫃台小美');
  assert.equal(out.updatedAt, db.rows[0].updated_at);
});

await t('saveFaq：存完後，AI 工具 get_faq 讀得到同一筆答案', async () => {
  const db = fakeDb();
  await AR.saveFaq({ items: [{ topic: '繞場費', keywords: ['陪打'], answer: '每人 500 元' }], expectedUpdatedAt: null }, db.client);
  const res = await AiTools.getFaq({ topic: '陪打要錢嗎' }, { getFaqRaw: async () => db.rows[0].value });
  assert.deepEqual(res, { found: true, answers: [{ topic: '繞場費', answer: '每人 500 元' }] });
});

await t('saveFaq：畫面上的版本和資料庫相同 → 覆寫', async () => {
  const db = fakeDb([faqRow([{ topic: '舊', keywords: [], answer: '舊' }])]);
  await AR.saveFaq({ items: [{ topic: '新', answer: '新' }], expectedUpdatedAt: '2026-11-01T00:00:00.000Z' }, db.client);
  assert.equal(db.rows[0].value.items[0].topic, '新');
});

await t('saveFaq：別人先改過（版本不同）→ ConflictError，資料不變', async () => {
  const db = fakeDb([faqRow([{ topic: '別人改的', keywords: [], answer: 'x' }], '2026-11-02T00:00:00.000Z')]);
  await assert.rejects(
    AR.saveFaq({ items: [{ topic: '我的', answer: 'y' }], expectedUpdatedAt: '2026-11-01T00:00:00.000Z' }, db.client),
    err => err instanceof AR.ConflictError);
  assert.equal(db.rows[0].value.items[0].topic, '別人改的');
});

await t('saveFaq：讀完到寫入之間被別人改 → ConflictError', async () => {
  const db = fakeDb([faqRow([])]);
  db.hooks.beforeUpdate = (rows) => { rows[0].updated_at = '2026-11-03T00:00:00.000Z'; };
  await assert.rejects(
    AR.saveFaq({ items: [{ topic: 'a', answer: 'b' }], expectedUpdatedAt: '2026-11-01T00:00:00.000Z' }, db.client),
    err => err instanceof AR.ConflictError);
});

await t('saveFaq：畫面以為沒資料，但別人已經建了 → ConflictError', async () => {
  const db = fakeDb([faqRow([{ topic: '已有', keywords: [], answer: 'x' }])]);
  await assert.rejects(AR.saveFaq({ items: [], expectedUpdatedAt: null }, db.client), err => err instanceof AR.ConflictError);
});

await t('saveFaq：內容不合格 → InputError，不寫入', async () => {
  const db = fakeDb();
  await assert.rejects(AR.saveFaq({ items: [{ topic: '', answer: '' }], expectedUpdatedAt: null }, db.client), isBadInput);
  assert.equal(db.rows.length, 0);
});

console.log('AiReplyAdmin：轉給員工的清單');

await t('normalizeHandoffs：補上缺的欄位，丟掉沒有 id 的資料', () => {
  const out = AR.normalizeHandoffs({ items: [{ id: 'h1', summary: 's', at: 'x' }, { summary: '沒有 id' }, null] });
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { id: 'h1', at: 'x', category: 'other', summary: 's', source: '', customer: null, status: 'open', handledAt: null, handledBy: null });
});

await t('summarizeHandoffs：算出待處理與已處理的筆數', () => {
  const items = AR.normalizeHandoffs({ items: [handoff('a'), handoff('b', { status: 'done' }), handoff('c')] });
  assert.deepEqual(AR.summarizeHandoffs(items), { total: 3, open: 2, done: 1 });
});

await t('applyHandoffStatus：標成已處理 → 記下時間和處理的人，不改原本的資料', () => {
  const raw = { items: [handoff('a'), handoff('b')] };
  const copy = JSON.parse(JSON.stringify(raw));
  const next = AR.applyHandoffStatus(raw, 'b', 'done', { at: '2026-11-29T03:00:00.000Z', by: '櫃台小美' });
  assert.deepEqual(raw, copy);
  assert.equal(next.items[0].status, 'open');
  assert.deepEqual(
    { status: next.items[1].status, handledAt: next.items[1].handledAt, handledBy: next.items[1].handledBy },
    { status: 'done', handledAt: '2026-11-29T03:00:00.000Z', handledBy: '櫃台小美' });
});

await t('applyHandoffStatus：改回待處理 → 清掉處理時間和處理的人', () => {
  const raw = { items: [handoff('a', { status: 'done', handledAt: 'x', handledBy: 'y' })] };
  const next = AR.applyHandoffStatus(raw, 'a', 'open', { at: 'z', by: 'w' });
  assert.deepEqual(next.items[0], handoff('a'));
  assert.deepEqual(AR.normalizeHandoffs(next)[0].handledBy, null);
});

await t('applyHandoffStatus：找不到這一筆 → NotFoundError', () => {
  assert.throws(() => AR.applyHandoffStatus({ items: [handoff('a')] }, 'zzz', 'done', {}), err => err instanceof AR.NotFoundError);
});

await t('applyHandoffStatus：狀態只接受 open / done', () => {
  assert.throws(() => AR.applyHandoffStatus({ items: [handoff('a')] }, 'a', 'deleted', {}), isBadInput);
});

await t('getHandoffs：沒有資料 → 空清單', async () => {
  assert.deepEqual(await AR.getHandoffs(fakeDb().client), { items: [], counts: { total: 0, open: 0, done: 0 } });
});

await t('setHandoffStatus：寫回資料庫，回傳最新清單', async () => {
  const db = fakeDb([handoffRow([handoff('a'), handoff('b')])]);
  const out = await AR.setHandoffStatus({ id: 'a', status: 'done', by: '小美', nowIso: '2026-11-29T03:00:00.000Z' }, db.client);
  assert.equal(db.rows[0].value.items[0].status, 'done');
  assert.deepEqual(out.counts, { total: 2, open: 1, done: 1 });
});

await t('setHandoffStatus：寫入時 AI 剛好新增一筆 → 重讀再寫，新的那筆不會不見', async () => {
  const db = fakeDb([handoffRow([handoff('a')])]);
  db.hooks.beforeUpdate = (rows) => {
    rows[0].value = { items: [handoff('new'), ...rows[0].value.items] };
    rows[0].updated_at = '2026-11-05T00:00:00.000Z';
  };
  const out = await AR.setHandoffStatus({ id: 'a', status: 'done', by: '小美', nowIso: '2026-11-29T03:00:00.000Z' }, db.client);
  assert.deepEqual(db.rows[0].value.items.map(i => [i.id, i.status]), [['new', 'open'], ['a', 'done']]);
  assert.equal(out.counts.total, 2);
});

await t('setHandoffStatus：沒有任何紀錄 → NotFoundError', async () => {
  await assert.rejects(AR.setHandoffStatus({ id: 'a', status: 'done' }, fakeDb().client), err => err instanceof AR.NotFoundError);
});

await t('AI 之後再新增一筆時，保留員工標過的處理狀態', () => {
  const marked = AR.applyHandoffStatus({ items: [handoff('a')] }, 'a', 'done', { at: 't', by: '小美' });
  const next = AiTools.appendHandoffItem(marked, handoff('b'));
  assert.deepEqual(next.items.map(i => [i.id, i.status, i.handledBy || null]), [['b', 'open', null], ['a', 'done', '小美']]);
});

await t('normalizeHandoffs：LINE 來的紀錄帶客人標示', () => {
  const out = AR.normalizeHandoffs({ items: [handoff('a', { source: 'line', customer: ' 王小明（手機末 3 碼 678） ' }), handoff('b')] });
  assert.equal(out[0].customer, '王小明（手機末 3 碼 678）');
  assert.equal(out[1].customer, null);
});

console.log(`\n全部通過：${passed} 項`);
