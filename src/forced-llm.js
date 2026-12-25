// Kinomi v0.29: admin強制LLM設定の取得と適用判定。
//
// サーバーAPI: GET {server.url}/api/me/llm-settings
//   - トークンがあれば Bearer 認証で取得する。
//   - トークンが無くても取得を試みる（admin設定 allowGuestUse=true の
//     サーバーでは未認証でも取得できる。false なら 401 で失敗し、
//     キャッシュ／ローカル設定へフォールバックする）。
//   - 応答は { forced, llm: { baseUrl, apiKey, model } } を基本とし、
//     フラット形式や { data: ... } ラップ、snake_case も読めるようにする。
//
// apiKey はエラー文・notice に絶対に含めない。強制LLMの apiKey が空の場合は
// ローカルの apiKey を流用しない（別エンドポイントへの秘密漏えい防止）。

import fs from 'node:fs';
import path from 'node:path';
import { normalizeServerUrl } from './servers.js';

function str(value) {
  return value === null || value === undefined ? '' : String(value);
}

// 応答ペイロード中の apiKey らしき値を集める（エラー文からの除去用）。
function collectSecrets(value, out = new Set(), depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return out;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string' && v && /api_?key|secret|token|password/i.test(key)) {
      out.add(v);
    } else if (v && typeof v === 'object') {
      collectSecrets(v, out, depth + 1);
    }
  }
  return out;
}

function scrub(text, secrets) {
  let result = str(text);
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join('[秘匿]');
  }
  return result;
}

function unwrap(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && payload.data && typeof payload.data === 'object'
      && !('forced' in payload) && !('llm' in payload) && !('baseUrl' in payload)) {
    return payload.data;
  }
  return payload;
}

/** 強制LLM設定ペイロードを { forced, llm } へ正規化する。 */
export function normalizeForcedLlmSettings(payload) {
  const root = unwrap(payload) || {};
  const nested = (root.llm && typeof root.llm === 'object' && root.llm)
    || (root.settings && typeof root.settings === 'object' && root.settings)
    || (root.forcedLlm && typeof root.forcedLlm === 'object' && root.forcedLlm)
    || root;
  const forcedRaw = root.forced ?? root.enabled ?? root.force ?? root.isForced
    ?? nested.forced ?? nested.enabled;
  const llm = {
    baseUrl: str(nested.baseUrl ?? nested.base_url ?? nested.url ?? nested.endpoint).trim(),
    apiKey: str(nested.apiKey ?? nested.api_key ?? nested.key),
    model: str(nested.model).trim(),
  };
  const forced = forcedRaw === true || forcedRaw === 'true' || forcedRaw === 1;
  // 呼び出し側がどちらの形でも読めるよう、フラットとネストの両方を返す。
  return { forced, enabled: forced, ...llm, llm };
}

/**
 * サーバーから強制LLM設定を取得する。失敗時は Error を投げる
 * （apiKey はエラー文に含めない）。トークンが無ければ未認証で試みる。
 */
export async function fetchForcedLlmSettings({ server, fetchImpl = globalThis.fetch, timeoutMs = 0 } = {}) {
  if (!server || typeof server !== 'object') {
    throw new Error('サーバーが未設定です');
  }
  const root = normalizeServerUrl(server.url);
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetchが利用できません。fetchImplを注入してください');
  }
  const token = str(server.token);
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    const init = { method: 'GET', headers };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined'
        && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    response = await fetchImpl(`${root}/api/me/llm-settings`, init);
  } catch (err) {
    throw new Error(scrub(
      `強制LLM設定を取得できません (${root}): ${err?.message || err}`,
      new Set(token ? [token] : []),
    ));
  }

  let payload = null;
  if (typeof response?.text === 'function') {
    const text = await response.text().catch(() => '');
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
  } else if (typeof response?.json === 'function') {
    payload = await response.json().catch(() => null);
  }

  const ok = response?.ok ?? (response?.status >= 200 && response?.status < 300);
  if (!ok) {
    const secrets = collectSecrets(payload);
    if (token) secrets.add(token);
    const detail = (payload && typeof payload === 'object'
      && (payload.error || payload.message)) || response?.statusText || '不明なエラー';
    throw new Error(scrub(
      `強制LLM設定の取得に失敗しました (${response?.status ?? '不明'}): ${detail}`,
      secrets,
    ));
  }
  return normalizeForcedLlmSettings(payload);
}

function normalizeLocalLlm(localLlm) {
  return {
    ...(localLlm && typeof localLlm === 'object' ? localLlm : {}),
    baseUrl: str(localLlm?.baseUrl),
    apiKey: str(localLlm?.apiKey),
    model: str(localLlm?.model),
  };
}

