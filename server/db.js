// Kinomi サーバーの保存層 (v0.25)。
//
// 既定は Node 標準の node:sqlite (DATA_DIR/kinomi.db, WAL)。
// node:sqlite が使えない環境 (古い Node 等) では従来の JSON
// (DATA_DIR/db.json) にフォールバックし、その旨をログに明示する。
//
// サーバー本体は従来どおりメモリ上の db オブジェクト
// ({ users: [], sessions: [], ..., settings: {}, syncData: [] }) を
// 直接読み書きし、store.save() で永続化する。SQLite 側は
// コレクション毎にテーブルを持ち、検索・識別に使う列 + data(JSON) で保存する。
// 単一プロセス前提 (複数インスタンスで同じ DATA_DIR を共有しない)。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const SYNC_KINDS = ['reminders', 'schedules', 'memory', 'settings', 'chats'];

export function emptyDb() {
  return {
    users: [], sessions: [], devices: [], relay: [], knowhow: [],
    library: [], settings: {}, pushSubscriptions: [], notifySettings: [],
    userLanguages: [], tokenUsage: [], tokenLimits: [], syncData: [],
  };
}

// 旧 db.json / 旧バージョンの欠けたキーを補う
function normalizeDb(raw) {
  const db = { ...emptyDb(), ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const key of Object.keys(emptyDb())) {
    if (key === 'settings') {
      if (!db.settings || typeof db.settings !== 'object' || Array.isArray(db.settings)) {
        db.settings = {};
      }
    } else if (!Array.isArray(db[key])) {
      db[key] = [];
    }
  }
  return db;
}

// コレクション定義: テーブル名・列・行の作り方。
// data 列に項目全体のJSONを入れ、他列は識別・絞り込み用に抜き出す。
const COLLECTIONS = [
  {
    key: 'users', table: 'users',
    columns: ['id', 'username', 'role', 'created_at'],
    row: (u) => [u.id, u.username ?? null, u.role ?? null, u.createdAt ?? null],
  },
  {
    key: 'sessions', table: 'sessions',
    columns: ['id', 'user_id', 'expires_at'],
    row: (s) => [s.id, s.userId ?? null, s.expiresAt ?? null],
  },
  {
    key: 'devices', table: 'devices',
    columns: ['id', 'user_id', 'role'],
    row: (d) => [d.id, d.userId ?? null, d.role ?? null],
  },
  {
    key: 'relay', table: 'relay',
    columns: ['id', 'user_id', 'to_device_id', 'type', 'created_at', 'expires_at'],
    row: (m) => [m.id, m.userId ?? null, m.toDeviceId ?? null, m.type ?? null,
      m.createdAt ?? null, m.expiresAt ?? null],
  },
  {
    key: 'knowhow', table: 'knowhow',
    columns: ['id', 'user_id', 'hash'],
    row: (k) => [k.id, k.userId ?? null, k.hash ?? null],
  },
  {
    key: 'library', table: 'library',
    columns: ['id', 'user_id', 'type', 'name'],
    row: (i) => [i.id, i.userId ?? null, i.type ?? null, i.name ?? null],
  },
  {
    key: 'pushSubscriptions', table: 'push_subscriptions',
    columns: ['id', 'user_id', 'endpoint'],
    row: (s) => [s.id, s.userId ?? null, s.endpoint ?? null],
  },
  {
    key: 'notifySettings', table: 'notify_settings',
    columns: ['user_id'],
    row: (n) => [n.userId ?? null],
  },
  {
    key: 'userLanguages', table: 'user_languages',
    columns: ['user_id'],
    row: (n) => [n.userId ?? null],
  },
  {
    key: 'tokenUsage', table: 'token_usage',
    columns: ['user_id', 'week'],
    row: (r) => [r.userId ?? null, r.week ?? null],
  },
  {
    key: 'tokenLimits', table: 'token_limits',
    columns: ['user_id'],
    row: (t) => [t.userId ?? null],
  },
  {
    key: 'syncData', table: 'sync_data',
    columns: ['user_id', 'kind', 'version', 'updated_at'],
    row: (s) => [s.userId ?? null, s.kind ?? null, s.version ?? null, s.updatedAt ?? null],
  },
];

