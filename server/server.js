// Kinomi アカウントサーバー (v0.4、静的Web配信はv0.16)
// 薄い中継サーバー: アカウント / デバイス登録 / 指示・承認の中継 / ノウハウ共有。
// あわせて web/ (紹介ページ・チャットページ) を静的配信する (SERVE_WEB=false で無効化)。
// ハーネス本体やLLM推論はここでは動かさない。依存なし (Node標準のみ)。
// データは DATA_DIR/kinomi.db (node:sqlite, WAL) に保存する (v0.25)。
// node:sqlite が使えない環境では従来の db.json にフォールバックする (server/db.js)。
// 肥大化対策としてサイズ上限・保持期限・使用量APIを持つ。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sendPushToSubscriptions, isVapidConfigured, generateVapidKeys } from './push.js';
import { createStore, SYNC_KINDS, stripSecretKeys } from './db.js';

const scrypt = promisify(crypto.scrypt);

const DAY_MS = 24 * 60 * 60 * 1000;
const CHAT_HISTORY_MAX_ITEMS = 200; // chats同期で保持する最新件数（肥大防止）

function envInt(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function envBool(name, fallback) {
  const v = (process.env[name] ?? '').toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

export function defaultOptions() {
  return {
    port: envInt('PORT', 28787),
    dataDir: process.env.DATA_DIR || path.join(process.cwd(), 'data'),
    allowSignup: envBool('ALLOW_SIGNUP', true),
    // 未ログイン (ゲスト) 使用の許可。既定は無効で、admin画面から有効化する
    allowGuestUse: false,
    maxBodyBytes: envInt('MAX_BODY_BYTES', 256 * 1024),
    relayRetentionDays: envInt('RELAY_RETENTION_DAYS', 7),
    relayMaxPayloadBytes: envInt('RELAY_MAX_PAYLOAD_BYTES', 10 * 1024 * 1024),
    relayMaxPerAccount: envInt('RELAY_MAX_PER_ACCOUNT', 1000),
    knowhowMaxItemBytes: envInt('KNOWHOW_MAX_ITEM_BYTES', 32 * 1024),
    knowhowMaxTotalBytes: envInt('KNOWHOW_MAX_TOTAL_BYTES', 10 * 1024 * 1024),
    libraryMaxItemBytes: envInt('LIBRARY_MAX_ITEM_BYTES', 64 * 1024),
    libraryMaxPerUser: envInt('LIBRARY_MAX_PER_USER', 200),
    sessionTtlDays: envInt('SESSION_TTL_DAYS', 30),
    // 保存層: auto (SQLite、不可ならJSON) | sqlite | json
    dbBackend: process.env.KINOMI_DB_BACKEND || 'auto',
    // ユーザー毎同期データ (reminders/schedules/memory/settings) の1件あたり上限
    syncMaxBytes: envInt('SYNC_MAX_BYTES', 1024 * 1024),
    serveWeb: envBool('SERVE_WEB', true),
    webDir: process.env.WEB_DIR || '',
    adminUsername: process.env.ADMIN_USERNAME || '',
    // admin強制LLM設定 (v0.29)。通常はadmin画面から db.settings に保存する
    llmForceEnabled: false,
    llmBaseUrl: '',
    llmModel: '',
    llmApiKey: '',
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    // Web Push (v0.18)。鍵未設定ならプッシュ送信は明示的に失敗する
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:kinomi@localhost',
    // テスト注入用 (通常は未指定でグローバルfetch)
    pushFetchImpl: null,
    llmFetchImpl: null,
  };
}

// ---------- ストア ----------
// 保存層は server/db.js (SQLite / JSONフォールバック)。db オブジェクトの形は従来どおり。

// ---------- 認証まわり ----------

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored).split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64');
  const expected = Buffer.from(parts[2], 'base64');
  const key = await scrypt(password, salt, expected.length);
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function contentHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function newId() {
  return crypto.randomUUID();
}

// ---------- HTTPヘルパー ----------

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(body);
}

function readJsonBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(new HttpError(413, 'body_too_large', `リクエストボディが上限 (${maxBodyBytes} bytes) を超えています`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'invalid_json', 'JSONとして読めません'));
      }
    });
    req.on('error', reject);
  });
}

function publicUser(user) {
  return { id: user.id, username: user.username, role: user.role || 'normal', createdAt: user.createdAt };
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    role: device.role,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    // 中継ポーリング等で直近90秒以内に接触があればオンライン扱い
    online: Boolean(device.lastSeenAt && Date.now() - device.lastSeenAt < 90 * 1000),
  };
}

function publicKnowhow(item) {
  return {
    id: item.id,
    title: item.title,
    body: item.body,
    tags: item.tags,
    size: item.size,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

const LIBRARY_TYPES = ['skill', 'pipeline', 'macro'];
const MACRO_STEP_TYPES = ['command', 'tool', 'wait', 'gui'];

function publicLibrary(item, ownerUsername) {
  return {
    id: item.id,
    type: item.type,
    name: item.name,
    description: item.description,
    content: item.content,
    size: item.size,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(ownerUsername !== undefined
      ? { ownerId: item.userId, ownerUsername }
      : {}),
  };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ライブラリ項目の検証。問題があれば HttpError(400) を投げる。
function validateLibraryItem({ type, name, description, content }) {
  if (!LIBRARY_TYPES.includes(type)) {
    throw new HttpError(400, 'invalid', `type は ${LIBRARY_TYPES.join(' / ')} のいずれかです`);
  }
  if (!String(name ?? '').trim()) {
    throw new HttpError(400, 'invalid', 'name が必要です');
  }
  if (description !== undefined && typeof description !== 'string') {
    throw new HttpError(400, 'invalid', 'description は文字列で指定してください');
  }
  if (!isPlainObject(content)) {
    throw new HttpError(400, 'invalid', 'content はJSONオブジェクトで指定してください');
  }
  if (type === 'skill') {
    if (!String(content.prompt ?? '').trim()) {
      throw new HttpError(400, 'invalid', 'skill の content.prompt が必要です');
    }
    if (content.tools !== undefined && !Array.isArray(content.tools)) {
      throw new HttpError(400, 'invalid', 'skill の content.tools は配列で指定してください');
    }
  } else if (type === 'pipeline') {
    if (!Array.isArray(content.steps) || content.steps.length === 0) {
      throw new HttpError(400, 'invalid', 'pipeline の content.steps（1件以上の配列）が必要です');
    }
    content.steps.forEach((step, i) => {
      if (!isPlainObject(step)
        || ![step.instruction, step.macroName, step.skillName]
          .some((v) => typeof v === 'string' && v.trim())) {
        throw new HttpError(400, 'invalid',
          `pipeline の steps[${i}] には instruction / macroName / skillName のいずれかが必要です`);
      }
    });
  } else if (type === 'macro') {
    // src/macro.js 形式: { params, steps }
    if (content.params !== undefined && !Array.isArray(content.params)) {
      throw new HttpError(400, 'invalid', 'macro の content.params は配列で指定してください');
    }
    if (!Array.isArray(content.steps) || content.steps.length === 0) {
      throw new HttpError(400, 'invalid', 'macro の content.steps（1件以上の配列）が必要です');
    }
    content.steps.forEach((step, i) => {
      if (!isPlainObject(step) || !MACRO_STEP_TYPES.includes(step.type)) {
        throw new HttpError(400, 'invalid',
          `macro の steps[${i}].type は ${MACRO_STEP_TYPES.join(' / ')} のいずれかです`);
      }
    });
  }
}


// ---------- 通知設定 / Web Push (v0.18) ----------

const NOTIFY_CHANNELS = ['push', 'email', 'webhook', 'alarm'];

function defaultNotifySettings() {
  return { push: true, email: false, webhook: true, alarm: true, emailAddress: '' };
}

function publicNotifySettings(stored) {
  return { ...defaultNotifySettings(), ...(stored?.settings || {}) };
}

function validateNotifySettings(input) {
  if (!isPlainObject(input)) {
    throw new HttpError(400, 'invalid', '通知設定はJSONオブジェクトで指定してください');
  }
  const out = {};
  for (const key of NOTIFY_CHANNELS) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') {
        throw new HttpError(400, 'invalid', `${key} は真偽値で指定してください`);
      }
      out[key] = input[key];
    }
  }
  if (input.emailAddress !== undefined) {
    if (typeof input.emailAddress !== 'string') {
      throw new HttpError(400, 'invalid', 'emailAddress は文字列で指定してください');
    }
    out.emailAddress = input.emailAddress.trim();
  }
  const merged = { ...defaultNotifySettings(), ...out };
  if (merged.emailAddress
    && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(merged.emailAddress)) {
    throw new HttpError(400, 'invalid', 'emailAddress の形式が不正です');
  }
  if (merged.email && !merged.emailAddress) {
    throw new HttpError(400, 'invalid', 'メール通知を有効にする場合は emailAddress が必要です');
  }
  return out;
}

// ---------- ユーザー毎の回答言語 (v0.19) ----------

const ANSWER_LANGUAGES = ['ja', 'en', 'zh', 'ko', 'auto'];
const DEFAULT_ANSWER_LANGUAGE = 'ja';
// 日本語の口調 (v0.24)。回答言語が日本語のときのみ適用。
// コード内コメント・コミットメッセージは口調に関わらず標準日本語。
const JAPANESE_TONES = ['keigo', 'tame', 'kansai'];
const DEFAULT_JAPANESE_TONE = 'keigo';

function validateAnswerLanguage(input) {
  const language = isPlainObject(input) ? input.language : input;
  if (typeof language !== 'string' || !ANSWER_LANGUAGES.includes(language)) {
    throw new HttpError(400, 'invalid',
      `language は ${ANSWER_LANGUAGES.join(' / ')} のいずれかで指定してください`);
  }
  return language;
}

function validateJapaneseTone(input) {
  const tone = isPlainObject(input) ? input.japaneseTone : input;
  if (typeof tone !== 'string' || !JAPANESE_TONES.includes(tone)) {
    throw new HttpError(400, 'invalid',
      `japaneseTone は ${JAPANESE_TONES.join(' / ')} のいずれかで指定してください`);
  }
  return tone;
}

