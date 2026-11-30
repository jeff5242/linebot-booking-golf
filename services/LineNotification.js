const line = require('@line/bot-sdk');
require('dotenv').config();

const client = new line.messagingApi.MessagingApiClient({
    channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
});

const MAX_ERROR_DETAIL_LENGTH = 300;

function readHeader(headers, name) {
    if (!headers) return '';
    const value = typeof headers.get === 'function' ? headers.get(name) : headers[name];
    return typeof value === 'string' ? value : '';
}

/** LINE 回應內容裡的原因（message + details）；不是 JSON 時照原文 */
function lineErrorReason(body) {
    if (body == null || body === '') return '';
    let parsed = body;
    if (typeof body === 'string') {
        try { parsed = JSON.parse(body); } catch { return body.trim(); }
    }
    if (!parsed || typeof parsed !== 'object') return String(parsed);
    const details = Array.isArray(parsed.details)
        ? parsed.details.map(d => [d?.property, d?.message].filter(Boolean).join(': ')).filter(Boolean)
        : [];
    return [parsed.message, ...details].filter(Boolean).join(' / ');
}

/**
 * 把 LINE API 的錯誤整理成一行，寫 log 用。
 * 例：429 - Too Many Requests | 原因：You have reached your monthly limit. | request-id：abc
 * 只取 LINE 回的原因和 request id，不含訊息內容和金鑰。
 * @param {*} error - @line/bot-sdk 丟出的錯誤（HTTPFetchError 有 body / headers）
 * @returns {string}
 */
function describeLineError(error) {
    const base = (error && error.message) || String(error);
    const reason = lineErrorReason(error?.body).replace(/\s+/g, ' ').slice(0, MAX_ERROR_DETAIL_LENGTH);
    const requestId = readHeader(error?.headers, 'x-line-request-id');
    return [base, reason && `原因：${reason}`, requestId && `request-id：${requestId}`].filter(Boolean).join(' | ');
}

/**
 * 發送 LINE Push 訊息
 * @param {string} lineUserId - LINE User ID
 * @param {Array} messages - LINE 訊息陣列
 */
async function sendPushMessage(lineUserId, messages) {
    if (!lineUserId) {
        return { success: false, reason: 'no_line_id' };
    }

    try {
        await client.pushMessage({
            to: lineUserId,
            messages: messages,
        });
        return { success: true };
    } catch (error) {
        console.error(`LINE Push 失敗 (${lineUserId}):`, describeLineError(error));
        return { success: false, reason: error.message };
    }
}

/**
 * 組建收費卡通知訊息
 * @param {Object} params
 * @param {string} params.playerName - 球員姓名
 * @param {string} params.caddyName - 桿弟姓名
 * @param {string} params.caddyNumber - 桿弟編號
 * @param {string} params.departureTime - 出發時間
 * @param {string} params.date - 日期
 */
function buildChargeCardMessage({ playerName, caddyName, caddyNumber, departureTime, date }) {
    const text = [
        '🔔 大衛營球場 - 出發通知',
        '',
        `親愛的 ${playerName} 您好：`,
        '您的收費卡已準備完成！',
        '',
        `⛳️ 服務桿弟：${caddyName} / 編號 ${caddyNumber}`,
        `📅 日期：${date}`,
        departureTime ? `🕐 出發時間：${departureTime}` : '',
        '🚩 集合地點：請前往出發台找您的服務桿弟報到',
        '',
        '預祝您今日擊球愉快！',
    ].filter(Boolean).join('\n');

    return [{ type: 'text', text }];
}

/**
 * 廣播訊息給所有 LINE 好友
 * @param {Array} messages - LINE 訊息陣列
 */
async function broadcastLineMessage(messages) {
    try {
        await client.broadcast({ messages });
        return { success: true };
    } catch (error) {
        console.error('LINE Broadcast 失敗:', describeLineError(error));
        return { success: false, reason: error.message };
    }
}

/**
 * 群發訊息給指定的 LINE 使用者（自動分批，每批 500 人）
 * @param {string[]} lineUserIds - LINE User ID 陣列
 * @param {Array} messages - LINE 訊息陣列
 */
async function multicastLineMessages(lineUserIds, messages) {
    const BATCH_SIZE = 500;
    let sent = 0;
    let failed = 0;
    const errors = [];

    for (let i = 0; i < lineUserIds.length; i += BATCH_SIZE) {
        const chunk = lineUserIds.slice(i, i + BATCH_SIZE);
        try {
            await client.multicast({ to: chunk, messages });
            sent += chunk.length;
        } catch (error) {
            console.error(`LINE Multicast 失敗 (batch ${Math.floor(i / BATCH_SIZE) + 1}):`, describeLineError(error));
            failed += chunk.length;
            errors.push(error.message);
        }
    }

    return { success: failed === 0, sent, failed, errors };
}

module.exports = {
    sendPushMessage,
    buildChargeCardMessage,
    broadcastLineMessage,
    multicastLineMessages,
    describeLineError,
};