const TABLE_DDL = [
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (
     key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY, username TEXT, role TEXT, created_at INTEGER,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     id TEXT PRIMARY KEY, user_id TEXT, expires_at INTEGER,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS devices (
     id TEXT PRIMARY KEY, user_id TEXT, role TEXT,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS relay (
     id TEXT PRIMARY KEY, user_id TEXT, to_device_id TEXT, type TEXT,
     created_at INTEGER, expires_at INTEGER,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS knowhow (
     id TEXT PRIMARY KEY, user_id TEXT, hash TEXT,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS library (
     id TEXT PRIMARY KEY, user_id TEXT, type TEXT, name TEXT,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
     id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT,
     seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS notify_settings (
     user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS user_languages (
     user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS token_usage (
     user_id TEXT NOT NULL, week TEXT NOT NULL,
     seq INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (user_id, week))`,
  `CREATE TABLE IF NOT EXISTS token_limits (
     user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sync_data (
     user_id TEXT NOT NULL, kind TEXT NOT NULL,
     version INTEGER, updated_at INTEGER,
     seq INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (user_id, kind))`,
  `CREATE INDEX IF NOT EXISTS idx_relay_user_device ON relay (user_id, to_device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_devices_user ON devices (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_library_user ON library (user_id, type)`,
  `CREATE INDEX IF NOT EXISTS idx_knowhow_user ON knowhow (user_id)`,
];

function loadSqlite() {
  // 静的importだと node:sqlite が無い Node でモジュール自体が読めなくなるため、
  // ここで動的に読み、失敗したらJSONフォールバックできるようにする。
  const mod = require('node:sqlite');
  if (!mod || typeof mod.DatabaseSync !== 'function') {
    throw new Error('node:sqlite に DatabaseSync がありません');
  }
  return mod.DatabaseSync;
}

class JsonStore {
  constructor(dataDir, logger) {
    this.backend = 'json';
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.migratedFromJson = false;
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.db = raw.trim() ? normalizeDb(JSON.parse(raw)) : emptyDb();
    } else {
      this.db = emptyDb();
      this.save();
    }
    if (fs.existsSync(path.join(dataDir, 'kinomi.db'))) {
      logger.warn('[kinomi-server] kinomi.db がありますがJSON保存で起動しています。'
        + 'SQLite側のデータは読み込まれていません');
    }
  }

  save() {
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.db));
    fs.renameSync(tmp, this.file);
  }

  fileSize() {
    try { return fs.statSync(this.file).size; } catch { return 0; }
  }

  close() {}
}

class SqliteStore {
  constructor(dataDir, DatabaseSync, logger) {
    this.backend = 'sqlite';
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'kinomi.db');
    this.jsonFile = path.join(dataDir, 'db.json');
    this.migratedFromJson = false;
    fs.mkdirSync(dataDir, { recursive: true });

    const dbFileExisted = fs.existsSync(this.file);
    this.sqlite = new DatabaseSync(this.file);
    try {
      this.sqlite.exec('PRAGMA journal_mode = WAL');
      this.sqlite.exec('PRAGMA synchronous = NORMAL');
      this.sqlite.exec('PRAGMA busy_timeout = 5000');
      for (const ddl of TABLE_DDL) this.sqlite.exec(ddl);

      const initialized = this.#meta('initialized') === '1';
      const hasRows = initialized || this.#rowCount() > 0;

      if (!hasRows && fs.existsSync(this.jsonFile)) {
        // 初回起動: 旧 db.json を取り込んで db.json.migrated にリネームする
        const raw = fs.readFileSync(this.jsonFile, 'utf8');
        this.db = raw.trim() ? normalizeDb(JSON.parse(raw)) : emptyDb();
        this.save();
        const dest = this.#migratedName();
        fs.renameSync(this.jsonFile, dest);
        this.migratedFromJson = true;
        logger.log(`[kinomi-server] db.json を SQLite (${this.file}) へ移行しました。`
          + `旧ファイルは ${path.basename(dest)} として残しています`);
      } else {
        if (fs.existsSync(this.jsonFile)) {
          logger.warn('[kinomi-server] kinomi.db と db.json の両方があります。'
            + 'SQLite側を正として起動し、db.json は触っていません');
        }
        this.db = this.#load();
        if (!initialized) this.save(); // meta 初期化 (空DBでも次回移行を繰り返さない)
      }
      void dbFileExisted;
    } catch (err) {
      try { this.sqlite.close(); } catch { /* 既に閉じている */ }
      throw err;
    }
  }

  #meta(key) {
    const row = this.sqlite.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  #rowCount() {
    let total = 0;
    for (const { table } of COLLECTIONS) {
      const row = this.sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
      total += Number(row.c) || 0;
    }
    const settings = this.sqlite.prepare('SELECT COUNT(*) AS c FROM settings').get();
    return total + (Number(settings.c) || 0);
  }

  #migratedName() {
    const base = `${this.jsonFile}.migrated`;
    if (!fs.existsSync(base)) return base;
    for (let i = 1; ; i += 1) {
      const candidate = `${base}-${i}`;
      if (!fs.existsSync(candidate)) return candidate;
    }
  }

  #load() {
    const db = emptyDb();
    for (const { key, table } of COLLECTIONS) {
      const rows = this.sqlite
        .prepare(`SELECT data FROM ${table} ORDER BY seq ASC`)
        .all();
      db[key] = rows.map((r) => JSON.parse(r.data));
    }
    const settingsRows = this.sqlite.prepare('SELECT key, value FROM settings').all();
    db.settings = {};
    for (const row of settingsRows) {
      try { db.settings[row.key] = JSON.parse(row.value); }
      catch { db.settings[row.key] = row.value; }
    }
    return normalizeDb(db);
  }

  save() {
    // サーバー本体が保持する db 参照を壊さないよう、同じオブジェクトを整える
    const normalized = normalizeDb(this.db);
    for (const key of Object.keys(normalized)) this.db[key] = normalized[key];
    const db = this.db;
    const sqlite = this.sqlite;
    sqlite.exec('BEGIN');
    try {
      for (const { key, table, columns, row } of COLLECTIONS) {
        sqlite.exec(`DELETE FROM ${table}`);
        const placeholders = [...columns, 'seq', 'data'].map(() => '?').join(', ');
        const stmt = sqlite.prepare(
          `INSERT OR REPLACE INTO ${table} (${[...columns, 'seq', 'data'].join(', ')})`
          + ` VALUES (${placeholders})`);
        db[key].forEach((item, seq) => {
          stmt.run(...row(item), seq, JSON.stringify(item));
        });
      }
      sqlite.exec('DELETE FROM settings');
      const settingStmt = sqlite.prepare(
        'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      for (const [key, value] of Object.entries(db.settings)) {
        settingStmt.run(key, JSON.stringify(value ?? null));
      }
      sqlite.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run('schema_version', '1');
      sqlite.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run('initialized', '1');
      sqlite.exec('COMMIT');
    } catch (err) {
      try { sqlite.exec('ROLLBACK'); } catch { /* トランザクション外 */ }
      throw err;
    }
  }

  fileSize() {
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try { total += fs.statSync(this.file + suffix).size; } catch { /* 無い */ }
    }
    return total;
  }

  close() {
    if (!this.sqlite) return;
    try { this.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 無視 */ }
    try { this.sqlite.close(); } catch { /* 既に閉じている */ }
    this.sqlite = null;
  }
}

/**
 * 保存層を作る。
 * options.backend: 'auto' (既定) | 'sqlite' | 'json'
 *   auto/sqlite は node:sqlite を試し、使えなければJSONへフォールバックする。
 * options.sqliteLoader: テスト用に差し替え可能 (失敗させてフォールバック確認)。
 * options.logger: { log, warn } (既定 console)
 */
export function createStore(dataDir, options = {}) {
  const logger = options.logger || console;
  const backend = options.backend || process.env.KINOMI_DB_BACKEND || 'auto';
  if (backend === 'json') {
    logger.warn('[kinomi-server] JSON保存 (db.json) で起動します (KINOMI_DB_BACKEND=json)');
    return new JsonStore(dataDir, logger);
  }
  try {
    const DatabaseSync = options.sqliteLoader ? options.sqliteLoader() : loadSqlite();
    return new SqliteStore(dataDir, DatabaseSync, logger);
  } catch (err) {
    logger.warn('[kinomi-server] node:sqlite が使えないため、従来のJSON保存 '
      + `(db.json) にフォールバックします: ${err?.message || err}`);
    return new JsonStore(dataDir, logger);
  }
}

// ---------- 同期 settings の秘密キー除去 ----------

const SECRET_KEY_PATTERNS = [
  /password/, /passwd/, /secret/, /apikey/, /privatekey/,
  /credential/, /authorization/,
  /^(access|refresh|auth|device|session|bearer)?token$/,
];

export function isSecretKey(key) {
  const normalized = String(key).toLowerCase().replace(/[-_\s]/g, '');
  return SECRET_KEY_PATTERNS.some((re) => re.test(normalized));
}

/**
 * settings 同期用に、秘密系キー (apiKey / token / password / secret 等) を
 * 再帰的に取り除いたコピーを返す。weeklyTokenLimit のような
 * 「tokenを含むが秘密でない」キーは残す。
 * 戻り値: { value, removed: ['google.clientSecret', ...] }
 */
export function stripSecretKeys(value, prefix = '', removed = []) {
  if (Array.isArray(value)) {
    return {
      value: value.map((v, i) => stripSecretKeys(v, `${prefix}[${i}]`, removed).value),
      removed,
    };
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      const here = prefix ? `${prefix}.${key}` : key;
      if (isSecretKey(key)) {
        removed.push(here);
        continue;
      }
      out[key] = stripSecretKeys(v, here, removed).value;
    }
    return { value: out, removed };
  }
  return { value, removed };
}