function publicAnswerLanguage(stored) {
  return ANSWER_LANGUAGES.includes(stored?.language)
    ? stored.language : DEFAULT_ANSWER_LANGUAGE;
}

function publicJapaneseTone(stored) {
  return JAPANESE_TONES.includes(stored?.japaneseTone)
    ? stored.japaneseTone : DEFAULT_JAPANESE_TONE;
}

function publicLanguageSettings(stored) {
  return {
    language: publicAnswerLanguage(stored),
    japaneseTone: publicJapaneseTone(stored),
  };
}

// ---------- 週次トークン使用量 (v0.21) ----------
// 週は月曜00:00 UTC開始。週キーはISO週番号で YYYY-Www。
// 上限の既定は無限 (null)。超過しても記録は拒否せず exceeded:true を返す
// (実行を止めるかどうかはクライアント側の判断)。

const TOKEN_USAGE_KEEP_WEEKS = 12;

export function tokenWeekInfo(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  // 月曜始まり: getUTCDay() 日=0..土=6 -> 月曜からの日数
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  const weekStart = new Date(d.getTime() - sinceMonday * DAY_MS);
  // ISO週番号: その週の木曜が属する年・週
  const thursday = new Date(weekStart.getTime() + 3 * DAY_MS);
  const isoYear = thursday.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / (7 * DAY_MS)) + 1;
  return {
    week: `${isoYear}-W${String(week).padStart(2, '0')}`,
    weekStart: weekStart.getTime(),
    weekEnd: weekStart.getTime() + 7 * DAY_MS,
  };
}

function emptyTokenCounts() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 };
}

function publicTokenCounts(record) {
  if (!record) return emptyTokenCounts();
  return {
    promptTokens: record.promptTokens || 0,
    completionTokens: record.completionTokens || 0,
    totalTokens: record.totalTokens || 0,
    requests: record.requests || 0,
  };
}

function validateTokenCount(value, name) {
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'invalid', `${name} は0以上の整数で指定してください`);
  }
  return value;
}

function validateWeeklyTokenLimit(value) {
  if (value === null) return null; // 無限
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'invalid',
      'weeklyTokenLimit は0以上の整数か、無制限を表す null で指定してください');
  }
  return value;
}

// ---------- admin強制LLM設定 (v0.29) ----------
// adminが有効化すると全ユーザーのLLM接続先をこの設定に固定する。
// llmApiKey は write-only: admin向け応答には値自体を絶対に含めない。

const LLM_MODEL_MAX_LENGTH = 200;
const LLM_API_KEY_MAX_LENGTH = 4096;

// 空文字は許容する。http/https URLのみ受け付け、末尾スラッシュを除いて正規化する。
function normalizeLlmBaseUrl(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid', 'llmBaseUrl は文字列で指定してください');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'invalid', 'llmBaseUrl は http:// または https:// で始まるURLで指定してください');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'invalid', 'llmBaseUrl は http:// または https:// で始まるURLで指定してください');
  }
  return trimmed.replace(/\/+$/, '');
}

function validateLlmModel(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid', 'llmModel は文字列で指定してください');
  }
  const trimmed = value.trim();
  if (trimmed.length > LLM_MODEL_MAX_LENGTH) {
    throw new HttpError(400, 'invalid',
      `llmModel は${LLM_MODEL_MAX_LENGTH}文字以内で指定してください`);
  }
  return trimmed;
}

// PushSubscription の検証。endpointはhttps必須 (localhostのみhttp可)。
function validatePushSubscription(body) {
  const endpoint = String(body?.endpoint ?? '').trim();
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'invalid', 'endpoint はURLで指定してください');
  }
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
    throw new HttpError(400, 'invalid', 'endpoint は https URL で指定してください');
  }
  const p256dh = String(body?.keys?.p256dh ?? '');
  const auth = String(body?.keys?.auth ?? '');
  const p256dhBuf = Buffer.from(p256dh, 'base64url');
  const authBuf = Buffer.from(auth, 'base64url');
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
    throw new HttpError(400, 'invalid', 'keys.p256dh は65バイト非圧縮P-256公開鍵 (base64url) が必要です');
  }
  if (authBuf.length < 16) {
    throw new HttpError(400, 'invalid', 'keys.auth は16バイト以上 (base64url) が必要です');
  }
  return { endpoint, keys: { p256dh, auth } };
}

function publicPushSubscription(sub) {
  // endpoint全体は返さず、識別用のホストと末尾だけ返す
  let host = '';
  try { host = new URL(sub.endpoint).host; } catch { /* 保存済みは検証済み */ }
  return {
    id: sub.id,
    endpointHost: host,
    endpointTail: sub.endpoint.slice(-12),
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
  };
}

// ---------- 静的Web配信 (web/) ----------

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// web/ の場所を解決する。明示指定 (WEB_DIR / options.webDir) が最優先。
// Dockerイメージ内は server.js と同階層の web/、リポジトリ内は ../web。
function resolveWebDir(explicit) {
  if (explicit) return path.resolve(explicit);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'web'),
    path.join(here, '..', 'web'),
    path.join(process.cwd(), 'web'),
  ];
  return candidates.find((dir) => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  }) || candidates[1];
}

// GET/HEAD の静的配信。配信したら true、対象外なら false (呼び出し側で404)。
// パストラバーサル・シンボリックリンク経由の web/ 外参照は 403。
function serveStatic(req, res, pathname, webRoot) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'invalid_path', 'パスを解釈できません');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    throw new HttpError(403, 'forbidden', 'そのパスは配信できません');
  }
  const root = path.resolve(webRoot);
  let filePath = path.resolve(root, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    throw new HttpError(403, 'forbidden', 'そのパスは配信できません');
  }
  let stat;
  let b64Data = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    // バイナリ資産は .b64 テキストとしてリポジトリに置く運用に対応
    try {
      const b64Path = `${filePath}.b64`;
      stat = fs.statSync(b64Path);
      b64Data = Buffer.from(fs.readFileSync(b64Path, 'utf8'), 'base64');
      stat = { size: b64Data.length, mtimeMs: stat.mtimeMs, mtime: stat.mtime, isDirectory: () => false, isFile: () => true };
    } catch {
      return false;
    }
  }
  if (stat.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    try {
      stat = fs.statSync(filePath);
    } catch {
      return false;
    }
  }
  if (!stat.isFile()) return false;
  // シンボリックリンクで web/ の外を指していないか実パスでも確認する
  let realRoot;
  let realFile;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(b64Data ? `${filePath}.b64` : filePath);
  } catch {
    return false;
  }
  if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
    throw new HttpError(403, 'forbidden', 'そのパスは配信できません');
  }

  const ext = path.extname(filePath).toLowerCase();
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  // HTMLは常に最新を取りに行かせ、それ以外は短めにキャッシュさせる
  const cacheControl = (ext === '.html' || ext === '.webmanifest' || path.basename(filePath) === 'sw.js')
    ? 'no-cache'
    : 'public, max-age=300';
  const headers = {
    'content-type': STATIC_MIME[ext] || 'application/octet-stream',
    'cache-control': cacheControl,
    etag,
    'last-modified': stat.mtime.toUTCString(),
    'x-content-type-options': 'nosniff',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['content-length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else if (b64Data) {
    res.end(b64Data);
  } else {
    fs.createReadStream(filePath).pipe(res);
  }
  return true;
}

// ---------- サーバー本体 ----------