function isCompleteLlm(llm) {
  return Boolean(llm && str(llm.baseUrl).trim() && str(llm.model).trim());
}

// cache 引数は単一エントリでも { entries: { [serverId]: entry } } でもよい。
function cacheEntryFor(cache, server) {
  if (!cache || typeof cache !== 'object' || !server) return null;
  const entry = cache.entries && typeof cache.entries === 'object'
    ? cache.entries[server.id]
    : cache;
  if (!entry || typeof entry !== 'object') return null;
  if (str(entry.serverId) !== str(server.id)) return null;
  let entryUrl;
  let serverUrl;
  try {
    entryUrl = normalizeServerUrl(entry.url);
    serverUrl = normalizeServerUrl(server.url);
  } catch {
    return null;
  }
  if (entryUrl !== serverUrl) return null;
  if (!isCompleteLlm(entry.llm)) return null;
  return entry;
}

function forcedResult(llm, source, notice) {
  return {
    // 強制設定はローカルと混ぜない（apiKeyの流用防止）。
    llm: { baseUrl: str(llm.baseUrl).trim(), apiKey: str(llm.apiKey), model: str(llm.model).trim() },
    source,
    forced: true,
    notice,
  };
}

/**
 * 実効LLM設定を決める。
 * 戻り値: { llm, source: 'forced'|'cache'|'local', forced, notice }
 * - 強制有効かつ baseUrl/model が揃えばローカル（CLI引数含む）を上書きし、
 *   saveCache へ { serverId, url, fetchedAt, llm } を渡す。
 * - 強制無効・不完全ならローカル設定。
 * - 取得失敗時（未認証401含む）は、serverId と url が一致するキャッシュが
 *   あればそれを使い、無ければローカル設定＋notice。
 * - サーバー未設定なら取得を試みずローカル設定。
 */
export async function resolveEffectiveLlm({
  localLlm,
  server,
  fetchImpl = globalThis.fetch,
  cache = null,
  saveCache = null,
  timeoutMs = 0,
  now = () => new Date(),
} = {}) {
  const local = normalizeLocalLlm(localLlm);
  if (!server || !str(server.url).trim()) {
    return { llm: local, source: 'local', forced: false, notice: '' };
  }

  let settings;
  try {
    settings = await fetchForcedLlmSettings({ server, fetchImpl, timeoutMs });
  } catch (err) {
    const entry = cacheEntryFor(cache, server);
    if (entry) {
      return forcedResult(entry.llm, 'cache',
        'サーバーから強制LLM設定を取得できないため、キャッシュした強制LLM設定を使用します');
    }
    return {
      llm: local,
      source: 'local',
      forced: false,
      notice: `強制LLM設定を取得できませんでした。ローカル設定を使用します（${err.message}）`,
    };
  }

  if (!settings.forced) {
    return { llm: local, source: 'local', forced: false, notice: '' };
  }
  if (!isCompleteLlm(settings.llm)) {
    return {
      llm: local,
      source: 'local',
      forced: false,
      notice: '管理者による強制LLM設定が不完全なため、ローカル設定を使用します',
    };
  }

  let notice = `管理者による強制LLM設定を適用しました（モデル: ${settings.llm.model}）`;
  if (typeof saveCache === 'function') {
    try {
      await saveCache({
        serverId: str(server.id),
        url: normalizeServerUrl(server.url),
        fetchedAt: now().toISOString(),
        llm: { ...settings.llm },
      });
    } catch {
      // キャッシュ保存の失敗で実行を止めない。
      notice += '（キャッシュ保存に失敗しました）';
    }
  }
  return forcedResult(settings.llm, 'forced', notice);
}

/** 強制LLMキャッシュを読む。無い/壊れている場合は空の entries を返す。 */
export function readForcedLlmCache(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && raw.entries
        && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
      return { entries: { ...raw.entries } };
    }
  } catch { /* 無い/壊れている場合は空として扱う */ }
  return { entries: {} };
}

/**
 * 強制LLMキャッシュへ1件保存する（{ entries: { [serverId]: entry } } 形式）。
 * apiKey を含むため、可能な環境ではファイル権限を 0600 にする。
 */
export function writeForcedLlmCache(file, entry) {
  if (!entry || !str(entry.serverId)) {
    throw new Error('キャッシュエントリに serverId が必要です');
  }
  const cache = readForcedLlmCache(file);
  cache.entries[str(entry.serverId)] = entry;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cache, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows等では無視する */ }
  return cache;
}
