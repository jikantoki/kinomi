// Google連携（Gmail / Calendar）。OAuth2デスクトップアプリ方式（PKCE S256 + ループバック）。
// 既定スコープは読み取り専用。送信/作成スコープは任意で分離してある。
// fetchImplを注入できるのでテストに差し替え可能。依存追加なし（node:crypto / node:http / node:fs のみ）。
//
// 手続き（Google Cloud側の設定）は docs/google-setup.md を参照。

import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

export class GoogleError extends Error {
  constructor(message, { status, body, code } = {}) {
    super(message);
    this.name = 'GoogleError';
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

// --- スコープ ---
// 既定は読み取り専用。個人の定期確認（未読チェック・予定確認）はこれで足りる。
export const GOOGLE_SCOPES = {
  gmailReadonly: 'https://www.googleapis.com/auth/gmail.readonly',
  calendarReadonly: 'https://www.googleapis.com/auth/calendar.readonly',
  // 以下は任意。必要になったときだけ追加する（同意画面で追加の許可が要る）。
  gmailSend: 'https://www.googleapis.com/auth/gmail.send',
  calendarEvents: 'https://www.googleapis.com/auth/calendar.events',
  // Workspace操作（Drive全体＝非公開ファイルもアカウント権限の範囲で閲覧編集可）
  drive: 'https://www.googleapis.com/auth/drive',
  spreadsheets: 'https://www.googleapis.com/auth/spreadsheets',
  documents: 'https://www.googleapis.com/auth/documents',
  presentations: 'https://www.googleapis.com/auth/presentations',
};

// Workspace用スコープセット（既定の読み取り専用＋Drive/Sheets/Docs/Slides）
export const WORKSPACE_GOOGLE_SCOPES = [
  GOOGLE_SCOPES.gmailReadonly,
  GOOGLE_SCOPES.calendarReadonly,
  GOOGLE_SCOPES.drive,
  GOOGLE_SCOPES.spreadsheets,
  GOOGLE_SCOPES.documents,
  GOOGLE_SCOPES.presentations,
];

export const DEFAULT_GOOGLE_SCOPES = [
  GOOGLE_SCOPES.gmailReadonly,
  GOOGLE_SCOPES.calendarReadonly,
];

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';

// --- PKCE ---

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// code_verifier は43〜128文字のランダム文字列。challenge はそのSHA-256をbase64url化したもの。
export function createPkce() {
  const codeVerifier = base64url(crypto.randomBytes(48)); // 64文字
  const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function createState() {
  return base64url(crypto.randomBytes(24));
}

// --- 認可URL ---

export function buildAuthUrl({
  clientId,
  redirectUri,
  scopes = DEFAULT_GOOGLE_SCOPES,
  state,
  codeChallenge,
} = {}) {
  if (!clientId) throw new GoogleError('clientIdが必要です');
  if (!redirectUri) throw new GoogleError('redirectUriが必要です');
  if (!codeChallenge) throw new GoogleError('codeChallengeが必要です（createPkceで生成）');
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    // リフレッシュトークンを確実に受け取るため offline + consent を付ける。
    // （2回目以降の認可では prompt=consent が無いと refresh_token が返らないことがある）
    access_type: 'offline',
    prompt: 'consent',
  });
  if (state) params.set('state', state);
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

// --- トークン交換 / リフレッシュ ---

async function tokenRequest(body, fetchImpl) {
  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const detail = data?.error_description || data?.error || text.slice(0, 300);
    let hint = '';
    if (data?.error === 'invalid_grant') {
      hint = '（認可コード/リフレッシュトークンが無効です。Testing状態のまま7日過ぎると失効します。再認可するか、同意画面を「本番環境に公開」してください）';
    } else if (data?.error === 'invalid_client') {
      hint = '（クライアントID/シークレットが違います。デスクトップアプリ用のものか確認してください）';
    }
    throw new GoogleError(`Googleトークン取得エラー ${res.status}: ${detail}${hint}`,
      { status: res.status, body: data, code: data?.error });
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : null,
    scope: data.scope || '',
    tokenType: data.token_type || 'Bearer',
  };
}

export function exchangeCode({
  clientId, clientSecret, code, codeVerifier, redirectUri, fetchImpl = fetch,
} = {}) {
  if (!code) throw new GoogleError('認可コード（code）が必要です');
  if (!codeVerifier) throw new GoogleError('codeVerifierが必要です');
  return tokenRequest({
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    code,
    code_verifier: codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  }, fetchImpl);
}

export function refreshAccessToken({
  clientId, clientSecret, refreshToken, fetchImpl = fetch,
} = {}) {
  if (!refreshToken) throw new GoogleError('refreshTokenが必要です。再認可してください');
  return tokenRequest({
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }, fetchImpl);
}

// --- ループバック認可フロー ---
// 127.0.0.1 の一時ポートで待ち受け、ブラウザ認可後のリダイレクトで code を受け取る。
// openUrl(url) は呼び出し側がブラウザを開く処理（Electron shell.openExternal 等）。
// 戻り値はトークン一式。タイムアウト既定5分。
export async function authorizeWithLoopback({
  clientId,
  clientSecret,
  scopes = DEFAULT_GOOGLE_SCOPES,
  openUrl,
  fetchImpl = fetch,
  timeoutMs = 5 * 60 * 1000,
} = {}) {
  if (typeof openUrl !== 'function') {
    throw new GoogleError('openUrl（ブラウザを開く関数）が必要です');
  }
  const { codeVerifier, codeChallenge } = createPkce();
  const state = createState();

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const redirectUri = `http://127.0.0.1:${port}/`;

  try {
    const codePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new GoogleError('認可がタイムアウトしました。ブラウザで許可してから再試行してください'));
      }, timeoutMs);
      server.on('request', (req, res) => {
        const url = new URL(req.url, redirectUri);
        const code = url.searchParams.get('code');
        const returnedState = url.searchParams.get('state');
        const error = url.searchParams.get('error');
        const done = (ok, message) => {
          res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html lang="ja"><body><p>${message}</p></body></html>`);
        };
        if (error) {
          clearTimeout(timer);
          done(false, '認可が拒否されました。このタブを閉じてください。');
          reject(new GoogleError(`認可が拒否されました: ${error}`, { code: error }));
          return;
        }
        if (!code) { done(false, '認可コードがありません。'); return; }
        if (returnedState !== state) {
          clearTimeout(timer);
          done(false, 'stateが一致しません。このタブを閉じてください。');
          reject(new GoogleError('stateが一致しません（CSRFの可能性のため中断）'));
          return;
        }
        clearTimeout(timer);
        done(true, 'Kinomiへの連携が完了しました。このタブを閉じてください。');
        resolve(code);
      });
    });

    // openUrl完了前にrejectされても未処理rejectionにならないよう先にハンドラを付ける
    codePromise.catch(() => {});
    const authUrl = buildAuthUrl({ clientId, redirectUri, scopes, state, codeChallenge });
    await openUrl(authUrl);
    const code = await codePromise;
    return await exchangeCode({
      clientId, clientSecret, code, codeVerifier, redirectUri, fetchImpl,
    });
  } finally {
    server.close();
  }
}

// --- トークン保存ヘルパー ---
// 保存先は呼び出し側が決める。ファイルは0600（本人のみ読み書き）で書く。

export function saveTokens(file, tokens) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows等では無視 */ }
}

export function loadTokens(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// アクセストークンが期限切れ（60秒前倒し）ならリフレッシュして返す。
// 戻り値 { accessToken, tokens, refreshed }。tokensが更新されたら呼び出し側で保存すること。
export async function ensureAccessToken({
  clientId, clientSecret, tokens, fetchImpl = fetch, now = Date.now(),
} = {}) {
  if (!tokens) throw new GoogleError('トークンがありません。先に認可してください');
  if (tokens.accessToken && tokens.expiresAt && tokens.expiresAt - 60_000 > now) {
    return { accessToken: tokens.accessToken, tokens, refreshed: false };
  }
  const fresh = await refreshAccessToken({
    clientId, clientSecret, refreshToken: tokens.refreshToken, fetchImpl,
  });
  const merged = {
    ...tokens,
    ...fresh,
    // リフレッシュ応答には通常 refresh_token が含まれないので既存を保持する
    refreshToken: fresh.refreshToken || tokens.refreshToken,
  };
  return { accessToken: merged.accessToken, tokens: merged, refreshed: true };
}

// --- API共通 ---

async function apiRequest(url, { accessToken, fetchImpl = fetch } = {}) {
  if (!accessToken) throw new GoogleError('accessTokenが必要です');
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const apiError = data?.error;
    const reason = apiError?.errors?.[0]?.reason || apiError?.status || '';
    const message = apiError?.message || text.slice(0, 300);
    let hint = '';
    if (res.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
      hint = '（クォータ上限に達しました。少し待ってから再試行するか、確認間隔を空けてください）';
    } else if (res.status === 403 && /usageLimits|quota/i.test(`${reason} ${message}`)) {
      hint = '（APIの利用上限です。Google Cloudコンソールでクォータを確認してください）';
    } else if (res.status === 401) {
      hint = '（アクセストークンが無効/期限切れです。リフレッシュするか再認可してください）';
    } else if (res.status === 403) {
      hint = '（権限不足か、APIが有効化されていない可能性があります。docs/google-setup.mdを確認してください）';
    }
    throw new GoogleError(`Google APIエラー ${res.status}: ${message}${hint}`,
      { status: res.status, body: data, code: reason || undefined });
  }
  return data;
}

// --- Gmail ---

// メッセージID一覧。queryはGmail検索式（例: 'is:unread', 'newer_than:1d'）。
export async function listMessages({
  accessToken, query = '', maxResults = 20, fetchImpl = fetch,
} = {}) {
  const params = new URLSearchParams({ maxResults: String(maxResults) });
  if (query) params.set('q', query);
  const data = await apiRequest(`${GMAIL_API}/users/me/messages?${params}`, { accessToken, fetchImpl });
  return {
    messages: (data.messages || []).map((m) => ({ id: m.id, threadId: m.threadId })),
    resultSizeEstimate: data.resultSizeEstimate ?? null,
    nextPageToken: data.nextPageToken || null,
  };
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value || '';
}

// 件名/送信者/日時/スニペットだけを取る軽い取得（本文は取らない）。
export async function getMessageMetadata({ accessToken, id, fetchImpl = fetch } = {}) {
  if (!id) throw new GoogleError('メッセージIDが必要です');
  const params = new URLSearchParams({ format: 'metadata' });
  for (const h of ['Subject', 'From', 'Date']) params.append('metadataHeaders', h);
  const data = await apiRequest(
    `${GMAIL_API}/users/me/messages/${encodeURIComponent(id)}?${params}`,
    { accessToken, fetchImpl },
  );
  const headers = data.payload?.headers || [];
  return {
    id: data.id,
    threadId: data.threadId,
    subject: headerValue(headers, 'Subject') || '(件名なし)',
    from: headerValue(headers, 'From'),
    date: headerValue(headers, 'Date'),
    internalDate: data.internalDate ? new Date(Number(data.internalDate)).toISOString() : null,
    snippet: data.snippet || '',
    labelIds: data.labelIds || [],
    unread: (data.labelIds || []).includes('UNREAD'),
  };
}

// 未読を新しい順にメタデータ付きで返す。定期確認の主用途。
export async function searchUnread({
  accessToken, maxResults = 20, extraQuery = '', fetchImpl = fetch,
} = {}) {
  const query = ['is:unread', extraQuery].filter(Boolean).join(' ');
  const { messages, resultSizeEstimate } = await listMessages({
    accessToken, query, maxResults, fetchImpl,
  });
  const items = [];
  for (const m of messages) {
    items.push(await getMessageMetadata({ accessToken, id: m.id, fetchImpl }));
  }
  return { items, resultSizeEstimate };
}

// --- Calendar ---

function normalizeEvent(ev) {
  return {
    id: ev.id,
    summary: ev.summary || '(無題)',
    description: ev.description || '',
    location: ev.location || '',
    // 終日予定は date、時刻指定は dateTime
    start: ev.start?.dateTime || ev.start?.date || null,
    end: ev.end?.dateTime || ev.end?.date || null,
    allDay: Boolean(ev.start?.date && !ev.start?.dateTime),
    htmlLink: ev.htmlLink || '',
    status: ev.status || '',
  };
}

export async function listUpcomingEvents({
  accessToken,
  calendarId = 'primary',
  hoursAhead = 24,
  maxResults = 50,
  timeMin = new Date(),
  fetchImpl = fetch,
} = {}) {
  const min = timeMin instanceof Date ? timeMin : new Date(timeMin);
  const max = new Date(min.getTime() + hoursAhead * 3600 * 1000);
  const params = new URLSearchParams({
    timeMin: min.toISOString(),
    timeMax: max.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: String(maxResults),
  });
  const data = await apiRequest(
    `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${params}`,
    { accessToken, fetchImpl },
  );
  return (data.items || []).map(normalizeEvent);
}

// 今日の予定（ローカル日付の0時〜24時）。
export async function listTodayEvents({
  accessToken, calendarId = 'primary', now = new Date(), fetchImpl = fetch,
} = {}) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // 既に終わった予定も含めて今日分を見たいので、timeMinは今日の0時から
  const params = new URLSearchParams({
    timeMin: start.toISOString(),
    timeMax: new Date(start.getTime() + 24 * 3600 * 1000).toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100',
  });
  const data = await apiRequest(
    `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${params}`,
    { accessToken, fetchImpl },
  );
  return (data.items || []).map(normalizeEvent);
}
