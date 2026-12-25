// Kinomi 接続先サーバーの登録簿（レジストリ）の純粋ロジック（Web / Android 共通）。
//
// src/servers.js（Electron / CLI 側）と同じ API・同じデータ形・同じ意味論を、
// ブラウザでも使える形で持つ。Capacitor / Android は web 共通 UI
// （android/capacitor.config.json の webDir は ../web）なので、
// ここを直せばブラウザ版と Android 版の両方に効く。
//
// データ形:
//   Registry = { servers: Server[], activeServerId: string }
//   Server   = { id, name, url, token, deviceId, username }
// - すべての関数は純粋関数で、入力（registry / raw / legacy）を破壊しない。
// - 登録簿は常に1件以上ある。空なら既定候補（Kinomi / DEFAULT_SERVER_URL）を
//   1件入れて active にする。最後の1件を削除した場合も既定候補に戻す。
// - トークン等のセッション情報はサーバー毎に保持し、他サーバーへ漏らさない。
//   URLを変更したサーバーのセッションは、旧サーバーのトークンを新URLへ
//   送らないようクリアする。
// Node テストからは ESM import でき、ブラウザでは window.KinomiServers でも公開する。

export const DEFAULT_SERVER_URL = 'https://kinomi.enoki.xyz';
export const DEFAULT_SERVER_NAME = 'Kinomi';

// サーバーURLを検証・正規化する。
// http/https のみ許可し、末尾スラッシュとクエリ/ハッシュを取り除く。
// 認証情報を含むURL（user:pass@host）は秘密漏えい防止のため拒否する。
// 不正な場合は Error を投げる。
export function normalizeServerUrl(url) {
  const value = String(url ?? '').trim();
  if (!value) throw new Error('サーバーURLが未設定です');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`サーバーURLが不正です: ${value}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`サーバーURLは http/https のみ対応です: ${value}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('サーバーURLに認証情報を含めることはできません');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function str(value) {
  return value === null || value === undefined ? '' : String(value);
}

// URLから決定的なIDを作る（同じURLなら常に同じID。再登録時のキャッシュ等が安定する）。
function serverIdForUrl(url) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `server-${hash.toString(36)}`;
}

function uniqueId(baseId, servers) {
  if (!servers.some((s) => s.id === baseId)) return baseId;
  let n = 2;
  while (servers.some((s) => s.id === `${baseId}-${n}`)) n += 1;
  return `${baseId}-${n}`;
}

function defaultServer() {
  return {
    id: serverIdForUrl(DEFAULT_SERVER_URL),
    name: DEFAULT_SERVER_NAME,
    url: DEFAULT_SERVER_URL,
    token: '',
    deviceId: '',
    username: '',
  };
}

function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

// 1件分を正規化する。URLが不正なら null（登録簿の正規化では読み飛ばす）。
function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let url;
  try {
    url = normalizeServerUrl(raw.url ?? raw.serverUrl ?? raw.baseUrl);
  } catch {
    return null;
  }
  return {
    id: str(raw.id).trim(),
    name: str(raw.name).trim() || hostnameOf(url),
    url,
    token: str(raw.token),
    deviceId: str(raw.deviceId),
    username: str(raw.username),
  };
}

// 同一URLの重複を統合する。空でないセッション情報を優先して残す。
function mergeEntry(existing, incoming) {
  return {
    ...existing,
    name: incoming.name && incoming.name !== hostnameOf(incoming.url)
      ? incoming.name
      : existing.name,
    token: incoming.token || existing.token,
    deviceId: incoming.deviceId || existing.deviceId,
    username: incoming.username || existing.username,
  };
}

// 登録簿を正規化する。
// - raw が空（null/未設定/servers空）なら既定候補を1件入れて active にする。
//   raw は JSON 文字列でもよい（localStorage の生値対策。src版との差分はここだけ）。
// - legacy { url, token, deviceId, username }（旧単一サーバー設定）があれば
//   登録済みとして引き継ぐ。既定候補や既存登録とURLが重複する場合は統合し、
//   トークンを保持する。raw が空で legacy がある場合は legacy を active にする
//   （それまで使っていたサーバーを優先する）。
// - 不正なURLの登録は読み飛ばし、同一URLは重複させない。
// - activeServerId が不正なら先頭を active にする。
export function normalizeServerRegistry(raw, legacy = {}) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  const rawServers = Array.isArray(parsed) ? parsed : parsed?.servers;
  const servers = [];
  const byUrl = new Map();
  const push = (entry) => {
    const existing = byUrl.get(entry.url);
    if (existing) {
      const merged = mergeEntry(existing, entry);
      servers[servers.indexOf(existing)] = merged;
      byUrl.set(entry.url, merged);
      return merged;
    }
    const withId = {
      ...entry,
      id: entry.id && !servers.some((s) => s.id === entry.id)
        ? entry.id
        : uniqueId(serverIdForUrl(entry.url), servers),
    };
    servers.push(withId);
    byUrl.set(entry.url, withId);
    return withId;
  };

  for (const item of Array.isArray(rawServers) ? rawServers : []) {
    const entry = normalizeEntry(item);
    if (entry) push(entry);
  }

  const hadRegistered = servers.length > 0;
  const legacyEntry = legacy && typeof legacy === 'object'
    ? normalizeEntry({
      name: legacy.name,
      url: legacy.url ?? legacy.serverUrl ?? legacy.baseUrl,
      token: legacy.token,
      deviceId: legacy.deviceId,
      username: legacy.username,
    })
    : null;

  let activeServerId = str(Array.isArray(parsed) ? '' : parsed?.activeServerId).trim();

  if (!hadRegistered && legacyEntry) {
    // 旧設定の引き継ぎ: legacy を先頭・active にし、既定候補も候補として残す
    // （legacy が既定URLなら統合されて1件になる）。
    const merged = push(legacyEntry);
    push(defaultServer());
    activeServerId = merged.id;
  } else {
    if (legacyEntry) push(legacyEntry);
    if (servers.length === 0) push(defaultServer());
  }

  if (!servers.some((s) => s.id === activeServerId)) {
    activeServerId = servers[0].id;
  }
  return { servers, activeServerId };
}

