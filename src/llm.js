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
  // 前置き・会話文・コードフェンスが付いていても、最初の妥当な
  // {"tool": ...} オブジェクトを抽出する。
  for (const candidate of extractJsonObjects(content)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.tool === 'string' && parsed.tool) {
        return { id: 'call_json', name: parsed.tool, args: parsed.args || {} };
      }
    } catch { /* 次の候補へ */ }
  }
  return null;
}

// 文字列リテラル内の波括弧・エスケープを誤認しない簡易スキャナで、
// 本文中のトップレベルJSONオブジェクト候補を出現順に返す。
export function extractJsonObjects(text) {
  const out = [];
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < s.length; j += 1) {
      const ch = s[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(s.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}
