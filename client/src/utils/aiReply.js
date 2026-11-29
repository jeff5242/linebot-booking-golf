// 後台「AI 回覆」分頁：純函式（前端與單元測試共用）。API 呼叫在 aiReplyApi.js。

export const CATEGORY_LABELS = {
    booking_request: '要預約',
    change_request: '要改預約',
    lost_item: '遺失物',
    complaint: '客訴',
    membership: '會員、票券',
    other: '其他',
};

export const SOURCE_LABELS = { mcp: 'AI 助理', line: 'LINE' };

export const HANDOFF_FILTERS = [
    { key: 'open', label: '待處理' },
    { key: 'done', label: '已處理' },
    { key: 'all', label: '全部' },
];

/** 關鍵字輸入框的文字 → 陣列。可以用逗號、頓號、空白或換行分開。 */
export function textToKeywords(text) {
    return [...new Set(String(text || '').split(/[,，、\s]+/).map(k => k.trim()).filter(Boolean))];
}

export function keywordsToText(keywords) {
    return (Array.isArray(keywords) ? keywords : []).join('、');
}

/** 伺服器的資料 → 畫面編輯用的列（每列帶一個只在畫面上用的 rowId） */
export function toDraftRows(items, makeId) {
    return (Array.isArray(items) ? items : []).map(i => ({
        rowId: makeId(),
        topic: i.topic || '',
        keywordsText: keywordsToText(i.keywords),
        answer: i.answer || '',
    }));
}

/** 畫面編輯用的列 → 要送給伺服器的資料 */
export function toFaqItems(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => ({
        topic: String(r.topic || '').trim(),
        keywords: textToKeywords(r.keywordsText),
        answer: String(r.answer || '').trim(),
    }));
}

/** 畫面上的內容和上次存的內容是否不同 */
export function isFaqDirty(rows, savedItems) {
    const saved = (Array.isArray(savedItems) ? savedItems : []).map(i => ({
        topic: i.topic || '', keywords: Array.isArray(i.keywords) ? i.keywords : [], answer: i.answer || '',
    }));
    return JSON.stringify(toFaqItems(rows)) !== JSON.stringify(saved);
}

/** 存檔前在畫面上先檢查；沒問題回空字串。伺服器會再檢查一次。 */
export function findFaqProblem(rows) {
    const items = toFaqItems(rows);
    const seen = new Set();
    for (let i = 0; i < items.length; i++) {
        const { topic, answer } = items[i];
        if (!topic) return `第 ${i + 1} 筆：請填主題`;
        if (!answer) return `第 ${i + 1} 筆：請填答案`;
        if (seen.has(topic)) return `第 ${i + 1} 筆：主題「${topic}」重複了`;
        seen.add(topic);
    }
    return '';
}

export function filterHandoffs(items, filterKey) {
    const list = Array.isArray(items) ? items : [];
    return filterKey === 'all' ? list : list.filter(i => i.status === filterKey);
}

/** ISO 時間（UTC）→ 台灣時間「MM/DD HH:mm」；格式錯誤回空字串 */
export function formatTaiwanTime(iso) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms + 8 * 60 * 60 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
