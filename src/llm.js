// OpenAI互換APIクライアント。function calling非対応モデル向けにJSONフォールバックを持つ。

export async function chatCompletion({ baseUrl, apiKey, model, messages, tools, temperature = 0.2, fetchImpl = fetch }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const body = { model, messages, temperature, stream: false };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM APIエラー ${res.status}: ${text.slice(0, 500)}`);
  }
  const data = await res.json();
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error('LLM APIの応答にmessageがありません');
  return message;
}

// assistantメッセージからツール呼び出しを取り出す。
// 1) tool_calls 形式 2) 本文中の {"tool": "名前", "args": {...}} JSON
export function extractToolCall(message) {
  const tc = message.tool_calls?.[0];
  if (tc?.function?.name) {
    let args = {};
    try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* 壊れたJSONは空扱い */ }
    return { id: tc.id || 'call_0', name: tc.function.name, args };
  }
  const content = typeof message.content === 'string' ? message.content : '';
  const match = content.match(/\{[\s\S]*"tool"\s*:\s*"([a-z_]+)"[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed.tool) return { id: 'call_json', name: parsed.tool, args: parsed.args || {} };
    } catch { /* JSONとして壊れていれば通常応答扱い */ }
  }
  return null;
}
