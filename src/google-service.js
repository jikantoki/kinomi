// Google連携サービス: トークン管理 + 定期確認ポーラーの配線
import path from 'node:path';
import { authorizeWithLoopback, ensureAccessToken, loadTokens, saveTokens, searchUnread, listUpcomingEvents, listTodayEvents } from './google.js';
import { createGoogleWatcher, summarizeDigest } from './google-watch.js';

export function googleTokenFile(configDir) {
  return path.join(configDir, 'google-tokens.json');
}

export async function connectGoogle({ config, configDir, openUrl }) {
  if (!config.google?.clientId || !config.google?.clientSecret) {
    throw new Error('GoogleクライアントID/シークレットが未設定です（docs/google-setup.md参照）');
  }
  const tokens = await authorizeWithLoopback({
    clientId: config.google.clientId,
    clientSecret: config.google.clientSecret,
    openUrl,
  });
  saveTokens(googleTokenFile(configDir), tokens);
  return tokens;
}

export function isGoogleConnected(configDir) {
  return Boolean(loadTokens(googleTokenFile(configDir))?.refreshToken);
}

async function accessToken(config, configDir) {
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
  const token = await accessToken(config, configDir);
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
    checkGmail: async () => searchUnread({ accessToken: await accessToken(config, configDir), maxResults: 20 }),
    checkCalendar: async () => listUpcomingEvents({ accessToken: await accessToken(config, configDir), hoursAhead: 2 }),
    onEvent,
  });
  watcher.start();
  return watcher;
}
