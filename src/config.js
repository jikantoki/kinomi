import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PERMISSION_SETTINGS } from './permissions.js';
import { normalizeLanguage, normalizeJapaneseTone } from './language.js';
import { DEFAULT_CONTEXT_SETTINGS, normalizeContextSettings } from './context.js';
import { normalizeServerRegistry } from './servers.js';
import { DEFAULT_UNIT_LIMITS, normalizeUnitLimits } from './roles.js';

export const DEFAULT_CONFIG = {
  llm: {
    baseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    model: '',
  },
  workspace: '',
  // アカウントサーバー登録簿（複数サーバー選択）。空なら既定候補が入る。
  servers: normalizeServerRegistry(null),
  // 回答言語（ユーザー毎）。'ja'|'en'|'zh'|'ko'|'auto'。autoは翻訳チェックなし。
  language: 'ja',
  // 日本語の口調。'keigo'（敬語、既定）|'tame'（タメ口）|'kansai'（関西弁）。
  // 回答言語が日本語のときのみ適用。コメント/コミットメッセージは標準日本語のまま。
  japaneseTone: 'keigo',
  maxSteps: 60,
  // 週間トークン上限。null=無限（既定）。数値を入れると超過時に新規タスクを拒否する。
  weeklyTokenLimit: null,
  approvalTimeoutMs: 5 * 60 * 1000,
  permissions: DEFAULT_PERMISSION_SETTINGS,
  webhooks: [],
  webhookPermissions: {},
  github: { token: '', repo: '' },
  alarm: { enabled: true, seconds: 15, maxVolume: true },
  // 実行中のスリープ/画面オフ回避。onlyDuringTask=false なら常時回避する。
  keepAwake: { enabled: true, preventDisplaySleep: true, onlyDuringTask: true },
  google: { clientId: '', clientSecret: '', intervalMinutes: 15, watchEnabled: true },
  // 雑談・その場の返答をワークフローに入れずLLM素通しで返す。OFFなら全てワークフロー。
  chatPassthrough: { enabled: true },
  // 1実装単位の上限（分割の機械的強制）。超えた計画は実装へ進めない。
  unitLimits: { ...DEFAULT_UNIT_LIMITS },
  // コンテキスト圧縮。履歴の推定トークンが上限×しきい値%に達したら
  // 古い分を要約へ置き換える。enabled=false で自動圧縮を無効化できる。
  context: { ...DEFAULT_CONTEXT_SETTINGS },
  // 通知チャネルの既定。個別指定（スケジュール/リマインドのchannels）が優先。
  notify: { push: true, email: false, webhook: true, alarm: true },
  // メール通知（SMTP）。passは設定ファイルに平文で入るのでファイル権限に注意。
  mail: {
    enabled: false, host: '', port: 587, secure: false, starttls: true,
    user: '', pass: '', from: '', to: '',
  },
};

// 週間トークン上限の正規化。正の数値以外（null/未設定/不正）は無限（null）。
export function normalizeWeeklyTokenLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function configPath() {
  return process.env.KINOMI_CONFIG || path.join(os.homedir(), '.kinomi', 'config.json');
}

export function loadConfig(file = configPath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 旧単一サーバー設定（server オブジェクト / serverUrl 等）があれば引き継ぐ。
    const legacyServer = (raw.server && typeof raw.server === 'object')
      ? raw.server
      : (raw.serverUrl
        ? {
          url: raw.serverUrl,
          token: raw.serverToken || '',
          deviceId: raw.deviceId || '',
          username: raw.username || '',
        }
        : {});
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      llm: { ...DEFAULT_CONFIG.llm, ...(raw.llm || {}) },
      servers: normalizeServerRegistry(raw.servers, legacyServer),
      weeklyTokenLimit: normalizeWeeklyTokenLimit(raw.weeklyTokenLimit),
      language: normalizeLanguage(raw.language),
      japaneseTone: normalizeJapaneseTone(raw.japaneseTone),
      webhooks: raw.webhooks || [],
      webhookPermissions: raw.webhookPermissions || {},
      github: { token: '', repo: '', ...(raw.github || {}) },
      alarm: { enabled: true, seconds: 15, maxVolume: true, ...(raw.alarm || {}) },
      keepAwake: { enabled: true, preventDisplaySleep: true, onlyDuringTask: true, ...(raw.keepAwake || {}) },
      google: { clientId: '', clientSecret: '', intervalMinutes: 15, watchEnabled: true, ...(raw.google || {}) },
      chatPassthrough: { enabled: true, ...(raw.chatPassthrough || {}) },
      unitLimits: normalizeUnitLimits(raw.unitLimits),
      context: normalizeContextSettings(raw.context),
      notify: { push: true, email: false, webhook: true, alarm: true, ...(raw.notify || {}) },
      mail: { ...DEFAULT_CONFIG.mail, ...(raw.mail || {}) },
      permissions: {
        categories: { ...DEFAULT_PERMISSION_SETTINGS.categories, ...(raw.permissions?.categories || {}) },
        whitelist: raw.permissions?.whitelist || [],
        blacklist: raw.permissions?.blacklist || [],
      },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(config, file = configPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

export function forcedLlmCachePath(file = configPath()) {
  return path.join(path.dirname(file), 'forced-llm-cache.json');
}

export function tokenUsagePath() {
  return path.join(path.dirname(configPath()), 'token-usage.json');
}

export function contextArchivePath() {
  return path.join(path.dirname(configPath()), 'context-archive.json');
}

export function tasksPath() {
  return path.join(path.dirname(configPath()), 'tasks.json');
}

export function loadTasks(file = tasksPath()) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
}

export function saveTask(state, file = tasksPath()) {
  const tasks = loadTasks(file).filter((t) => t.id !== state.id);
  tasks.unshift(state);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(tasks.slice(0, 100), null, 2));
}
