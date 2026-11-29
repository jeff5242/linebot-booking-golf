'use strict';

/**
 * Claude 工具迴圈（純邏輯，client 由呼叫端傳入，方便測試）。
 *
 * 流程：送出問題 → Claude 要用工具就執行、把結果送回 → 直到 Claude 給出最後的文字回答。
 * 自己寫迴圈而不用 SDK 的 tool runner，是因為 LINE 回覆有時間限制：
 * 這裡要能設「最多幾輪」和「整體時間上限」，超過就交給呼叫端退回原本的自動回覆。
 */

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const DEFAULT_MAX_TOKENS = 4000;
const DEFAULT_MAX_ITERATIONS = 5;
const DEFAULT_DEADLINE_MS = 25 * 1000;
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

/** 迴圈沒辦法給出可用的回答。code：too_many_steps / timeout / refusal / truncated / empty */
class AgentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function addUsage(total, usage) {
  return USAGE_FIELDS.reduce((acc, field) => {
    const value = Number(usage?.[field]) || 0;
    return value ? { ...acc, [field]: (acc[field] || 0) + value } : acc;
  }, total);
}

async function runOneTool(block, callTool) {
  try {
    const result = await callTool(block.name, block.input || {});
    return { type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result) };
  } catch (err) {
    // 讓模型知道工具失敗（例如日期格式錯），它可以修正參數或改成轉給員工
    return { type: 'tool_result', tool_use_id: block.id, content: `工具執行失敗：${err.message}`, is_error: true };
  }
}

function finalText(response) {
  if (response.stop_reason === 'refusal') throw new AgentError('refusal', '模型拒絕回答這個問題');
  if (response.stop_reason === 'max_tokens') throw new AgentError('truncated', '回答超過長度上限');
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  if (!text) throw new AgentError('empty', '模型沒有給出文字回答');
  return text;
}

/**
 * 跑一次問答。
 * @param {object} input
 * @param {object} input.client Anthropic SDK client（用 client.beta.messages.create）
 * @param {string} input.model
 * @param {string} input.system 固定的系統提示（會標記快取；不得放時間這類每次不同的內容）
 * @param {Array<{name: string, description: string, input_schema: object}>} input.tools
 * @param {Array<{role: string, content: *}>} input.messages 對話紀錄，最後一則是客人這次的問題
 * @param {(name: string, input: object) => Promise<*>} input.callTool
 * @param {string} [input.effort] low / medium / high
 * @param {number} [input.maxTokens]
 * @param {number} [input.maxIterations] 最多呼叫 Claude 幾次
 * @param {number} [input.deadlineMs] 從開始算，超過就不再呼叫 Claude
 * @param {() => number} [input.now]
 * @returns {Promise<{text: string, iterations: number, toolCalls: string[], usage: object, model: string}>}
 */
async function runAgent({
  client, model, system, tools, messages, callTool,
  effort = 'low', maxTokens = DEFAULT_MAX_TOKENS, maxIterations = DEFAULT_MAX_ITERATIONS,
  deadlineMs = DEFAULT_DEADLINE_MS, now = Date.now,
}) {
  const startedAt = now();
  let conversation = [...messages];
  let usage = {};
  const toolCalls = [];

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (now() - startedAt >= deadlineMs) throw new AgentError('timeout', '回答超過時間上限');

    const response = await client.beta.messages.create({
      model,
      max_tokens: maxTokens,
      // 系統提示與工具清單每次都相同，標記快取可以省下重複的輸入費用
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      tools,
      output_config: { effort },
      // 模型因安全分類拒答時，由 API 自動改用備援模型重跑同一個請求
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
      messages: conversation,
    });
    usage = addUsage(usage, response.usage);

    if (response.stop_reason !== 'tool_use') {
      return { text: finalText(response), iterations: iteration, toolCalls, usage, model: response.model || model };
    }

    const toolUses = response.content.filter(b => b.type === 'tool_use');
    toolUses.forEach(b => toolCalls.push(b.name));
    const results = await Promise.all(toolUses.map(b => runOneTool(b, callTool)));
    // 助理的內容必須原樣送回（含思考區塊）；所有工具結果放在同一則 user 訊息
    conversation = [...conversation, { role: 'assistant', content: response.content }, { role: 'user', content: results }];
  }

  throw new AgentError('too_many_steps', `工具使用超過 ${maxIterations} 輪`);
}

module.exports = { runAgent, AgentError, FALLBACK_BETA, DEFAULT_MAX_TOKENS, DEFAULT_MAX_ITERATIONS, DEFAULT_DEADLINE_MS };