// 現在選択中のサーバーを返す（登録簿は常に1件以上あるため必ず返る）。
export function activeServer(registry) {
  const normalized = normalizeServerRegistry(registry);
  return normalized.servers.find((s) => s.id === normalized.activeServerId)
    || normalized.servers[0];
}

// サーバーを追加して active にする。
// 同一URLが既にあれば重複させず、既存を更新（名前が指定されれば変更）して
// active 化する。セッション情報は保持する。
export function addServer(registry, { name, url } = {}) {
  const normalizedUrl = normalizeServerUrl(url);
  const current = normalizeServerRegistry(registry);
  const existing = current.servers.find((s) => s.url === normalizedUrl);
  if (existing) {
    const servers = current.servers.map((s) => (s.id === existing.id
      ? { ...s, name: str(name).trim() || s.name }
      : s));
    return { servers, activeServerId: existing.id };
  }
  const entry = {
    id: uniqueId(serverIdForUrl(normalizedUrl), current.servers),
    name: str(name).trim() || hostnameOf(normalizedUrl),
    url: normalizedUrl,
    token: '',
    deviceId: '',
    username: '',
  };
  return { servers: [...current.servers, entry], activeServerId: entry.id };
}

// サーバーの名前/URLを編集する。未知のIDや、他サーバーとURLが重複する
// 変更は Error。URLが変わる場合はセッション（token/deviceId/username）を
// クリアする（旧サーバーのトークンを新URLへ送らないため）。
export function updateServer(registry, id, { name, url } = {}) {
  const current = normalizeServerRegistry(registry);
  const target = current.servers.find((s) => s.id === id);
  if (!target) throw new Error(`サーバーが見つかりません: ${id}`);
  const nextUrl = url === undefined ? target.url : normalizeServerUrl(url);
  if (nextUrl !== target.url && current.servers.some((s) => s.id !== id && s.url === nextUrl)) {
    throw new Error('同じURLのサーバーが既に登録されています');
  }
  const urlChanged = nextUrl !== target.url;
  const servers = current.servers.map((s) => {
    if (s.id !== id) return s;
    return {
      ...s,
      name: name === undefined ? s.name : (str(name).trim() || hostnameOf(nextUrl)),
      url: nextUrl,
      ...(urlChanged ? { token: '', deviceId: '', username: '' } : {}),
    };
  });
  return { servers, activeServerId: current.activeServerId };
}

// サーバーを削除する。active が消えたら先頭へ切り替える。
// 最後の1件を削除した場合は既定候補に戻す（空にはしない）。未知のIDは Error。
export function removeServer(registry, id) {
  const current = normalizeServerRegistry(registry);
  if (!current.servers.some((s) => s.id === id)) {
    throw new Error(`サーバーが見つかりません: ${id}`);
  }
  const servers = current.servers.filter((s) => s.id !== id);
  if (servers.length === 0) return normalizeServerRegistry(null);
  const activeServerId = servers.some((s) => s.id === current.activeServerId)
    ? current.activeServerId
    : servers[0].id;
  return { servers, activeServerId };
}

// 使用するサーバーを切り替える。未知のIDは Error。
export function selectServer(registry, id) {
  const current = normalizeServerRegistry(registry);
  if (!current.servers.some((s) => s.id === id)) {
    throw new Error(`サーバーが見つかりません: ${id}`);
  }
  return { servers: current.servers, activeServerId: id };
}

// 指定サーバーのセッション情報だけを更新する（他サーバーには漏れない）。
// undefined の項目は現在値を保持し、null/空文字はクリアとして扱う
// （ログアウト時は token:'' 等を渡す）。未知のIDは Error。
export function setServerSession(registry, id, { token, deviceId, username } = {}) {
  const current = normalizeServerRegistry(registry);
  if (!current.servers.some((s) => s.id === id)) {
    throw new Error(`サーバーが見つかりません: ${id}`);
  }
  const servers = current.servers.map((s) => {
    if (s.id !== id) return s;
    return {
      ...s,
      token: token === undefined ? s.token : str(token),
      deviceId: deviceId === undefined ? s.deviceId : str(deviceId),
      username: username === undefined ? s.username : str(username),
    };
  });
  return { servers, activeServerId: current.activeServerId };
}

if (typeof window !== 'undefined') {
  window.KinomiServers = {
    DEFAULT_SERVER_URL,
    DEFAULT_SERVER_NAME,
    normalizeServerUrl,
    normalizeServerRegistry,
    addServer,
    updateServer,
    removeServer,
    selectServer,
    activeServer,
    setServerSession,
  };
}
