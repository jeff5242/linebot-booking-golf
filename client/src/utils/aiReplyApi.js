// 後台「AI 回覆」分頁的 API（後端存 system_settings）。
import { adminFetch } from './adminApi';

async function readJson(res, fallbackMessage) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || fallbackMessage);
        err.status = res.status;
        throw err;
    }
    return data;
}

export async function fetchFaq() {
    return readJson(await adminFetch('/api/ai-reply/faq'), '讀取固定答案失敗');
}

export async function saveFaq(items, expectedUpdatedAt) {
    const res = await adminFetch('/api/ai-reply/faq', {
        method: 'PUT',
        body: JSON.stringify({ items, expected_updated_at: expectedUpdatedAt }),
    });
    return readJson(res, '儲存固定答案失敗');
}

export async function fetchHandoffs() {
    return readJson(await adminFetch('/api/ai-reply/handoffs'), '讀取清單失敗');
}

export async function saveHandoffStatus(id, status) {
    const res = await adminFetch(`/api/ai-reply/handoffs/${encodeURIComponent(id)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status }),
    });
    return readJson(res, '更新失敗');
}

export async function fetchLineConfig() {
    return readJson(await adminFetch('/api/ai-reply/line-config'), '讀取 LINE 自動回覆設定失敗');
}

export async function saveLineConfig(config) {
    const res = await adminFetch('/api/ai-reply/line-config', { method: 'PUT', body: JSON.stringify({ config }) });
    return readJson(res, '儲存 LINE 自動回覆設定失敗');
}
