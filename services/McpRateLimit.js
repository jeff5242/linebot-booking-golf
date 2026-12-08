'use strict';

/**
 * /mcp 的流量限制（McpRateLimit）
 *
 * 分兩個額度，互不影響：
 *   1. 金鑰正確的請求：每分鐘上限，保護資料庫不被大量查詢拖慢。
 *   2. 金鑰錯誤或沒帶金鑰的請求：每 15 分鐘上限，擋住猜金鑰。
 *
 * 不用 IP 當 key：Render 的 proxy 讓 req.ip 不可靠（見 index.js 的 transferLimiter）。
 * 改成「有沒有帶對金鑰」分額度，所以沒有金鑰的人用不掉正常使用者的額度。
 * 計數放在記憶體，重新啟動後歸零。
 */

const { rateLimit } = require('express-rate-limit');
const { isAuthorized } = require('./McpServer');

const DEFAULT_OK_LIMIT = 120;
const DEFAULT_OK_WINDOW_MS = 60 * 1000;
const DEFAULT_FAIL_LIMIT = 30;
const DEFAULT_FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_LIMIT = 10000;
const TOO_MANY_MESSAGE = '請求太頻繁，請稍後再試';

/** 環境變數轉成正整數；沒設定或不合格時用預設值 */
function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= MAX_LIMIT ? n : fallback;
}

function buildLimiter({ windowMs, limit, bucket, skip }) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: () => bucket,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    handler: (req, res) => res.status(429).json({ error: TOO_MANY_MESSAGE }),
  });
}

/**
 * 回傳要掛在 /mcp 前面的 middleware 陣列。
 * @param {{getKey?: Function, okLimit?: number, okWindowMs?: number, failLimit?: number, failWindowMs?: number}} options
 */
function createMcpLimiters({
  getKey = () => process.env.MCP_API_KEY,
  okLimit = positiveInt(process.env.MCP_RATE_LIMIT_PER_MINUTE, DEFAULT_OK_LIMIT),
  okWindowMs = DEFAULT_OK_WINDOW_MS,
  failLimit = DEFAULT_FAIL_LIMIT,
  failWindowMs = DEFAULT_FAIL_WINDOW_MS,
} = {}) {
  const hasValidKey = (req) => {
    const key = getKey();
    return Boolean(key) && isAuthorized(req.headers.authorization, key);
  };
  return [
    buildLimiter({ windowMs: failWindowMs, limit: failLimit, bucket: 'mcp-unauthorized', skip: (req) => hasValidKey(req) }),
    buildLimiter({ windowMs: okWindowMs, limit: okLimit, bucket: 'mcp-authorized', skip: (req) => !hasValidKey(req) }),
  ];
}

module.exports = {
  DEFAULT_OK_LIMIT, DEFAULT_OK_WINDOW_MS, DEFAULT_FAIL_LIMIT, DEFAULT_FAIL_WINDOW_MS, TOO_MANY_MESSAGE,
  positiveInt, createMcpLimiters,
};
