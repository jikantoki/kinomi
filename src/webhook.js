// カスタムウェブフック: 登録済み定義へイベントを発火する。
// 失敗しても例外を投げず、結果配列を返す。秘密ヘッダーはログ・結果に出さない。

const SECRET_HEADER = /authorization|api[-_]?key|token|secret|password|cookie/i;

export function renderTemplate(template, vars = {}) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const value = key.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), vars);
    return value == null ? '' : String(value);
  });
}

export function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SECRET_HEADER.test(k) ? '***' : v;
  }
  return out;
}

// 権限判定: hook単位 > ホスト単位 > 既定。denyが最優先、次にprompt。
// settings: { webhooks: { default, byName: {名前: 判定}, byHost: {ホスト: 判定} } }
// フラットな { default, byName, byHost } も受ける。hook.permission も見る。
export function decideWebhook(hook, settings) {
  const s = settings?.webhooks || settings || {};
  let host = '';
  try { host = new URL(hook.url).host; } catch { /* 不正URLはホストなし */ }
  const candidates = [
    s.byName?.[hook.name],
    host ? s.byHost?.[host] : undefined,
    hook.permission,
    s.default,
  ].filter((v) => ['allow', 'deny', 'prompt'].includes(v));
  if (candidates.includes('deny')) return { decision: 'deny', reasons: [`webhook「${hook.name}」は拒否設定`] };
  if (candidates.includes('prompt')) return { decision: 'prompt', reasons: [`webhook「${hook.name}」は確認設定`] };
  if (candidates.includes('allow')) return { decision: 'allow', reasons: [] };
  return { decision: 'prompt', reasons: [`webhook「${hook.name}」は未設定のため確認`] };
}

function sanitizeError(err, hook) {
  let msg = String(err?.message || err || '不明なエラー');
  for (const v of Object.values(hook.headers || {})) {
    if (v && String(v).length >= 4) msg = msg.split(String(v)).join('***');
  }
  return msg.slice(0, 500);
}

async function fireOne(hook, event, payload, opts) {
  const { fetchImpl, maxRetries, retryDelayMs, timeoutMs, logger } = opts;
  const vars = { event, ...payload };
  const method = (hook.method || 'POST').toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(hook.headers || {})) {
    headers[k] = renderTemplate(String(v), vars);
  }
  let body;
  if (!['GET', 'HEAD'].includes(method)) {
    body = hook.bodyTemplate
      ? renderTemplate(hook.bodyTemplate, vars)
      : JSON.stringify({ event, ...payload });
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }

  let lastError = null;
  let lastStatus = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(hook.url, { method, headers, body, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      lastStatus = res.status;
      if (res.ok) {
        logger?.(`webhook ${hook.name}: ${res.status} (attempt ${attempt})`);
        return { name: hook.name, ok: true, status: res.status, attempts: attempt };
      }
      lastError = `HTTP ${res.status}`;
      // 4xx（429除く）は再試行しても直らない
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      lastError = sanitizeError(err, hook);
    }
    if (attempt <= maxRetries && retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
    }
  }
  logger?.(`webhook ${hook.name}: 失敗 ${lastError}`);
  return { name: hook.name, ok: false, status: lastStatus, attempts: maxRetries + 1, error: lastError };
}

// hooks: [{name,url,method,headers,bodyTemplate,events,enabled,permission}]
// opts: {fetchImpl, settings, requestApproval, maxRetries=2, retryDelayMs=500, timeoutMs=10000, logger}
// settings未指定なら登録自体を同意とみなして発火する。指定時はdecideWebhookで判定し、
// promptはrequestApprovalがtrueを返した時だけ発火（無ければスキップ）。
export async function fireWebhooks(hooks, event, payload = {}, opts = {}) {
  const merged = {
    fetchImpl: opts.fetchImpl || fetch,
    maxRetries: opts.maxRetries ?? 2,
    retryDelayMs: opts.retryDelayMs ?? 500,
    timeoutMs: opts.timeoutMs ?? 10_000,
    logger: opts.logger,
  };
  const results = [];
  for (const hook of hooks || []) {
    try {
      if (hook.enabled === false) {
        results.push({ name: hook.name, ok: false, skipped: true, reason: '無効化されている' });
        continue;
      }
      const events = hook.events || [];
      if (events.length > 0 && !events.includes(event) && !events.includes('*')) {
        results.push({ name: hook.name, ok: false, skipped: true, reason: `イベント ${event} は対象外` });
        continue;
      }
      if (opts.settings) {
        const verdict = decideWebhook(hook, opts.settings);
        if (verdict.decision === 'deny') {
          results.push({ name: hook.name, ok: false, skipped: true, reason: verdict.reasons.join(' / ') });
          continue;
        }
        if (verdict.decision === 'prompt') {
          const approved = opts.requestApproval
            ? await opts.requestApproval({ hook: { name: hook.name, url: hook.url, method: hook.method || 'POST' }, event, reasons: verdict.reasons })
            : false;
          if (!approved) {
            results.push({ name: hook.name, ok: false, skipped: true, reason: '承認されなかった' });
            continue;
          }
        }
      }
      results.push(await fireOne(hook, event, payload, merged));
    } catch (err) {
      results.push({ name: hook?.name || '(不明)', ok: false, attempts: 0, error: sanitizeError(err, hook || {}) });
    }
  }
  return results;
}
