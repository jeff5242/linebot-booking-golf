'use strict';

/**
 * MCP 介面（Streamable HTTP，無狀態、一問一答 JSON）。
 * 只實作工具需要的方法：initialize、ping、tools/list、tools/call，以及通知（不回應）。
 * 不引入額外套件；工具來自 services/AiTools.js。
 */

const crypto = require('crypto');
const AiTools = require('./AiTools');

const SERVER_INFO = { name: 'david-camp-golf-booking', version: '1.0.0' };
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602 };

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  isError,
});

/**
 * 處理一則 JSON-RPC 訊息。通知（沒有 id）回 null。
 * @param {object} msg
 * @param {object} deps AiTools 的資料來源
 */
async function handleMessage(msg, deps) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(msg?.id, ERR.INVALID_REQUEST, 'Invalid Request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;

  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return ok(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: '大衛營高爾夫球場預約系統。時段與金額一律以工具回傳為準，不得自己猜。',
      });
    }
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, { tools: AiTools.listTools() });
    case 'tools/call': {
      const name = msg.params?.name;
      if (typeof name !== 'string') return fail(msg.id, ERR.INVALID_PARAMS, 'params.name is required');
      try {
        return ok(msg.id, textResult(await AiTools.callTool(name, msg.params?.arguments, deps)));
      } catch (err) {
        if (err instanceof AiTools.ToolError) return ok(msg.id, textResult(err.message, true));
        console.error('[MCP] 工具執行失敗:', name, err.message);
        return ok(msg.id, textResult('系統暫時無法查詢，請稍後再試或轉給服務人員。', true));
      }
    }
    default:
      return fail(msg.id, ERR.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
  }
}

/** 處理一個 HTTP body（單則或批次）。全部是通知時回 null。 */
async function handleBody(body, deps) {
  if (Array.isArray(body)) {
    if (body.length === 0) return fail(null, ERR.INVALID_REQUEST, 'Invalid Request');
    const results = (await Promise.all(body.map(m => handleMessage(m, deps)))).filter(Boolean);
    return results.length ? results : null;
  }
  return handleMessage(body, deps);
}

/** 用固定時間比較金鑰，避免從回應時間猜出金鑰 */
function isAuthorized(authHeader, expectedKey) {
  if (!expectedKey || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const given = crypto.createHash('sha256').update(authHeader.slice(7)).digest();
  const expected = crypto.createHash('sha256').update(expectedKey).digest();
  return crypto.timingSafeEqual(given, expected);
}

/**
 * Express handler：POST /mcp。金鑰放環境變數 MCP_API_KEY；沒設定時整個介面關閉。
 * @param {{getKey?: () => string|undefined, getDeps?: () => object}} [opts]
 */
function createHandler({ getKey = () => process.env.MCP_API_KEY, getDeps } = {}) {
  let cachedDeps = null;
  const deps = () => (getDeps ? getDeps() : (cachedDeps || (cachedDeps = AiTools.defaultDeps({ source: 'mcp' }))));
  return async (req, res) => {
    const key = getKey();
    if (!key) return res.status(503).json({ error: 'MCP 介面尚未啟用' });
    if (!isAuthorized(req.headers.authorization, key)) return res.status(401).json({ error: '金鑰錯誤' });
    try {
      const result = await handleBody(req.body, deps());
      if (result === null) return res.status(202).end();
      return res.json(result);
    } catch (err) {
      console.error('[MCP] 處理失敗:', err.message);
      return res.status(500).json(fail(null, -32603, 'Internal error'));
    }
  };
}

module.exports = { SERVER_INFO, SUPPORTED_VERSIONS, handleMessage, handleBody, isAuthorized, createHandler };