export function createServer(options = {}) {
  const opts = { ...defaultOptions(), ...options };
  const webRoot = resolveWebDir(opts.webDir);
  const store = createStore(opts.dataDir, { backend: opts.dbBackend });
  const db = store.db;
  db.settings = db.settings && typeof db.settings === 'object' ? db.settings : {};
  if (!Array.isArray(db.library)) db.library = [];
  if (!Array.isArray(db.pushSubscriptions)) db.pushSubscriptions = [];
  if (!Array.isArray(db.notifySettings)) db.notifySettings = [];
  if (!Array.isArray(db.userLanguages)) db.userLanguages = [];
  if (!Array.isArray(db.tokenUsage)) db.tokenUsage = [];
  if (!Array.isArray(db.tokenLimits)) db.tokenLimits = [];
  if (!Array.isArray(db.syncData)) db.syncData = [];
  // VAPID鍵はadmin設定 (db.settings) が環境変数より優先
  function currentVapid() {
    return {
      publicKey: ('vapidPublicKey' in db.settings ? db.settings.vapidPublicKey : opts.vapidPublicKey) || '',
      privateKey: ('vapidPrivateKey' in db.settings ? db.settings.vapidPrivateKey : opts.vapidPrivateKey) || '',
      subject: ('vapidSubject' in db.settings ? db.settings.vapidSubject : opts.vapidSubject)
        || 'mailto:kinomi@localhost',
    };
  }

  // ロール移行: 既存ユーザーにroleが無ければ補う。
  // ADMIN_USERNAME指定ユーザーはadmin。adminが誰もいなければ最初のユーザーをadminに。
  {
    let changed = false;
    for (const u of db.users) {
      if (!['admin', 'normal'].includes(u.role)) { u.role = 'normal'; changed = true; }
      if (opts.adminUsername && u.username === opts.adminUsername && u.role !== 'admin') {
        u.role = 'admin'; changed = true;
      }
    }
    if (db.users.length && !db.users.some((u) => u.role === 'admin')) {
      db.users[0].role = 'admin'; changed = true;
    }
    if (changed) store.save();
  }

  // サーバー設定: db.settings が環境変数 (opts) より優先
  const SETTING_KEYS = [
    'allowSignup', 'allowGuestUse', 'knowhowMaxItemBytes', 'knowhowMaxTotalBytes',
    'relayRetentionDays', 'relayMaxPerAccount', 'googleClientId', 'googleClientSecret',
    'vapidPublicKey', 'vapidPrivateKey', 'vapidSubject',
    'llmForceEnabled', 'llmBaseUrl', 'llmModel', 'llmApiKey',
  ];
  function setting(key) {
    return key in db.settings ? db.settings[key] : opts[key];
  }
  function publicSettings() {
    return {
      allowSignup: Boolean(setting('allowSignup')),
      allowGuestUse: Boolean(setting('allowGuestUse')),
      knowhowMaxItemBytes: setting('knowhowMaxItemBytes'),
      knowhowMaxTotalBytes: setting('knowhowMaxTotalBytes'),
      relayRetentionDays: setting('relayRetentionDays'),
      relayMaxPerAccount: setting('relayMaxPerAccount'),
      googleClientId: setting('googleClientId') || '',
      // シークレット自体は返さない
      hasGoogleClientSecret: Boolean(setting('googleClientSecret')),
      vapidPublicKey: currentVapid().publicKey,
      // VAPID秘密鍵自体は返さない
      hasVapidPrivateKey: Boolean(currentVapid().privateKey),
      vapidSubject: currentVapid().subject,
      vapidConfigured: isVapidConfigured(currentVapid()),
      llmForceEnabled: Boolean(setting('llmForceEnabled')),
      llmBaseUrl: typeof setting('llmBaseUrl') === 'string' ? setting('llmBaseUrl') : '',
      llmModel: typeof setting('llmModel') === 'string' ? setting('llmModel') : '',
      // LLM APIキー自体は返さない (保存済みかどうかだけ)
      hasLlmApiKey: Boolean(setting('llmApiKey')),
    };
  }

  function pruneRelay(now = Date.now()) {
    const before = db.relay.length;
    db.relay = db.relay.filter((m) => m.expiresAt > now);
    // 期限切れセッションも掃除する
    db.sessions = db.sessions.filter((s) => s.expiresAt > now);
    if (db.relay.length !== before) store.save();
  }

  function issueSession(userId) {
    const token = newToken();
    const now = Date.now();
    db.sessions.push({
      id: newId(),
      userId,
      tokenHash: tokenHash(token),
      createdAt: now,
      expiresAt: now + opts.sessionTtlDays * DAY_MS,
    });
    store.save();
    return token;
  }

  // Authorization: Bearer <token> を検証し { user, device|null, via } を返す
  function authenticate(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new HttpError(401, 'unauthorized', '認証トークンが必要です');
    const hash = tokenHash(match[1].trim());

    const session = db.sessions.find((s) => s.tokenHash === hash);
    if (session) {
      if (session.expiresAt <= Date.now()) {
        throw new HttpError(401, 'session_expired', 'セッションの期限が切れています');
      }
      const user = db.users.find((u) => u.id === session.userId);
      if (!user) throw new HttpError(401, 'unauthorized', 'ユーザーが見つかりません');
      return { user, device: null, via: 'session' };
    }

    const device = db.devices.find((d) => d.tokenHash === hash);
    if (device) {
      const user = db.users.find((u) => u.id === device.userId);
      if (!user) throw new HttpError(401, 'unauthorized', 'ユーザーが見つかりません');
      device.lastSeenAt = Date.now();
      return { user, device, via: 'device' };
    }

    throw new HttpError(401, 'unauthorized', 'トークンが無効です');
  }

  function requireSession(auth) {
    if (auth.via !== 'session') {
      throw new HttpError(403, 'session_required', 'この操作にはログインセッションが必要です');
    }
  }

  function requireAdmin(auth) {
    requireSession(auth);
    if ((auth.user.role || 'normal') !== 'admin') {
      throw new HttpError(403, 'admin_required', 'この操作にはadmin権限が必要です');
    }
  }

  // --- 週次トークン使用量 ---
  function tokenLimitOf(userId) {
    const stored = db.tokenLimits.find((t) => t.userId === userId);
    return stored && Number.isInteger(stored.weeklyTokenLimit)
      ? stored.weeklyTokenLimit : null;
  }

  function pruneTokenUsage(now = new Date()) {
    const { weekStart } = tokenWeekInfo(now);
    const cutoff = weekStart - (TOKEN_USAGE_KEEP_WEEKS - 1) * 7 * DAY_MS;
    const before = db.tokenUsage.length;
    db.tokenUsage = db.tokenUsage.filter((r) => (r.weekStart ?? 0) >= cutoff);
    return db.tokenUsage.length !== before;
  }

  function tokenUsageSummary(userId, now = new Date()) {
    const info = tokenWeekInfo(now);
    const record = db.tokenUsage.find((r) => r.userId === userId && r.week === info.week);
    const used = publicTokenCounts(record);
    const limit = tokenLimitOf(userId);
    return {
      week: info.week,
      weekStart: new Date(info.weekStart).toISOString(),
      weekEnd: new Date(info.weekEnd).toISOString(),
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used.totalTokens),
      exceeded: limit !== null && used.totalTokens > limit,
    };
  }

  function tokenUsageHistory(userId) {
    return db.tokenUsage
      .filter((r) => r.userId === userId)
      .sort((a, b) => (b.weekStart || 0) - (a.weekStart || 0))
      .map((r) => ({
        week: r.week,
        weekStart: r.weekStart ? new Date(r.weekStart).toISOString() : null,
        used: publicTokenCounts(r),
      }));
  }

  function enqueueRelay(userId, { fromDeviceId = null, toDeviceId, type, payload }) {
    const now = Date.now();
    const msg = {
      id: newId(),
      userId,
      fromDeviceId,
      toDeviceId,
      type,
      payload: payload ?? null,
      createdAt: now,
      expiresAt: now + setting('relayRetentionDays') * DAY_MS,
      readAt: null,
    };
    db.relay.push(msg);
    // アカウント単位の上限を超えたら古いものから落とす
    const mine = db.relay.filter((m) => m.userId === userId);
    if (mine.length > setting('relayMaxPerAccount')) {
      const drop = new Set(
        mine.sort((a, b) => a.createdAt - b.createdAt)
          .slice(0, mine.length - setting('relayMaxPerAccount'))
          .map((m) => m.id),
      );
      db.relay = db.relay.filter((m) => !drop.has(m.id));
    }
    return msg;
  }

  function checkPayloadSize(payload) {
    const size = Buffer.byteLength(JSON.stringify(payload ?? null));
    if (size > opts.relayMaxPayloadBytes) {
      throw new HttpError(413, 'payload_too_large',
        `中継ペイロードが上限 (${opts.relayMaxPayloadBytes} bytes) を超えています。大きなデータはクライアント側に置いて参照だけ送ってください`);
    }
  }


  // --- ストリーミングチャット (SSE) ---
  // WebSocketは依存なしのNode標準だけでは実装が重いため、単方向の
  // 生成デルタ配信にはSSE (text/event-stream) を使う。クライアントは
  // fetch + ReadableStream で受ける (EventSourceはPOST/認証ヘッダ不可のため)。
  function estimateTokens(text) {
    let cjk = 0; let other = 0;
    for (const ch of String(text || '')) {
      const cp = ch.codePointAt(0);
      if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x3400 && cp <= 0x9fff)
        || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff)) cjk += 1;
      else other += 1;
    }
    return cjk + Math.ceil(other / 4);
  }

  function recordTokenUsage(userId, { promptTokens, completionTokens, model }) {
    const now = new Date();
    pruneTokenUsage(now);
    const info = tokenWeekInfo(now);
    let record = db.tokenUsage.find((r) => r.userId === userId && r.week === info.week);
    if (!record) {
      record = {
        userId, week: info.week, weekStart: info.weekStart,
        ...emptyTokenCounts(), models: {}, createdAt: Date.now(),
      };
      db.tokenUsage.push(record);
    }
    record.promptTokens += promptTokens;
    record.completionTokens += completionTokens;
    record.totalTokens += promptTokens + completionTokens;
    record.requests += 1;
    if (model) {
      record.models = record.models || {};
      record.models[model] = (record.models[model] || 0) + promptTokens + completionTokens;
      record.lastModel = model;
    }
    record.updatedAt = Date.now();
    store.save();
    return tokenUsageSummary(userId, now);
  }

  function chatSystemPrompt(userId) {
    const stored = db.userLanguages.find((r) => r.userId === userId);
    const lang = publicAnswerLanguage(stored);
    const tone = publicJapaneseTone(stored);
    const langName = { ja: '日本語', en: 'English', zh: '中文', ko: '한국어' }[lang];
    const toneText = lang === 'ja'
      ? { keigo: '敬語で', tame: 'タメ口で', kansai: '関西弁で' }[tone] : '';
    return [
      'あなたはKinomi（自宅で動くAIエージェント）の対話役です。',
      langName ? `回答は${langName}${toneText ? `（${toneText}）` : ''}で書いてください。` : '',
      'この返答ではファイル操作やコマンド実行はできません。作業依頼には、'
        + '実行デバイスへ指示を送るよう案内し、やったふりをしないでください。',
      '分からないことは分からないと言い、事実を捏造しないでください。',
    ].filter(Boolean).join('\n');
  }

  async function handleChatStream(req, res) {
    const auth = authenticate(req); // 認証必須（セッション/デバイストークン）
    const body = await readJsonBody(req, opts.maxBodyBytes);
    let messages = body.messages;
    if (!Array.isArray(messages) && typeof body.instruction === 'string') {
      messages = [{ role: 'user', content: body.instruction }];
    }
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 100) {
      throw new HttpError(400, 'invalid', 'messages（1〜100件の配列）が必要です');
    }
    let totalChars = 0;
    const clean = messages.map((m) => {
      const role = ['system', 'user', 'assistant'].includes(m?.role) ? m.role : null;
      const content = typeof m?.content === 'string' ? m.content : null;
      if (!role || content === null) {
        throw new HttpError(400, 'invalid', 'messages の各要素には role と content（文字列）が必要です');
      }
      totalChars += content.length;
      return { role, content };
    });
    if (totalChars > 200_000) {
      throw new HttpError(413, 'payload_too_large', 'messages の合計が大きすぎます');
    }
    if (!clean.some((m) => m.role === 'user')) {
      throw new HttpError(400, 'invalid', 'user メッセージが必要です');
    }

    const baseUrl = typeof setting('llmBaseUrl') === 'string'
      ? setting('llmBaseUrl').trim().replace(/\/+$/, '') : '';
    const model = typeof setting('llmModel') === 'string' ? setting('llmModel').trim() : '';
    const apiKey = typeof setting('llmApiKey') === 'string' ? setting('llmApiKey') : '';
    if (!setting('llmForceEnabled') || !baseUrl || !model) {
      throw new HttpError(503, 'llm_not_configured',
        'LLMがまだ設定されていません。管理者は 設定→管理者タブ で'
        + 'OpenAI互換APIのエンドポイントとモデルを設定してください。');
    }
    const summaryBefore = tokenUsageSummary(auth.user.id);
    if (summaryBefore.exceeded) {
      throw new HttpError(429, 'token_limit_exceeded',
        `今週のトークン上限（${summaryBefore.limit}）を超えています。`);
    }

    const upstreamMessages = clean.some((m) => m.role === 'system')
      ? clean
      : [{ role: 'system', content: chatSystemPrompt(auth.user.id) }, ...clean];
    const temperature = Number.isFinite(body.temperature)
      ? Math.min(2, Math.max(0, body.temperature)) : 0.7;

    const fetchImpl = opts.llmFetchImpl || fetch;
    const controller = new AbortController();
    let clientGone = false;
    req.on('close', () => { clientGone = true; controller.abort(); });

    let upstream;
    try {
      upstream = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: upstreamMessages,
          temperature,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (clientGone) return;
      throw new HttpError(502, 'llm_unreachable',
        `LLMサーバーへ接続できませんでした（${baseUrl}）: ${err.message}`);
    }
    if (!upstream.ok) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 500);
      throw new HttpError(502, 'llm_error',
        `LLM APIエラー ${upstream.status}: ${apiKey ? detail.split(apiKey).join('***') : detail}`);
    }

    // SSE開始。Apache等のリバースプロキシでバッファされないよう
    // X-Accel-Buffering: no と no-transform を付け、デルタ毎に flush する。
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    });
    const send = (event, data) => {
      if (clientGone || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    };
    const heartbeat = setInterval(() => {
      if (!clientGone && !res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    const startedAt = Date.now();
    let content = '';
    let usage = null;
    let upstreamModel = model;
    send('start', { model, startedAt });
    try {
      const contentType = upstream.headers?.get?.('content-type') || '';
      if (!contentType.includes('text/event-stream') && upstream.body == null) {
        // ストリーム非対応サーバーの一括JSON応答もデルタ1件として中継する
        const data = await upstream.json();
        content = data.choices?.[0]?.message?.content || '';
        usage = data.usage || null;
        upstreamModel = data.model || model;
        if (content) send('delta', { content });
      } else {
        const decoder = new TextDecoder();
        let buffer = '';
        const handleLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          let chunk;
          try { chunk = JSON.parse(payload); } catch { return; }
          if (chunk.model) upstreamModel = chunk.model;
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices?.[0]?.delta?.content
            ?? chunk.choices?.[0]?.message?.content ?? '';
          if (typeof delta === 'string' && delta) {
            content += delta;
            send('delta', { content: delta });
          }
        };
        for await (const part of upstream.body) {
          buffer += decoder.decode(part, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            handleLine(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
          }
          if (clientGone) break;
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
      }
      const promptTokens = Number.isFinite(usage?.prompt_tokens)
        ? usage.prompt_tokens
        : estimateTokens(upstreamMessages.map((m) => m.content).join('\n'));
      const completionTokens = Number.isFinite(usage?.completion_tokens)
        ? usage.completion_tokens : estimateTokens(content);
      const recorded = recordTokenUsage(auth.user.id, {
        promptTokens, completionTokens, model: upstreamModel,
      });
      send('done', {
        content,
        model: upstreamModel,
        usage: {
          promptTokens, completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimated: !usage,
        },
        weekly: recorded,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (!clientGone) {
        send('error', { message: `生成中にエラーが発生しました: ${err.message}` });
      }
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      return res.end();
    }

    pruneRelay();

    // --- ヘルスチェック ---
    if (method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, service: 'kinomi-server', time: new Date().toISOString() });
    }

    // ログイン前に画面が状態表示するための公開設定 (未認証可)。
    // 返すのはこの2項目のみで、他の設定・秘密は含めない。
    if (method === 'GET' && pathname === '/api/public/settings') {
      return sendJson(res, 200, {
        allowSignup: Boolean(setting('allowSignup')),
        allowGuestUse: Boolean(setting('allowGuestUse')),
      });
    }

    // --- 静的Web配信 (紹介ページ / チャットページ) ---
    // /api/ と /healthz は従来どおりAPI側が優先。SERVE_WEB=false で無効化。
    if (opts.serveWeb && (method === 'GET' || method === 'HEAD')
      && pathname !== '/healthz' && !pathname.startsWith('/api/')) {
      if (serveStatic(req, res, pathname, webRoot)) return;
      throw new HttpError(404, 'not_found', `ページがありません: ${pathname}`);
    }

    // --- 認証 ---
    if (method === 'POST' && pathname === '/api/signup') {
      if (!setting('allowSignup')) {
        throw new HttpError(403, 'signup_disabled', '新規登録は無効化されています (ALLOW_SIGNUP)');
      }
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const username = String(body.username ?? body.email ?? '').trim();
      const password = String(body.password ?? '');
      if (!username) throw new HttpError(400, 'invalid', 'username が必要です');
      if (password.length < 8) throw new HttpError(400, 'invalid', 'パスワードは8文字以上にしてください');
      if (db.users.some((u) => u.username === username)) {
        throw new HttpError(409, 'username_taken', 'そのユーザー名は既に使われています');
      }
      const user = {
        id: newId(),
        username,
        passwordHash: await hashPassword(password),
        // 最初の登録ユーザーは自動でadmin。ADMIN_USERNAME指定もadmin
        role: (db.users.length === 0 || (opts.adminUsername && username === opts.adminUsername))
          ? 'admin' : 'normal',
        createdAt: Date.now(),
      };
      db.users.push(user);
      const token = issueSession(user.id);
      return sendJson(res, 201, { user: publicUser(user), token });
    }

    if (method === 'POST' && pathname === '/api/login') {
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const username = String(body.username ?? body.email ?? '').trim();
      const password = String(body.password ?? '');
      const user = db.users.find((u) => u.username === username);
      // ユーザー有無で応答を変えない
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        throw new HttpError(401, 'invalid_credentials', 'ユーザー名またはパスワードが違います');
      }
      const token = issueSession(user.id);
      return sendJson(res, 200, { user: publicUser(user), token });
    }

    if (method === 'GET' && pathname === '/api/me') {
      const auth = authenticate(req);
      return sendJson(res, 200, {
        user: publicUser(auth.user),
        via: auth.via,
        device: auth.device ? publicDevice(auth.device) : null,
      });
    }

    // admin強制LLM設定の取得 (v0.29)。セッション/デバイストークン両対応。
    // allowGuestUse 有効時は未認証 (ゲスト) でも取得できる。ただし
    // Authorization ヘッダがある場合は通常どおり検証する (無効トークンは401)。
    // 同期・ライブラリ・ノウハウ・リレー・admin設定などは従来どおり認証必須。
    // 強制が有効なときだけ接続先を返す。?secret=0 ではAPIキーを含めない
    // (Web表示用)。APIキーの値はログに出力しない。
    if (method === 'GET' && pathname === '/api/me/llm-settings') {
      if (req.headers.authorization || !setting('allowGuestUse')) {
        authenticate(req);
      }
      if (!setting('llmForceEnabled')) {
        return sendJson(res, 200, { forced: false });
      }
      const apiKey = typeof setting('llmApiKey') === 'string' ? setting('llmApiKey') : '';
      return sendJson(res, 200, {
        forced: true,
        baseUrl: typeof setting('llmBaseUrl') === 'string' ? setting('llmBaseUrl') : '',
        model: typeof setting('llmModel') === 'string' ? setting('llmModel') : '',
        ...(url.searchParams.get('secret') === '0' ? {} : { apiKey }),
        hasApiKey: Boolean(apiKey),
      });
    }

    // --- ストリーミングチャット (SSE) ---
    if (method === 'POST' && pathname === '/api/chat/stream') {
      return handleChatStream(req, res);
    }

    // --- デバイス ---
    if (method === 'POST' && pathname === '/api/devices') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const name = String(body.name ?? '').trim();
      const role = String(body.role ?? 'operator');
      if (!name) throw new HttpError(400, 'invalid', 'デバイス名が必要です');
      if (!['execution', 'operator'].includes(role)) {
        throw new HttpError(400, 'invalid', 'role は execution か operator です');
      }
      const token = newToken();
      const device = {
        id: newId(),
        userId: auth.user.id,
        name,
        role,
        tokenHash: tokenHash(token),
        createdAt: Date.now(),
        lastSeenAt: null,
      };
      db.devices.push(device);
      store.save();
      // デバイストークンはこの応答でのみ返す (保存はハッシュのみ)
      return sendJson(res, 201, { device: publicDevice(device), deviceToken: token });
    }

    if (method === 'GET' && pathname === '/api/devices') {
      const auth = authenticate(req);
      const devices = db.devices.filter((d) => d.userId === auth.user.id);
      return sendJson(res, 200, { devices: devices.map(publicDevice) });
    }

    const deviceDelete = /^\/api\/devices\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && deviceDelete) {
      const auth = authenticate(req);
      requireSession(auth);
      const id = decodeURIComponent(deviceDelete[1]);
      const idx = db.devices.findIndex((d) => d.id === id && d.userId === auth.user.id);
      if (idx === -1) throw new HttpError(404, 'not_found', 'デバイスが見つかりません');
      db.devices.splice(idx, 1);
      db.relay = db.relay.filter((m) => m.toDeviceId !== id);
      store.save();
      return sendJson(res, 200, { ok: true, deleted: id });
    }

    // --- 中継 ---
    if (method === 'POST' && pathname === '/api/relay') {
      const auth = authenticate(req);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const toDeviceId = String(body.toDeviceId ?? '');
      const type = String(body.type ?? 'message');
      const target = db.devices.find((d) => d.id === toDeviceId && d.userId === auth.user.id);
      if (!target) throw new HttpError(404, 'not_found', '宛先デバイスが見つかりません');
      // 操作用デバイス（Browser/Android）には実行ハンドラが無く、送ると
      // オンライン表示のまま滞留する。実行系はサーバー側でも止める。
      if (['task', 'library-run', 'screenshot-request'].includes(type)
        && target.role !== 'execution') {
        throw new HttpError(422, 'device_not_executable',
          '宛先は実行デバイスではありません。Browser/Androidは操作用で作業を実行できません');
      }
      checkPayloadSize(body.payload);
      const msg = enqueueRelay(auth.user.id, {
        fromDeviceId: auth.device?.id ?? (body.fromDeviceId || null),
        toDeviceId,
        type,
        payload: body.payload,
      });
      store.save();
      return sendJson(res, 201, { message: msg });
    }

    if (method === 'GET' && pathname === '/api/relay') {
      const auth = authenticate(req);
      const deviceId = url.searchParams.get('deviceId') || auth.device?.id || '';
      if (!deviceId) throw new HttpError(400, 'invalid', 'deviceId が必要です');
      if (auth.via === 'device' && auth.device.id !== deviceId) {
        throw new HttpError(403, 'forbidden', '他デバイス宛の中継は取得できません');
      }
      const ownedDevice = db.devices.find((d) => d.id === deviceId && d.userId === auth.user.id);
      if (!ownedDevice) throw new HttpError(404, 'not_found', 'デバイスが見つかりません');
      ownedDevice.lastSeenAt = Date.now();
      const includeRead = url.searchParams.get('includeRead') === 'true';
      const markRead = url.searchParams.get('markRead') === 'true';
      const messages = db.relay
        .filter((m) => m.userId === auth.user.id && m.toDeviceId === deviceId)
        .filter((m) => includeRead || !m.readAt)
        .sort((a, b) => a.createdAt - b.createdAt);
      if (markRead && messages.length) {
        const now = Date.now();
        for (const m of messages) if (!m.readAt) m.readAt = now;
        store.save();
      }
      return sendJson(res, 200, { messages });
    }

    const relayRead = /^\/api\/relay\/([^/]+)\/read$/.exec(pathname);
    if (method === 'POST' && relayRead) {
      const auth = authenticate(req);
      const id = decodeURIComponent(relayRead[1]);
      const msg = db.relay.find((m) => m.id === id && m.userId === auth.user.id);
      if (!msg) throw new HttpError(404, 'not_found', 'メッセージが見つかりません');
      if (auth.via === 'device' && auth.device.id !== msg.toDeviceId) {
        throw new HttpError(403, 'forbidden', '他デバイス宛のメッセージは操作できません');
      }
      msg.readAt = Date.now();
      store.save();
      return sendJson(res, 200, { ok: true });
    }

    // 全端末通知 (承認プロンプト等)
    if (method === 'POST' && pathname === '/api/notify') {
      const auth = authenticate(req);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const type = String(body.type ?? 'notification');
      checkPayloadSize(body.payload);
      const devices = db.devices.filter((d) => d.userId === auth.user.id);
      const messages = devices.map((d) => enqueueRelay(auth.user.id, {
        fromDeviceId: auth.device?.id ?? null,
        toDeviceId: d.id,
        type,
        payload: body.payload,
      }));
      store.save();
      // Web Push: 通知設定でpush有効かつ購読があれば送る。
      // 鍵未設定・送信失敗は結果に明示する (黙って成功扱いにしない)。
      let push = null;
      const notifySettings = publicNotifySettings(
        db.notifySettings.find((n) => n.userId === auth.user.id));
      const subscriptions = db.pushSubscriptions.filter((s) => s.userId === auth.user.id);
      if (notifySettings.push && subscriptions.length) {
        const title = String(body.title ?? 'Kinomi');
        const text = String(body.body ?? body.payload?.summary ?? body.payload?.message ?? type);
        const results = await sendPushToSubscriptions(
          subscriptions,
          { title, body: text, type, url: '/app.html' },
          { vapid: currentVapid(), ...(opts.pushFetchImpl ? { fetchImpl: opts.pushFetchImpl } : {}) },
        );
        // 失効した購読 (404/410) は削除する
        const gone = new Set(results.filter((r) => r.gone).map((r) => r.endpoint));
        if (gone.size) {
          db.pushSubscriptions = db.pushSubscriptions
            .filter((s) => !(s.userId === auth.user.id && gone.has(s.endpoint)));
          store.save();
        }
        push = {
          attempted: results.length,
          sent: results.filter((r) => r.ok).length,
          results: results.map((r) => ({
            ok: r.ok,
            ...(r.status ? { status: r.status } : {}),
            ...(r.code ? { code: r.code } : {}),
            ...(r.error ? { error: r.error } : {}),
            ...(r.gone ? { gone: true } : {}),
          })),
        };
      }
      return sendJson(res, 201, {
        delivered: messages.length,
        deviceIds: devices.map((d) => d.id),
        ...(push ? { push } : {}),
      });
    }

    // --- Web Push購読 / 通知設定 (v0.18) ---
    if (method === 'GET' && pathname === '/api/push/vapid-public-key') {
      authenticate(req);
      if (!currentVapid().publicKey) {
        throw new HttpError(503, 'vapid_not_configured',
          'サーバーにVAPID鍵が未設定です (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)。プッシュ通知は利用できません');
      }
      return sendJson(res, 200, { publicKey: currentVapid().publicKey });
    }

    if (method === 'GET' && pathname === '/api/push/subscriptions') {
      const auth = authenticate(req);
      requireSession(auth);
      const mine = db.pushSubscriptions.filter((s) => s.userId === auth.user.id);
      return sendJson(res, 200, {
        subscriptions: mine.map(publicPushSubscription),
        vapidConfigured: isVapidConfigured(currentVapid()),
      });
    }

    if (method === 'POST' && pathname === '/api/push/subscriptions') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const sub = validatePushSubscription(body.subscription ?? body);
      const now = Date.now();
      // endpointで重複除去: 同一ユーザーの同一endpointは更新、他ユーザーのものは付け替える
      // (同じブラウザで別アカウントにログインし直した場合に旧アカウントへ送らないため)
      const existingIdx = db.pushSubscriptions.findIndex((s) => s.endpoint === sub.endpoint);
      let stored;
      if (existingIdx >= 0) {
        stored = db.pushSubscriptions[existingIdx];
        Object.assign(stored, { userId: auth.user.id, keys: sub.keys, updatedAt: now });
      } else {
        stored = {
          id: newId(), userId: auth.user.id, ...sub,
          createdAt: now, updatedAt: now,
        };
        db.pushSubscriptions.push(stored);
      }
      store.save();
      return sendJson(res, existingIdx >= 0 ? 200 : 201, {
        subscription: publicPushSubscription(stored),
        deduplicated: existingIdx >= 0,
      });
    }

    if (method === 'DELETE' && pathname === '/api/push/subscriptions') {
      const auth = authenticate(req);
      requireSession(auth);
      let endpoint = url.searchParams.get('endpoint') || '';
      if (!endpoint) {
        const body = await readJsonBody(req, opts.maxBodyBytes).catch(() => ({}));
        endpoint = String(body.endpoint ?? body.subscription?.endpoint ?? '');
      }
      if (!endpoint) {
        throw new HttpError(400, 'invalid', 'endpoint が必要です (クエリ ?endpoint= かJSONボディ)');
      }
      const idx = db.pushSubscriptions.findIndex(
        (s) => s.endpoint === endpoint && s.userId === auth.user.id);
      if (idx === -1) throw new HttpError(404, 'not_found', '購読が見つかりません');
      db.pushSubscriptions.splice(idx, 1);
      store.save();
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/me/notify-settings') {
      const auth = authenticate(req);
      requireSession(auth);
      const stored = db.notifySettings.find((n) => n.userId === auth.user.id);
      return sendJson(res, 200, {
        settings: publicNotifySettings(stored),
        vapidConfigured: isVapidConfigured(currentVapid()),
      });
    }

    if (method === 'PUT' && pathname === '/api/me/notify-settings') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const patch = validateNotifySettings(body.settings ?? body);
      let stored = db.notifySettings.find((n) => n.userId === auth.user.id);
      if (!stored) {
        stored = { userId: auth.user.id, settings: defaultNotifySettings() };
        db.notifySettings.push(stored);
      }
      // 検証はマージ後の全体でも行う (email有効化済みでアドレスだけ消す等を防ぐ)
      stored.settings = { ...stored.settings, ...patch };
      validateNotifySettings(stored.settings);
      stored.updatedAt = Date.now();
      store.save();
      return sendJson(res, 200, {
        settings: publicNotifySettings(stored),
        vapidConfigured: isVapidConfigured(currentVapid()),
      });
    }

    if (method === 'GET' && pathname === '/api/me/language') {
      const auth = authenticate(req);
      requireSession(auth);
      const stored = db.userLanguages.find((n) => n.userId === auth.user.id);
      return sendJson(res, 200, publicLanguageSettings(stored));
    }

    if (method === 'PUT' && pathname === '/api/me/language') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      // 後方互換: language のみのPUT（従来）も、japaneseTone のみのPUTも受け付ける。
      // どちらか一方は必須で、指定された項目だけを更新する。
      const hasLanguage = isPlainObject(body) && body.language !== undefined;
      const hasTone = isPlainObject(body) && body.japaneseTone !== undefined;
      if (!hasLanguage && !hasTone) {
        throw new HttpError(400, 'invalid',
          `language は ${ANSWER_LANGUAGES.join(' / ')}、japaneseTone は ${JAPANESE_TONES.join(' / ')} のいずれかで指定してください`);
      }
      const language = hasLanguage ? validateAnswerLanguage(body) : undefined;
      const japaneseTone = hasTone ? validateJapaneseTone(body) : undefined;
      let stored = db.userLanguages.find((n) => n.userId === auth.user.id);
      if (!stored) {
        stored = {
          userId: auth.user.id,
          language: DEFAULT_ANSWER_LANGUAGE,
          japaneseTone: DEFAULT_JAPANESE_TONE,
        };
        db.userLanguages.push(stored);
      }
      if (language !== undefined) stored.language = language;
      if (japaneseTone !== undefined) stored.japaneseTone = japaneseTone;
      stored.updatedAt = Date.now();
      store.save();
      return sendJson(res, 200, publicLanguageSettings(stored));
    }

    // --- ユーザー毎データ同期 (v0.25) ---
    // reminders / schedules / memory / settings をユーザー毎に保存し、
    // 別デバイスのログインで同じ状態にできるようにする。
    // PUT の version は「前回取得した版」(楽観ロック)。古い版・古い updatedAt
    // での更新は 409 で現在値を返す。version/updatedAt を付けないPUTは
    // 最終書き込み優先 (競合検出なし)。
    // settings は秘密キー (apiKey/token/password/secret系) をサーバー側でも除去する。
    const syncMatch = /^\/api\/me\/sync\/([^/]+)$/.exec(pathname);
    if (syncMatch && (method === 'GET' || method === 'PUT')) {
      const auth = authenticate(req); // セッション/デバイストークン両対応
      const kind = decodeURIComponent(syncMatch[1]);
      if (!SYNC_KINDS.includes(kind)) {
        throw new HttpError(400, 'invalid',
          `kind は ${SYNC_KINDS.join(' / ')} のいずれかです`);
      }
      const emptyData = () => (kind === 'settings' ? {} : []);
      const stored = db.syncData.find(
        (r) => r.userId === auth.user.id && r.kind === kind);
      const publicSync = (record) => {
        const data = record ? record.data : emptyData();
        return {
          kind,
          data,
          ...(Array.isArray(data) ? { items: data } : {}),
          updatedAt: record ? record.updatedAt : null,
          version: record ? record.version : 0,
        };
      };

      if (method === 'GET') {
        return sendJson(res, 200, publicSync(stored));
      }

      // 同期データは通常ボディ上限 (256KB) より大きい 1MB まで受け付ける
      const body = await readJsonBody(
        req, Math.max(opts.maxBodyBytes, opts.syncMaxBytes + 64 * 1024));
      if (!isPlainObject(body) || (body.data === undefined && body.items === undefined)) {
        throw new HttpError(400, 'invalid', 'data (または items) が必要です');
      }
      let data = body.data !== undefined ? body.data : body.items;
      if (data === null) data = emptyData();
      if (kind === 'settings' && !isPlainObject(data)) {
        throw new HttpError(400, 'invalid', 'settings の data はJSONオブジェクトで指定してください');
      }
      if (kind !== 'settings' && !Array.isArray(data) && !isPlainObject(data)) {
        throw new HttpError(400, 'invalid',
          `${kind} の data は配列 (items) かJSONオブジェクトで指定してください`);
      }

      // chats（チャット履歴）: 肥大防止のため最新200件だけ保持し、
      // 1MB上限を超える分は古いものから間引く（新しい履歴を優先）。
      let prunedChats = 0;
      if (kind === 'chats') {
        if (!Array.isArray(data)) {
          throw new HttpError(400, 'invalid',
            'chats の data は配列 (items) で指定してください');
        }
        data = data.filter((m) => m && typeof m === 'object'
          && typeof m.content === 'string'
          && (m.role === 'user' || m.role === 'assistant'))
          .map((m) => ({ role: m.role, content: m.content }));
        if (data.length > CHAT_HISTORY_MAX_ITEMS) {
          prunedChats += data.length - CHAT_HISTORY_MAX_ITEMS;
          data = data.slice(-CHAT_HISTORY_MAX_ITEMS);
        }
        while (data.length > 1
          && Buffer.byteLength(JSON.stringify(data)) > opts.syncMaxBytes) {
          const drop = Math.max(1, Math.floor(data.length / 4));
          data = data.slice(drop);
          prunedChats += drop;
        }
      }

      let strippedSecretKeys = [];
      if (kind === 'settings') {
        const stripped = stripSecretKeys(data);
        data = stripped.value;
        strippedSecretKeys = stripped.removed;
      }

      const size = Buffer.byteLength(JSON.stringify(data));
      if (size > opts.syncMaxBytes) {
        throw new HttpError(413, 'sync_too_large',
          `同期データ (${kind}) が上限 (${opts.syncMaxBytes} bytes) を超えています`);
      }

      const currentVersion = stored ? stored.version : 0;
      const clientVersion = body.version ?? body.baseVersion;
      if (clientVersion !== undefined && clientVersion !== null
        && (!Number.isInteger(clientVersion) || clientVersion < 0)) {
        throw new HttpError(400, 'invalid', 'version は0以上の整数で指定してください');
      }
      let clientUpdatedAt = null;
      if (body.updatedAt !== undefined && body.updatedAt !== null) {
        clientUpdatedAt = typeof body.updatedAt === 'number'
          ? body.updatedAt : Date.parse(String(body.updatedAt));
        if (!Number.isFinite(clientUpdatedAt)) {
          throw new HttpError(400, 'invalid', 'updatedAt は時刻 (ms数値かISO文字列) で指定してください');
        }
      }
      const conflict = stored && (
        (clientVersion !== undefined && clientVersion !== null
          && clientVersion !== currentVersion)
        || ((clientVersion === undefined || clientVersion === null)
          && clientUpdatedAt !== null && clientUpdatedAt < stored.updatedAt));
      if (conflict) {
        return sendJson(res, 409, {
          error: '同期データが他のデバイスで更新されています。現在値を取得し直してください',
          code: 'sync_conflict',
          current: publicSync(stored),
          ...publicSync(stored),
        });
      }

      const now = Date.now();
      // updatedAt はサーバー時刻で単調増加させる (クライアント時計のずれ対策)
      const updatedAt = stored && now <= stored.updatedAt ? stored.updatedAt + 1 : now;
      const record = stored || { userId: auth.user.id, kind };
      record.data = data;
      record.version = currentVersion + 1;
      record.updatedAt = updatedAt;
      if (!stored) db.syncData.push(record);
      store.save();
      return sendJson(res, stored ? 200 : 201, {
        ...publicSync(record),
        ...(strippedSecretKeys.length ? { strippedSecretKeys } : {}),
        ...(prunedChats ? { pruned: prunedChats } : {}),
      });
    }

    // --- 週次トークン使用量 (v0.21) ---
    if (method === 'POST' && pathname === '/api/usage/tokens') {
      const auth = authenticate(req); // セッション/デバイストークン両対応
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const promptTokens = validateTokenCount(body.promptTokens, 'promptTokens');
      const completionTokens = validateTokenCount(body.completionTokens, 'completionTokens');
      const model = body.model === undefined || body.model === null
        ? null : String(body.model).slice(0, 200);
      const now = new Date();
      pruneTokenUsage(now);
      const info = tokenWeekInfo(now);
      let record = db.tokenUsage.find(
        (r) => r.userId === auth.user.id && r.week === info.week);
      if (!record) {
        record = {
          userId: auth.user.id, week: info.week, weekStart: info.weekStart,
          ...emptyTokenCounts(), models: {}, createdAt: Date.now(),
        };
        db.tokenUsage.push(record);
      }
      record.promptTokens += promptTokens;
      record.completionTokens += completionTokens;
      record.totalTokens += promptTokens + completionTokens;
      record.requests += 1;
      if (model) {
        record.models = record.models || {};
        record.models[model] = (record.models[model] || 0) + promptTokens + completionTokens;
        record.lastModel = model;
      }
      record.updatedAt = Date.now();
      store.save();
      // 上限超過でも記録は拒否しない。止めるかはクライアント側判断
      return sendJson(res, 201, {
        ...tokenUsageSummary(auth.user.id, now),
        recorded: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, model },
      });
    }

    if (method === 'GET' && pathname === '/api/me/token-usage') {
      const auth = authenticate(req);
      if (pruneTokenUsage()) store.save();
      return sendJson(res, 200, {
        ...tokenUsageSummary(auth.user.id),
        history: tokenUsageHistory(auth.user.id),
      });
    }

    // --- ノウハウ共有 ---
    if (method === 'POST' && pathname === '/api/knowhow') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const title = String(body.title ?? '').trim();
      const text = String(body.body ?? '');
      const tags = Array.isArray(body.tags) ? body.tags.map(String).slice(0, 20) : [];
      if (!title) throw new HttpError(400, 'invalid', 'title が必要です');
      const size = Buffer.byteLength(title) + Buffer.byteLength(text)
        + Buffer.byteLength(JSON.stringify(tags));
      if (size > setting('knowhowMaxItemBytes')) {
        throw new HttpError(413, 'knowhow_too_large',
          `ノウハウ1件の上限 (${setting('knowhowMaxItemBytes')} bytes) を超えています。蒸留した要点だけを共有してください`);
      }
      const hash = contentHash(`${title}\n${text}\n${tags.join(',')}`);
      const existing = db.knowhow.find((k) => k.userId === auth.user.id && k.hash === hash);
      if (existing) {
        return sendJson(res, 200, { knowhow: publicKnowhow(existing), deduplicated: true });
      }
      const total = db.knowhow
        .filter((k) => k.userId === auth.user.id)
        .reduce((sum, k) => sum + k.size, 0);
      if (total + size > setting('knowhowMaxTotalBytes')) {
        throw new HttpError(413, 'knowhow_quota_exceeded',
          `アカウントのノウハウ合計上限 (${setting('knowhowMaxTotalBytes')} bytes) を超えます。古いものを削除してください`);
      }
      const now = Date.now();
      const item = {
        id: newId(),
        userId: auth.user.id,
        title,
        body: text,
        tags,
        hash,
        size,
        createdAt: now,
        updatedAt: now,
      };
      db.knowhow.push(item);
      store.save();
      return sendJson(res, 201, { knowhow: publicKnowhow(item), deduplicated: false });
    }

    if (method === 'GET' && pathname === '/api/knowhow') {
      const auth = authenticate(req);
      const tag = url.searchParams.get('tag');
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let items = db.knowhow.filter((k) => k.userId === auth.user.id);
      if (tag) items = items.filter((k) => k.tags.includes(tag));
      if (q) {
        items = items.filter((k) =>
          k.title.toLowerCase().includes(q) || k.body.toLowerCase().includes(q));
      }
      items = items.sort((a, b) => b.updatedAt - a.updatedAt);
      return sendJson(res, 200, { knowhow: items.map(publicKnowhow) });
    }

    const knowhowDelete = /^\/api\/knowhow\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && knowhowDelete) {
      const auth = authenticate(req);
      requireSession(auth);
      const id = decodeURIComponent(knowhowDelete[1]);
      const idx = db.knowhow.findIndex((k) => k.id === id && k.userId === auth.user.id);
      if (idx === -1) throw new HttpError(404, 'not_found', 'ノウハウが見つかりません');
      db.knowhow.splice(idx, 1);
      store.save();
      return sendJson(res, 200, { ok: true, deleted: id });
    }


    // --- ユーザー毎ライブラリ (スキル / パイプライン / マクロ) ---
    function librarySizeOf({ type, name, description, content }) {
      return Buffer.byteLength(JSON.stringify({ type, name, description, content }));
    }
    function checkLibrarySize(size) {
      if (size > opts.libraryMaxItemBytes) {
        throw new HttpError(413, 'library_too_large',
          `ライブラリ1件の上限 (${opts.libraryMaxItemBytes} bytes) を超えています`);
      }
    }
    function checkLibraryDuplicate(userId, type, name, excludeId = null) {
      const dup = db.library.some((i) => i.userId === userId && i.type === type
        && i.name === name && i.id !== excludeId);
      if (dup) {
        throw new HttpError(409, 'library_name_taken',
          `同じ type で同名の項目が既にあります: ${type} / ${name}`);
      }
    }
    function parseLibraryTypeParam() {
      const type = url.searchParams.get('type');
      if (type !== null && !LIBRARY_TYPES.includes(type)) {
        throw new HttpError(400, 'invalid', `type は ${LIBRARY_TYPES.join(' / ')} のいずれかです`);
      }
      return type;
    }

    if (method === 'GET' && pathname === '/api/library') {
      const auth = authenticate(req);
      const type = parseLibraryTypeParam();
      const items = db.library
        .filter((i) => i.userId === auth.user.id && (!type || i.type === type))
        .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
      return sendJson(res, 200, { library: items.map((i) => publicLibrary(i)) });
    }

    if (method === 'POST' && pathname === '/api/library') {
      const auth = authenticate(req);
      requireSession(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const item = {
        type: String(body.type ?? ''),
        name: String(body.name ?? '').trim(),
        description: body.description ?? '',
        content: body.content,
      };
      validateLibraryItem(item);
      const size = librarySizeOf(item);
      checkLibrarySize(size);
      checkLibraryDuplicate(auth.user.id, item.type, item.name);
      const mine = db.library.filter((i) => i.userId === auth.user.id);
      if (mine.length >= opts.libraryMaxPerUser) {
        throw new HttpError(413, 'library_quota_exceeded',
          `ユーザーあたりのライブラリ上限 (${opts.libraryMaxPerUser} 件) に達しています。不要なものを削除してください`);
      }
      const now = Date.now();
      const stored = {
        id: newId(), userId: auth.user.id, ...item, size,
        createdAt: now, updatedAt: now,
      };
      db.library.push(stored);
      store.save();
      return sendJson(res, 201, { item: publicLibrary(stored) });
    }

    const libraryItem = /^\/api\/library\/([^/]+)$/.exec(pathname);
    if (method === 'PUT' && libraryItem) {
      const auth = authenticate(req);
      requireSession(auth);
      const stored = db.library.find(
        (i) => i.id === decodeURIComponent(libraryItem[1]) && i.userId === auth.user.id);
      if (!stored) throw new HttpError(404, 'not_found', 'ライブラリ項目が見つかりません');
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const merged = {
        type: body.type !== undefined ? String(body.type) : stored.type,
        name: body.name !== undefined ? String(body.name).trim() : stored.name,
        description: body.description !== undefined ? body.description : stored.description,
        content: body.content !== undefined ? body.content : stored.content,
      };
      validateLibraryItem(merged);
      const size = librarySizeOf(merged);
      checkLibrarySize(size);
      checkLibraryDuplicate(auth.user.id, merged.type, merged.name, stored.id);
      Object.assign(stored, merged, { size, updatedAt: Date.now() });
      store.save();
      return sendJson(res, 200, { item: publicLibrary(stored) });
    }

    if (method === 'DELETE' && libraryItem) {
      const auth = authenticate(req);
      requireSession(auth);
      const idx = db.library.findIndex(
        (i) => i.id === decodeURIComponent(libraryItem[1]) && i.userId === auth.user.id);
      if (idx === -1) throw new HttpError(404, 'not_found', 'ライブラリ項目が見つかりません');
      db.library.splice(idx, 1);
      store.save();
      return sendJson(res, 200, { ok: true, deleted: decodeURIComponent(libraryItem[1]) });
    }

    // adminは全ユーザーのライブラリを閲覧・削除できる
    if (method === 'GET' && pathname === '/api/admin/library') {
      const auth = authenticate(req);
      requireAdmin(auth);
      const type = parseLibraryTypeParam();
      const userId = url.searchParams.get('userId');
      const usernameOf = (id) => db.users.find((u) => u.id === id)?.username ?? null;
      const items = db.library
        .filter((i) => (!type || i.type === type) && (!userId || i.userId === userId))
        .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
      return sendJson(res, 200, {
        library: items.map((i) => publicLibrary(i, usernameOf(i.userId))),
      });
    }

    const adminLibraryItem = /^\/api\/admin\/library\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && adminLibraryItem) {
      const auth = authenticate(req);
      requireAdmin(auth);
      const idx = db.library.findIndex(
        (i) => i.id === decodeURIComponent(adminLibraryItem[1]));
      if (idx === -1) throw new HttpError(404, 'not_found', 'ライブラリ項目が見つかりません');
      db.library.splice(idx, 1);
      store.save();
      return sendJson(res, 200, { ok: true, deleted: decodeURIComponent(adminLibraryItem[1]) });
    }

    // --- admin専用: サーバー設定・ユーザー管理 ---
    if (method === 'GET' && pathname === '/api/admin/settings') {
      const auth = authenticate(req);
      requireAdmin(auth);
      return sendJson(res, 200, { settings: publicSettings() });
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const auth = authenticate(req);
      requireAdmin(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const numericKeys = [
        'knowhowMaxItemBytes', 'knowhowMaxTotalBytes',
        'relayRetentionDays', 'relayMaxPerAccount',
      ];
      // 全項目を検証してから一括適用する (不正な項目がある場合に
      // 先行項目だけが中途半端に反映されるのを防ぐ)
      const updates = {};
      for (const [key, value] of Object.entries(body)) {
        if (!SETTING_KEYS.includes(key)) continue; // 未知のキーは無視
        if (key === 'allowSignup' || key === 'allowGuestUse' || key === 'llmForceEnabled') {
          if (typeof value !== 'boolean') {
            throw new HttpError(400, 'invalid', `${key} は真偽値で指定してください`);
          }
          updates[key] = value;
        } else if (numericKeys.includes(key)) {
          if (!Number.isInteger(value) || value < 1) {
            throw new HttpError(400, 'invalid', `${key} は1以上の整数で指定してください`);
          }
          updates[key] = value;
        } else if (key === 'googleClientId') {
          if (value === null) updates.googleClientId = '';
          else if (typeof value === 'string') updates.googleClientId = value.trim();
          else throw new HttpError(400, 'invalid', 'googleClientId は文字列で指定してください');
        } else if (key === 'googleClientSecret') {
          // 空文字は「変更なし」、nullで削除
          if (value === null) updates.googleClientSecret = '';
          else if (typeof value === 'string') {
            if (value !== '') updates.googleClientSecret = value;
          } else {
            throw new HttpError(400, 'invalid', 'googleClientSecret は文字列で指定してください');
          }
        } else if (key === 'vapidPublicKey' || key === 'vapidSubject') {
          if (value === null) updates[key] = '';
          else if (typeof value === 'string') updates[key] = value.trim();
          else throw new HttpError(400, 'invalid', `${key} は文字列で指定してください`);
        } else if (key === 'vapidPrivateKey') {
          // 空文字は「変更なし」、nullで削除 (Googleシークレットと同じ方式)
          if (value === null) updates.vapidPrivateKey = '';
          else if (typeof value === 'string') {
            if (value !== '') updates.vapidPrivateKey = value.trim();
          } else {
            throw new HttpError(400, 'invalid', 'vapidPrivateKey は文字列で指定してください');
          }
        } else if (key === 'llmBaseUrl') {
          updates.llmBaseUrl = normalizeLlmBaseUrl(value);
        } else if (key === 'llmModel') {
          updates.llmModel = validateLlmModel(value);
        } else if (key === 'llmApiKey') {
          // write-only: 空文字は「変更なし」、nullで削除
          if (value === null) updates.llmApiKey = '';
          else if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed.length > LLM_API_KEY_MAX_LENGTH) {
              throw new HttpError(400, 'invalid',
                `llmApiKey は${LLM_API_KEY_MAX_LENGTH}文字以内で指定してください`);
            }
            if (trimmed !== '') updates.llmApiKey = trimmed;
          } else {
            throw new HttpError(400, 'invalid', 'llmApiKey は文字列で指定してください');
          }
        }
      }
      Object.assign(db.settings, updates);
      store.save();
      return sendJson(res, 200, { settings: publicSettings() });
    }

    // admin専用: VAPID鍵ペア生成 (サーバー側で生成して保存、公開鍵のみ返す)
    if (method === 'POST' && pathname === '/api/admin/push/generate-vapid') {
      const auth = authenticate(req);
      requireAdmin(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes).catch(() => ({}));
      const replaced = isVapidConfigured(currentVapid());
      const keys = generateVapidKeys();
      db.settings.vapidPublicKey = keys.publicKey;
      db.settings.vapidPrivateKey = keys.privateKey;
      if (typeof body.subject === 'string' && body.subject.trim()) {
        db.settings.vapidSubject = body.subject.trim();
      }
      store.save();
      return sendJson(res, 201, {
        publicKey: keys.publicKey,
        replaced,
        settings: publicSettings(),
        note: replaced
          ? '既存の鍵を置き換えました。既存の購読は再購読が必要です'
          : '鍵を生成して保存しました。次に自分の端末で通知を許可してください',
      });
    }

    // admin専用: 自分の購読へテスト送信 (未設定/未購読は理由を明示)
    if (method === 'POST' && pathname === '/api/admin/push/test') {
      const auth = authenticate(req);
      requireAdmin(auth);
      if (!isVapidConfigured(currentVapid())) {
        throw new HttpError(503, 'vapid_not_configured',
          'VAPID鍵が未設定です。先に「鍵を生成」してください');
      }
      const subscriptions = db.pushSubscriptions.filter((s) => s.userId === auth.user.id);
      if (!subscriptions.length) {
        throw new HttpError(409, 'no_push_subscription',
          'このアカウントのプッシュ購読がありません。先に自分の端末で通知を許可してください');
      }
      const results = await sendPushToSubscriptions(
        subscriptions,
        { title: 'Kinomi テスト通知', body: 'プッシュ通知のテストです', type: 'test', url: '/app.html' },
        { vapid: currentVapid(), ...(opts.pushFetchImpl ? { fetchImpl: opts.pushFetchImpl } : {}) },
      );
      const gone = new Set(results.filter((r) => r.gone).map((r) => r.endpoint));
      if (gone.size) {
        db.pushSubscriptions = db.pushSubscriptions
          .filter((s) => !(s.userId === auth.user.id && gone.has(s.endpoint)));
        store.save();
      }
      return sendJson(res, 200, {
        attempted: results.length,
        sent: results.filter((r) => r.ok).length,
        results: results.map((r) => ({
          ok: r.ok,
          ...(r.status ? { status: r.status } : {}),
          ...(r.code ? { code: r.code } : {}),
          ...(r.error ? { error: r.error } : {}),
          ...(r.gone ? { gone: true } : {}),
        })),
      });
    }

    // admin専用: 新規アカウント作成。allowSignup=false でも作成できる
    // (自己登録を止めた状態でadminがアカウントを発行する運用用)。
    // パスワードはハッシュのみ保存し、応答には含めない。
    if (method === 'POST' && pathname === '/api/admin/users') {
      const auth = authenticate(req);
      requireAdmin(auth);
      const rawBody = await readJsonBody(req, opts.maxBodyBytes);
      const body = isPlainObject(rawBody) ? rawBody : {};
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      const role = body.role === undefined || body.role === null || body.role === ''
        ? 'normal' : body.role;
      if (!username) throw new HttpError(400, 'invalid', 'username が必要です');
      if (password.length < 8) {
        throw new HttpError(400, 'invalid', 'パスワードは8文字以上にしてください');
      }
      if (!['admin', 'normal'].includes(role)) {
        throw new HttpError(400, 'invalid', 'role は admin か normal です');
      }
      if (db.users.some((u) => u.username === username)) {
        throw new HttpError(409, 'username_taken', 'そのユーザー名は既に使われています');
      }
      const user = {
        id: newId(),
        username,
        passwordHash: await hashPassword(password),
        role,
        createdAt: Date.now(),
      };
      db.users.push(user);
      store.save();
      return sendJson(res, 201, { user: publicUser(user) });
    }

    if (method === 'GET' && pathname === '/api/admin/users') {
      const auth = authenticate(req);
      requireAdmin(auth);
      if (pruneTokenUsage()) store.save();
      return sendJson(res, 200, {
        users: db.users.map((u) => {
          const summary = tokenUsageSummary(u.id);
          return {
            ...publicUser(u),
            weeklyTokenLimit: summary.limit,
            tokenUsage: summary,
          };
        }),
      });
    }

    // admin専用: 全ユーザーの合計トークン使用量 (今週合計+週別履歴合計+ユーザー別内訳)
    if (method === 'GET' && pathname === '/api/admin/token-usage') {
      const auth = authenticate(req);
      requireAdmin(auth);
      if (pruneTokenUsage()) store.save();
      const info = tokenWeekInfo();
      const sumCounts = (records) => records.reduce((acc, r) => {
        const c = publicTokenCounts(r);
        acc.promptTokens += c.promptTokens;
        acc.completionTokens += c.completionTokens;
        acc.totalTokens += c.totalTokens;
        acc.requests += c.requests;
        return acc;
      }, emptyTokenCounts());
      const users = db.users.map((u) => {
        const summary = tokenUsageSummary(u.id);
        return {
          id: u.id,
          username: u.username,
          role: u.role || 'normal',
          weeklyTokenLimit: summary.limit,
          used: summary.used,
          remaining: summary.remaining,
          exceeded: summary.exceeded,
        };
      }).sort((a, b) => b.used.totalTokens - a.used.totalTokens);
      const byWeek = new Map();
      for (const r of db.tokenUsage) {
        if (!byWeek.has(r.week)) byWeek.set(r.week, { week: r.week, weekStart: r.weekStart || 0, records: [] });
        byWeek.get(r.week).records.push(r);
      }
      const history = [...byWeek.values()]
        .sort((a, b) => b.weekStart - a.weekStart)
        .map((w) => ({
          week: w.week,
          weekStart: w.weekStart ? new Date(w.weekStart).toISOString() : null,
          used: sumCounts(w.records),
        }));
      return sendJson(res, 200, {
        week: info.week,
        weekStart: new Date(info.weekStart).toISOString(),
        weekEnd: new Date(info.weekEnd).toISOString(),
        total: sumCounts(db.tokenUsage.filter((r) => r.week === info.week)),
        history,
        users,
      });
    }

    const adminTokenLimit = /^\/api\/admin\/users\/([^/]+)\/token-limit$/.exec(pathname);
    if (method === 'PUT' && adminTokenLimit) {
      const auth = authenticate(req);
      requireAdmin(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      if (!('weeklyTokenLimit' in body)) {
        throw new HttpError(400, 'invalid',
          'weeklyTokenLimit が必要です (無制限にする場合は null)');
      }
      const weeklyTokenLimit = validateWeeklyTokenLimit(body.weeklyTokenLimit);
      const target = db.users.find(
        (u) => u.id === decodeURIComponent(adminTokenLimit[1]));
      if (!target) throw new HttpError(404, 'not_found', 'ユーザーが見つかりません');
      let stored = db.tokenLimits.find((t) => t.userId === target.id);
      if (!stored) {
        stored = { userId: target.id, weeklyTokenLimit };
        db.tokenLimits.push(stored);
      }
      stored.weeklyTokenLimit = weeklyTokenLimit;
      stored.updatedAt = Date.now();
      store.save();
      const summary = tokenUsageSummary(target.id);
      return sendJson(res, 200, {
        user: { ...publicUser(target), weeklyTokenLimit, tokenUsage: summary },
        ...summary,
      });
    }

    const adminUserRole = /^\/api\/admin\/users\/([^/]+)\/role$/.exec(pathname);
    if (method === 'PUT' && adminUserRole) {
      const auth = authenticate(req);
      requireAdmin(auth);
      const body = await readJsonBody(req, opts.maxBodyBytes);
      const role = String(body.role ?? '');
      if (!['admin', 'normal'].includes(role)) {
        throw new HttpError(400, 'invalid', 'role は admin か normal です');
      }
      const target = db.users.find((u) => u.id === decodeURIComponent(adminUserRole[1]));
      if (!target) throw new HttpError(404, 'not_found', 'ユーザーが見つかりません');
      if (target.role === 'admin' && role === 'normal'
        && db.users.filter((u) => u.role === 'admin').length <= 1) {
        throw new HttpError(409, 'last_admin', '最後のadminをnormalにはできません');
      }
      target.role = role;
      store.save();
      return sendJson(res, 200, { user: publicUser(target) });
    }

    // --- 使用量 ---
    if (method === 'GET' && pathname === '/api/usage') {
      const auth = authenticate(req);
      const mine = (arr) => arr.filter((x) => x.userId === auth.user.id);
      const bytes = (arr) => Buffer.byteLength(JSON.stringify(arr));
      const knowhow = mine(db.knowhow);
      return sendJson(res, 200, {
        usage: {
          devices: { count: mine(db.devices).length, bytes: bytes(mine(db.devices)) },
          relay: {
            count: mine(db.relay).length,
            unread: mine(db.relay).filter((m) => !m.readAt).length,
            bytes: bytes(mine(db.relay)),
            retentionDays: setting('relayRetentionDays'),
            maxPerAccount: setting('relayMaxPerAccount'),
          },
          knowhow: {
            count: knowhow.length,
            bytes: knowhow.reduce((sum, k) => sum + k.size, 0),
            maxItemBytes: setting('knowhowMaxItemBytes'),
            maxTotalBytes: setting('knowhowMaxTotalBytes'),
          },
          library: {
            count: mine(db.library).length,
            bytes: mine(db.library).reduce((sum, i) => sum + (i.size || 0), 0),
            maxItemBytes: opts.libraryMaxItemBytes,
            maxPerUser: opts.libraryMaxPerUser,
          },
          pushSubscriptions: { count: mine(db.pushSubscriptions).length },
          sync: {
            kinds: mine(db.syncData).map((r) => ({
              kind: r.kind,
              bytes: Buffer.byteLength(JSON.stringify(r.data ?? null)),
              version: r.version,
              updatedAt: r.updatedAt,
            })),
            maxBytesPerKind: opts.syncMaxBytes,
          },
          databaseBackend: store.backend,
          databaseFileBytes: store.fileSize(),
        },
      });
    }

    throw new HttpError(404, 'not_found', `エンドポイントがありません: ${method} ${pathname}`);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
      } else {
        console.error('[kinomi-server]', err);
        sendJson(res, 500, { error: 'サーバー内部エラー', code: 'internal' });
      }
    });
  });
  server.kinomiOptions = opts;
  server.kinomiStore = store;
  server.on('close', () => store.close());
  return server;
}

export function startServer(options = {}) {
  const opts = { ...defaultOptions(), ...options };
  const server = createServer(opts);
  server.listen(opts.port, () => {
    console.log(`[kinomi-server] listening on :${opts.port} dataDir=${opts.dataDir} db=${server.kinomiStore.backend} signup=${opts.allowSignup ? 'on' : 'off'} web=${opts.serveWeb ? resolveWebDir(opts.webDir) : 'off'}`);
  });
  return server;
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) startServer();
