// Google連携サービス: トークン管理 + 定期確認ポーラーの配線
import path from 'node:path';
import { authorizeWithLoopback, ensureAccessToken, loadTokens, saveTokens, searchUnread, listUpcomingEvents, listTodayEvents, WORKSPACE_GOOGLE_SCOPES } from './google.js';
import * as workspace from './google-workspace.js';
import { createGoogleWatcher, summarizeDigest } from './google-watch.js';

export function googleTokenFile(configDir) {
  return path.join(configDir, 'google-tokens.json');
}

export async function connectGoogle({ config, configDir, openUrl, workspace: withWorkspace = false }) {
  if (!config.google?.clientId || !config.google?.clientSecret) {
    throw new Error('GoogleクライアントID/シークレットが未設定です（docs/google-setup.md参照）');
  }
  const tokens = await authorizeWithLoopback({
    clientId: config.google.clientId,
    clientSecret: config.google.clientSecret,
    openUrl,
    ...(withWorkspace ? { scopes: WORKSPACE_GOOGLE_SCOPES } : {}),
  });
  saveTokens(googleTokenFile(configDir), tokens);
  return tokens;
}

export function isGoogleConnected(configDir) {
  return Boolean(loadTokens(googleTokenFile(configDir))?.refreshToken);
}

export async function googleAccessToken(config, configDir) {
  const file = googleTokenFile(configDir);
  const tokens = loadTokens(file);
  if (!tokens) throw new Error('Google未連携です');
  const result = await ensureAccessToken({
    clientId: config.google.clientId,
    clientSecret: config.google.clientSecret,
    tokens,
  });
  if (result.tokens && result.tokens !== tokens) saveTokens(file, result.tokens);
  return result.accessToken;
}

export async function googleDigest({ config, configDir }) {
  const token = await googleAccessToken(config, configDir);
  const [mails, events] = await Promise.all([
    searchUnread({ accessToken: token, maxResults: 20 }),
    listTodayEvents({ accessToken: token }),
  ]);
  return summarizeDigest({ mails, events });
}

export function startGoogleWatch({ config, configDir, onEvent }) {
  if (!config.google?.watchEnabled || !isGoogleConnected(configDir)) return null;
  const watcher = createGoogleWatcher({
    intervalMinutes: config.google.intervalMinutes || 15,
    stateFile: path.join(configDir, 'google-watch-state.json'),
    checkGmail: async () => searchUnread({ accessToken: await googleAccessToken(config, configDir), maxResults: 20 }),
    checkCalendar: async () => listUpcomingEvents({ accessToken: await googleAccessToken(config, configDir), hoursAhead: 2 }),
    onEvent,
  });
  watcher.start();
  return watcher;
}

// Workspace操作の入口: トークンを解決して google-workspace の各関数を呼べる形で返す
export async function googleWorkspace({ config, configDir }) {
  const token = await googleAccessToken(config, configDir);
  const bind = (fn) => (args = {}) => fn({ accessToken: token, ...args });
  return Object.fromEntries(Object.entries(workspace)
    .filter(([, v]) => typeof v === 'function')
    .map(([k, v]) => [k, bind(v)]));
}
