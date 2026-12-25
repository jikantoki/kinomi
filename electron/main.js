import { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker, shell } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as configModule from '../src/config.js';
import { loadConfig, saveConfig, loadTasks, saveTask, configPath, contextArchivePath } from '../src/config.js';
import {
  normalizeServerUrl, normalizeServerRegistry, addServer, updateServer,
  removeServer, selectServer, activeServer, setServerSession,
} from '../src/servers.js';
import {
  resolveEffectiveLlm, readForcedLlmCache, writeForcedLlmCache,
} from '../src/forced-llm.js';
import {
  normalizeContextSettings, contextUsage, compactMessages,
  appendContextArchive, formatCompactionReport,
} from '../src/context.js';
import { createReminderStore, parseReminderText } from '../src/reminders.js';
import { runTask } from '../src/agent.js';
import { createGuiClient } from '../src/gui.js';
import { listUploads, saveUpload } from '../src/uploads.js';
import { createWorkfolderStore, normalizeFolderPath } from '../src/workfolders.js';
import { classifyAttachment, extractContext } from '../src/attachments.js';
import { createCommandStt } from '../src/voice.js';
import { normalizeKeepAwake, shouldKeepAwake } from '../src/keepawake.js';
import { classifyInstruction } from '../src/router.js';
import { currentPlatform, formatPlatform } from '../src/platform.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 起動時に作業環境のOS/シェルを判定する（Windows/Mac/Linux共通の土台）。
const platformInfo = currentPlatform();
console.log(`Kinomi実行環境: ${formatPlatform(platformInfo)}`);
let win = null;
let guiClient = null;
const pendingApprovals = new Map();
const MAX_ATTACHMENTS = 10;
const MAX_CONTEXT_CHARS_PER_FILE = 30000;
const AUDIO_NOTE = '音声ファイルは文字起こし（言語への変換）のみ対応。音楽の理解・生成はできません';

// classifyAttachment / extractContext の戻り値の形（文字列 or オブジェクト）どちらでも受ける。
function kindOf(classified, fallbackName = '') {
  if (typeof classified === 'string') return classified;
  return classified?.kind || classified?.type || classified?.category
    || (/\.(wav|mp3)$/i.test(fallbackName) ? 'audio' : 'file');
}
function isImageKind(kind, name = '') {
  return kind === 'image' || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
}
function isAudioKind(kind, name = '') {
  return kind === 'audio' || /\.(wav|mp3)$/i.test(name);
}

function decodeBase64Input(item) {
  const raw = String(item?.dataBase64 || item?.dataUrl || '');
  const base64 = raw.includes(',') && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
  return Buffer.from(base64, 'base64');
}

async function saveAttachmentFile(workspace, name, buffer) {
  const dir = path.join(path.resolve(workspace), '.kinomi', 'uploads');
  await fs.mkdir(dir, { recursive: true });
  const safe = path.basename(String(name || 'attachment')).replace(/[^\w.\-\u3000-\u30ff\u3400-\u9fff]/g, '_') || 'attachment';
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
  const absolutePath = path.join(dir, unique);
  await fs.writeFile(absolutePath, buffer);
  return { name: safe, path: absolutePath, relativePath: `.kinomi/uploads/${unique}`, size: buffer.length };
}

// 設定のSTTコマンド（{file}置換、voice.js createCommandStt互換）を
// extractContextへ渡せる関数にする。引数はパス/Buffer/{path|file|buffer} のいずれでも受ける。
function buildStt(config, workspace) {
  const commandLine = String(config.stt?.command || config.voice?.sttCommand || '').trim();
  if (!commandLine) return null;
  const parts = commandLine.match(/"([^"]*)"|'([^']*)'|\S+/g) || [];
  const argv = parts.map((part) => part.replace(/^["']|["']$/g, ''));
  const [command, ...args] = argv;
  if (!command) return null;
  if (!args.some((a) => a.includes('{file}'))) args.push('{file}');
  const stt = createCommandStt({ command, args });
  const recognize = async (input, maybeName) => {
    let file = null;
    if (typeof input === 'string') file = input;
    else if (input && typeof input === 'object' && !Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
      file = input.path || input.file || input.filePath || null;
      if (!file && (input.buffer || input.data)) {
        const saved = await saveAttachmentFile(workspace, input.name || maybeName || 'audio.wav',
          Buffer.from(input.buffer || input.data));
        file = saved.path;
      }
    }
    if (!file && (Buffer.isBuffer(input) || input instanceof Uint8Array)) {
      const saved = await saveAttachmentFile(workspace, maybeName || 'audio.wav', Buffer.from(input));
      file = saved.path;
    }
    if (!file) throw new Error('STTに渡す音声ファイルが特定できませんでした');
    return stt.recognize(file);
  };
  recognize.recognize = recognize;
  return recognize;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  applyKeepAwake(); // onlyDuringTask=false の常時回避を起動直後から効かせる
});
app.on('window-all-closed', () => {
  guiClient?.stop();
  stopKeepAwakeBlocker();
  if (process.platform !== 'darwin') app.quit();
});

// --- スリープ/画面オフ回避（powerSaveBlocker） ---
// prevent-display-sleep: 画面オフ＋システムスリープを防ぐ
// prevent-app-suspension: システムスリープのみ防ぐ（画面は消える）
// 手動ロック（Win+L等）や蓋閉じ・電源ボタンは止められない。
let keepAwakeBlockerId = null;
let keepAwakeBlockerType = null;
let runningTaskCount = 0;

function keepAwakeStatus() {
  const settings = normalizeKeepAwake(loadConfig().keepAwake);
  return {
    active: keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId),
    type: keepAwakeBlockerType,
    settings,
    taskRunning: runningTaskCount > 0,
  };
}

function stopKeepAwakeBlocker() {
  if (keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
    powerSaveBlocker.stop(keepAwakeBlockerId);
  }
  keepAwakeBlockerId = null;
  keepAwakeBlockerType = null;
}

function applyKeepAwake() {
  const settings = normalizeKeepAwake(loadConfig().keepAwake);
  const want = shouldKeepAwake(settings, runningTaskCount > 0);
  const type = settings.preventDisplaySleep ? 'prevent-display-sleep' : 'prevent-app-suspension';
  if (!want) {
    stopKeepAwakeBlocker();
  } else if (keepAwakeBlockerId === null || keepAwakeBlockerType !== type
    || !powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
    stopKeepAwakeBlocker();
    keepAwakeBlockerId = powerSaveBlocker.start(type);
    keepAwakeBlockerType = type;
  }
  return keepAwakeStatus();
}

function gui() {
  if (!platformInfo.capabilities.gui) {
    throw new Error(platformInfo.capabilities.guiNote);
  }
  guiClient ??= createGuiClient();
  return guiClient;
}

function screenshotDir(workspace) {
  if (!workspace) throw new Error('ワークスペースが未設定です');
  return path.join(path.resolve(workspace), '.kinomi');
}

async function listScreenshots(workspace) {
  const dir = screenshotDir(workspace);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^screenshot-.+\.png$/i.test(entry.name)) continue;
    const absolutePath = path.join(dir, entry.name);
    const stat = await fs.stat(absolutePath);
    items.push({
      name: entry.name,
      path: absolutePath,
      relativePath: `.kinomi/${entry.name}`,
      mime: 'image/png',
      size: stat.size,
      savedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    });
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(({ mtimeMs, ...item }) => item);
}

async function readScreenshot(workspace, name) {
  const base = path.basename(String(name || ''));
  if (!/^screenshot-.+\.png$/i.test(base)) throw new Error('スクリーンショット名が不正です');
  const absolutePath = path.join(screenshotDir(workspace), base);
  const data = await fs.readFile(absolutePath);
  const stat = await fs.stat(absolutePath);
  return {
    name: base,
    path: absolutePath,
    relativePath: `.kinomi/${base}`,
    mime: 'image/png',
    size: stat.size,
    savedAt: stat.mtime.toISOString(),
    dataUrl: `data:image/png;base64,${data.toString('base64')}`,
  };
}

async function captureDesktop(workspace) {
  const shot = await gui().screenshot();
  const base64 = shot?.pngBase64 || shot?.base64 || '';
  if (!base64) throw new Error('スクリーンショットデータが返りませんでした');
  const dir = screenshotDir(workspace);
  await fs.mkdir(dir, { recursive: true });
  const name = `screenshot-${Date.now()}.png`;
  const absolutePath = path.join(dir, name);
  const data = Buffer.from(base64, 'base64');
  await fs.writeFile(absolutePath, data);
  return {
    name,
    path: absolutePath,
    relativePath: `.kinomi/${name}`,
    mime: 'image/png',
    size: data.length,
    width: shot.width || null,
    height: shot.height || null,
    savedAt: new Date().toISOString(),
    dataUrl: `data:image/png;base64,${base64}`,
  };
}

// keepAwakeStatus は保存対象ではない一時情報。preloadを増やさず既存IPCに載せて返す。
const ANSWER_LANGUAGES = ['ja', 'en', 'zh', 'ko', 'auto'];
const normalizeLanguage = (v) => (ANSWER_LANGUAGES.includes(v) ? v : 'ja');
const JAPANESE_TONES = ['keigo', 'tame', 'kansai'];
const normalizeJapaneseTone = (v) => (JAPANESE_TONES.includes(v) ? v : 'keigo');

// --- 接続先サーバーとLLM強制適用 ---
// トークンと強制LLMのapiKeyはmain側だけが持つ。rendererへは
// hasToken 等の状態と、強制中の baseUrl / model だけを返す。

function forcedLlmCacheFile() {
  return configModule.forcedLlmCachePath?.()
    || path.join(path.dirname(configPath()), 'forced-llm-cache.json');
}

function loadServerRegistry(config = loadConfig()) {
  return normalizeServerRegistry(config.servers);
}

function persistServerRegistry(registry) {
  const config = loadConfig();
  config.servers = normalizeServerRegistry(registry);
  saveConfig(config);
  return config.servers;
}

// rendererへ渡す形。tokenは除去し、保存有無だけを hasToken で伝える。
function publicServer(server) {
  const { token, ...rest } = server;
  return { ...rest, hasToken: Boolean(token), hasDeviceId: Boolean(server.deviceId) };
}

function publicRegistry(registry) {
  const normalized = normalizeServerRegistry(registry);
  return {
    servers: normalized.servers.map(publicServer),
    activeServerId: normalized.activeServerId,
  };
}

// タイムアウト付きJSON取得。ネットワーク失敗は例外、HTTPエラーは { ok:false } で返す。
async function fetchServerJson(url, { method = 'GET', token = '', body, timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
    return { ok: response.ok, status: response.status, payload };
  } finally {
    clearTimeout(timer);
  }
}

function serverErrorMessage(result, fallback) {
  const detail = result?.payload?.error || result?.payload?.message || '';
  return detail ? `${result.status}: ${detail}` : `${fallback}（HTTP ${result?.status}）`;
}

// 未ログイン使用（allowGuestUse）等の公開設定。到達できない場合は reachable:false。
async function fetchPublicSettings(server) {
  try {
    const result = await fetchServerJson(`${server.url}/api/public/settings`);
    if (!result.ok) {
      return { reachable: true, allowSignup: null, allowGuestUse: null, status: result.status };
    }
    return {
      reachable: true,
      allowSignup: Boolean(result.payload?.allowSignup),
      allowGuestUse: Boolean(result.payload?.allowGuestUse),
    };
  } catch {
    return { reachable: false, allowSignup: null, allowGuestUse: null };
  }
}

// 実際に使うLLMを決める。admin強制が最優先で、取得できない場合は
// キャッシュ、それも無ければローカル設定へフォールバックする（forced-llm.js）。
// 未ログインでも取得を試行する（allowGuestUse=true のサーバーでは
// 未ログインでも強制設定が返る。false の場合は取得できず
// ローカル/キャッシュへフォールバックし、noticeで知らせる）。
async function resolveLlmForConfig(config) {
  const registry = loadServerRegistry(config);
  const server = activeServer(registry);
  let cache = null;
  try { cache = readForcedLlmCache(forcedLlmCacheFile()); } catch { cache = null; }
  const resolved = await resolveEffectiveLlm({
    localLlm: config.llm,
    server,
    fetchImpl: fetch,
    timeoutMs: 8000,
    cache,
    saveCache: (entry) => {
      try { writeForcedLlmCache(forcedLlmCacheFile(), entry); } catch { /* キャッシュ保存失敗でも実行は続ける */ }
    },
  });
  return { registry, server, resolved };
}

function forcedLlmStatusOf(server, resolved) {
  const forced = Boolean(resolved?.forced);
  return {
    forced,
    source: resolved?.source || 'local',
    // 強制中でないときはローカルの接続先をここへ出さない（設定欄側で表示する）。
    baseUrl: forced ? String(resolved?.llm?.baseUrl || '') : '',
    model: forced ? String(resolved?.llm?.model || '') : '',
    notice: String(resolved?.notice || ''),
    serverName: server.name,
  };
}

// notice（キャッシュfallback等）をログ表示用にrendererへ通知する。
function notifyForcedLlmNotice(resolved) {
  if (!resolved?.notice || !win || win.isDestroyed()) return;
  win.webContents.send('forced-llm:notice', {
    notice: String(resolved.notice),
    forced: Boolean(resolved.forced),
    source: resolved.source || 'local',
  });
}

// rendererへ返すサーバー状態一式（秘密値は含まない）。
// 切替・ログイン・ログアウトのたびに強制設定と公開設定を取り直す。
async function serverState(config = loadConfig()) {
  const { registry, server, resolved } = await resolveLlmForConfig(config);
  const serverPublicSettings = await fetchPublicSettings(server);
  return {
    servers: publicRegistry(registry),
    forcedLlmStatus: forcedLlmStatusOf(server, resolved),
    serverPublicSettings,
  };
}


// renderer入力のサーバーURLを検証する。スキーム省略時は https:// を補う。
function normalizeInputServerUrl(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`;
  try {
    return normalizeServerUrl(candidate);
  } catch {
    throw new Error('サーバーURLが不正です（http:// または https:// のURLを入力してください）');
  }
}

ipcMain.handle('servers:list', () => serverState());
ipcMain.handle('servers:refresh-forced-llm', () => serverState());
ipcMain.handle('servers:add', async (_e, input) => {
  const url = normalizeInputServerUrl(input?.url);
  persistServerRegistry(addServer(loadServerRegistry(), { name: input?.name, url }));
  return serverState();
});
ipcMain.handle('servers:update', async (_e, input) => {
  const registry = loadServerRegistry();
  const id = input?.id || registry.activeServerId;
  const url = normalizeInputServerUrl(input?.url);
  // URL変更時は updateServer 側で旧トークン等が消える。
  persistServerRegistry(updateServer(registry, id, { name: input?.name, url }));
  return serverState();
});
ipcMain.handle('servers:remove', async (_e, id) => {
  persistServerRegistry(removeServer(loadServerRegistry(), id));
  return serverState();
});
ipcMain.handle('servers:select', async (_e, id) => {
  persistServerRegistry(selectServer(loadServerRegistry(), id));
  return serverState(); // 切替後は強制設定を取り直す
});
// 接続テスト: 未認証で /healthz を叩き、到達可否だけを返す（トークンは送らない）。
ipcMain.handle('servers:test', async (_e, rawUrl) => {
  const url = normalizeInputServerUrl(rawUrl);
  try {
    const result = await fetchServerJson(`${url}/healthz`);
    if (result.ok && result.payload?.ok) {
      return { ok: true, url, message: `接続できました（${url}）` };
    }
    if (result.ok) {
      return { ok: false, url, message: `到達しましたが、Kinomiサーバーの応答ではありません（${url}）` };
    }
    return { ok: false, url, message: `到達しましたが応答が異常です（HTTP ${result.status} / ${url}）` };
  } catch (err) {
    return {
      ok: false,
      url,
      message: `接続できませんでした（${url}）: ${err.name === 'AbortError' ? 'タイムアウト' : err.message}`,
    };
  }
});
ipcMain.handle('servers:login', async (_e, { username, password } = {}) => {
  const registry = loadServerRegistry();
  const server = activeServer(registry);
  const name = String(username || '').trim();
  if (!name || !password) throw new Error('ユーザー名とパスワードを入力してください');
  // ログイン試行に旧トークンは付けない。
  const result = await fetchServerJson(`${server.url}/api/login`, {
    method: 'POST',
    body: { username: name, password: String(password) },
  });
  if (!result.ok) throw new Error(serverErrorMessage(result, 'ログインに失敗しました'));
  const token = result.payload?.token || result.payload?.accessToken || '';
  if (!token) throw new Error('サーバーからトークンが返りませんでした');
  // トークンはログインしたサーバーの分としてだけ保存し、rendererへは返さない。
  persistServerRegistry(setServerSession(registry, server.id, {
    token,
    username: result.payload?.user?.username || name,
  }));
  return { ...(await serverState()), user: result.payload?.user || null };
});
ipcMain.handle('servers:logout', async () => {
  const registry = loadServerRegistry();
  // 消すのは選択中サーバーのトークンだけ（他サーバーのログイン状態は保持）。
  persistServerRegistry(setServerSession(registry, registry.activeServerId, { token: '' }));
  return serverState();
});
ipcMain.handle('servers:register-device', async () => {
  const registry = loadServerRegistry();
  const server = activeServer(registry);
  if (!server.token) throw new Error('先にログインしてください');
  const result = await fetchServerJson(`${server.url}/api/devices`, {
    method: 'POST',
    token: server.token,
    body: {
      name: `Kinomi Electron (${process.platform})`,
      platform: process.platform,
      role: 'execution',
    },
  });
  if (!result.ok) throw new Error(serverErrorMessage(result, 'デバイス登録に失敗しました'));
  const deviceId = result.payload?.device?.id || result.payload?.id || result.payload?.deviceId || '';
  if (deviceId) {
    // デバイス登録IDは選択中サーバーの分として保存する。
    // deviceToken は保存先が登録簿の形に無いため保持せず、rendererへも返さない。
    persistServerRegistry(setServerSession(registry, server.id, { deviceId: String(deviceId) }));
  }
  return { ...(await serverState()), deviceId: String(deviceId || '') };
});
ipcMain.handle('about:open', async () => {
  const aboutPath = path.join(__dirname, '..', 'web', 'about.html');
  await shell.openExternal(pathToFileURL(aboutPath).href);
  return true;
});

ipcMain.handle('config:get', async () => {
  const config = loadConfig();
  const state = await serverState(config);
  const { servers: _rawServers, ...rest } = config;
  return {
    ...rest,
    // servers はトークンを除去した形。forcedLlmStatus にもapiKeyは含めない。
    servers: state.servers,
    forcedLlmStatus: state.forcedLlmStatus,
    serverPublicSettings: state.serverPublicSettings,
    language: normalizeLanguage(config.language),
    japaneseTone: normalizeJapaneseTone(config.japaneseTone),
    keepAwakeStatus: keepAwakeStatus(),
    platformInfo,
    platformSummary: formatPlatform(platformInfo),
  };
});
ipcMain.handle('config:save', (_e, config) => {
  const {
    keepAwakeStatus: _ignored, platformInfo: _ignoredPlatform,
    platformSummary: _ignoredSummary,
    // servers はrenderer入力で上書きしない（トークンを保持する既存登録簿を残す）。
    servers: _ignoredServers, forcedLlmStatus: _ignoredForced,
    serverPublicSettings: _ignoredPublic,
    ...rest
  } = config || {};
  rest.servers = loadServerRegistry();
  rest.language = normalizeLanguage(rest.language);
  rest.japaneseTone = normalizeJapaneseTone(rest.japaneseTone);
  rest.context = normalizeContextSettings(rest.context);
  saveConfig(rest);
  return applyKeepAwake(); // 設定変更を即反映し、現在の状態を返す
});
ipcMain.handle('tasks:list', () => loadTasks());

// コンテキスト圧縮: 使用量表示と手動圧縮。二重実行は main 側でも防ぐ。
let contextCompacting = false;
ipcMain.handle('context:usage', (_e, history) => {
  const config = loadConfig();
  return contextUsage(Array.isArray(history) ? history : [], config.context);
});
ipcMain.handle('context:compact', async (_e, history) => {
  if (contextCompacting) throw new Error('コンテキスト圧縮を実行中です');
  contextCompacting = true;
  try {
    const config = loadConfig();
    const settings = normalizeContextSettings(config.context);
    const messages = (Array.isArray(history) ? history : [])
      .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string');
    // 圧縮もadmin強制LLMを優先する（キャッシュfallback含む）。
    const { resolved } = await resolveLlmForConfig(config);
    notifyForcedLlmNotice(resolved);
    const result = await compactMessages({
      messages, settings, llm: resolved.llm, force: true,
    });
    if (result.compacted) {
      try { appendContextArchive(contextArchivePath(), result.archiveEntry, settings); } catch { /* 保存失敗でも圧縮結果は返す */ }
    }
    return {
      history: result.messages,
      compacted: result.compacted,
      report: result.report,
      text: formatCompactionReport(result.report),
      usage: contextUsage(result.messages, settings),
      forcedLlmNotice: String(resolved.notice || ''),
    };
  } finally {
    contextCompacting = false;
  }
});
const reminderStore = () => createReminderStore(path.join(path.dirname(configPath()), 'reminders.json'));
ipcMain.handle('reminders:list', () => reminderStore().list());
ipcMain.handle('reminders:add', (_e, text) => {
  const parsed = parseReminderText(text);
  return reminderStore().add(parsed);
});
ipcMain.handle('reminders:complete', (_e, id) => reminderStore().complete(id));
const workfolderStore = () => createWorkfolderStore(
  path.join(path.dirname(configPath()), 'workfolders.json'),
);

async function requireWorkfolder(folder) {
  const normalized = normalizeFolderPath(folder);
  if (!normalized) throw new Error('ワークフォルダが未設定です');
  let stat;
  try {
    stat = await fs.stat(normalized);
  } catch {
    throw new Error(`ワークフォルダが存在しません: ${normalized}`);
  }
  if (!stat.isDirectory()) throw new Error(`ワークフォルダがフォルダではありません: ${normalized}`);
  return normalized;
}

ipcMain.handle('workspace:pick', async (_e, defaultPath) => {
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath ? normalizeFolderPath(defaultPath) : undefined,
  });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('workfolders:list', () => ({
  ...workfolderStore().list(),
  defaultWorkspace: loadConfig().workspace || '',
}));
ipcMain.handle('workfolders:info', (_e, folder) => workfolderStore().info(folder));
ipcMain.handle('workfolders:remember', (_e, folder) => workfolderStore().remember(folder));
ipcMain.handle('workfolders:toggle-favorite', (_e, folder) => workfolderStore().toggleFavorite(folder));
ipcMain.handle('workfolders:remove-recent', (_e, folder) => workfolderStore().removeRecent(folder));
ipcMain.handle('workfolders:create', async (_e, { parent, name } = {}) => {
  const parentPath = await requireWorkfolder(parent);
  return workfolderStore().create(parentPath, name);
});
const folderArg = (folder) => normalizeFolderPath(folder) || loadConfig().workspace;
ipcMain.handle('uploads:list', async (_e, folder) => {
  const workspace = folderArg(folder);
  return workspace ? listUploads({ workspace }) : [];
});
ipcMain.handle('desktop:capture', async (_e, folder) => captureDesktop(folderArg(folder)));
ipcMain.handle('desktop:screenshots', async (_e, folder) => {
  const workspace = folderArg(folder);
  return workspace ? listScreenshots(workspace) : [];
});
ipcMain.handle('desktop:screenshot:read', async (_e, name, folder) => readScreenshot(folderArg(folder), name));

ipcMain.handle('approval:answer', (_e, { id, approved }) => {
  const resolve = pendingApprovals.get(id);
  if (resolve) {
    pendingApprovals.delete(id);
    resolve(approved);
  }
  return true;
});

ipcMain.handle('task:start', async (_e, payload) => {
  runningTaskCount += 1;
  applyKeepAwake();
  try {
    return await startTask(payload);
  } finally {
    runningTaskCount = Math.max(0, runningTaskCount - 1);
    applyKeepAwake();
  }
});

async function startTask(payload) {
  const config = loadConfig();
  // ログインの有無に関わらずタスク実行できる。LLMはadmin強制を最優先し、
  // 取得できない場合はキャッシュ、それも無ければローカル設定を使う。
  const { resolved } = await resolveLlmForConfig(config);
  notifyForcedLlmNotice(resolved);
  const effectiveLlm = resolved.llm;
  if (!effectiveLlm?.model) throw new Error('モデル名が未設定です');

  // 旧形式（指示文だけの文字列）も受け付ける。
  const request = typeof payload === 'string' ? { instruction: payload } : (payload || {});
  const attachmentsInput = Array.isArray(request.attachments) ? request.attachments : [];
  // 雑談・その場の返答は素通し。添付なしの雑談はワークフォルダ未設定でも返答する。
  const passthroughEnabled = config.chatPassthrough?.enabled !== false;
  const isChat = passthroughEnabled && attachmentsInput.length === 0
    && classifyInstruction(String(request.instruction || ''), { hasAttachments: false }).route === 'chat';
  // タスクごとのワークフォルダ指定。無ければ設定の既定を使う（既定は書き換えない）。
  const workspace = isChat && !(request.workspace || config.workspace)
    ? ''
    : await requireWorkfolder(request.workspace || config.workspace);
  if (workspace) workfolderStore().remember(workspace);
  if (attachmentsInput.length > MAX_ATTACHMENTS) {
    throw new Error(`添付ファイルは${MAX_ATTACHMENTS}件までです`);
  }

  const stt = buildStt(config, workspace);
  const attachments = [];
  const contextSections = [];
  for (const item of attachmentsInput) {
    const name = item?.name || 'attachment';
    const buffer = decodeBase64Input(item);
    let classified = null;
    try { classified = classifyAttachment(name, buffer); } catch { /* 種類不明として続行 */ }
    const kind = kindOf(classified, name);

    if (isImageKind(kind, name)) {
      const saved = await saveUpload({
        workspace,
        name,
        mime: item?.mime || '',
        dataBase64: buffer.toString('base64'),
      });
      attachments.push({ ...saved, kind: 'image', chars: 0, truncated: false });
      contextSections.push(`- ${saved.relativePath} (画像, ${saved.mime}, ${saved.size} bytes)`);
      continue;
    }

    const saved = await saveAttachmentFile(workspace, name, buffer);
    const record = {
      ...saved, kind, mime: item?.mime || '', chars: 0, truncated: false,
    };
    try {
      const extracted = await extractContext(
        { name, buffer },
        { maxChars: MAX_CONTEXT_CHARS_PER_FILE, stt },
      );
      const text = typeof extracted === 'string' ? extracted : (extracted?.text ?? '');
      record.kind = kindOf(extracted, name) === 'file' ? kind : kindOf(extracted, name);
      record.chars = text.length;
      record.totalChars = extracted?.totalChars ?? extracted?.originalChars ?? text.length;
      record.truncated = Boolean(extracted?.truncated)
        || (record.totalChars > text.length);
      const note = typeof extracted === 'object' ? (extracted?.note || extracted?.meta?.note || extracted?.message || '') : '';
      const header = `### 添付ファイル: ${name}（${record.kind}、保存先 ${saved.relativePath}）`
        + (record.truncated
          ? `\n※切り詰めあり: 全${record.totalChars}文字中 ${text.length}文字のみ含めています`
          : `\n※全${text.length}文字を含めています`);
      const audioLine = isAudioKind(record.kind, name)
        ? `\n※${AUDIO_NOTE}`
          + (stt ? '（STTコマンドで文字起こししました）'
            : '（STTコマンド未設定のため文字起こしできていません。設定画面でSTTコマンドを登録してください）')
        : '';
      contextSections.push(
        `${header}${audioLine}${note ? `\n※${note}` : ''}\n\n${text || '（抽出できるテキストがありませんでした）'}`,
      );
    } catch (err) {
      record.error = err.message;
      const audioLine = isAudioKind(kind, name) ? `\n※${AUDIO_NOTE}` : '';
      contextSections.push(
        `### 添付ファイル: ${name}（${kind}、保存先 ${saved.relativePath}）${audioLine}`
        + `\n※コンテキスト抽出に失敗しました: ${err.message}`,
      );
    }
    attachments.push(record);
  }

  const baseInstruction = String(request.instruction || '').trim()
    || (attachments.length ? '添付ファイルを確認してください' : '');
  if (!baseInstruction) throw new Error('指示が空です');
  const instruction = attachments.length
    ? `${baseInstruction}\n\n## 添付ファイルのコンテキスト\n${contextSections.join('\n\n')}`
      + '\n\n画像内容の確認が必要な場合は、上記パスの画像を参照してください。'
    : baseInstruction;

  const state = await runTask({
    instruction,
    workspace,
    llm: effectiveLlm,
    permissionSettings: config.permissions,
    webhooks: config.webhooks,
    webhookPermissions: config.webhookPermissions,
    alarm: config.alarm,
    chatPassthrough: config.chatPassthrough,
    language: normalizeLanguage(config.language),
    japaneseTone: normalizeJapaneseTone(config.japaneseTone),
    platformInfo,
    hasAttachments: attachments.length > 0,
    history: Array.isArray(request.history) ? request.history : [],
    contextSettings: config.context,
    unitLimits: config.unitLimits,
    approvalTimeoutMs: config.approvalTimeoutMs,
    maxSteps: config.maxSteps,
    requestApproval: ({ command, purpose, description, reasons, cwd }) => new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      pendingApprovals.set(id, resolve);
      win.webContents.send('approval:request', {
        id, command, purpose, description: description || '', reasons, cwd,
        timeoutMs: config.approvalTimeoutMs,
      });
    }),
    onEvent: (event) => {
      // 将来vision対応モデルへimage_url化できるよう、パスとMIMEをタスク状態へ残す。
      event.state.attachments = attachments;
      event.state.workspace = workspace;
      saveTask(event.state);
      win.webContents.send('task:event', { ...event, keepAwakeStatus: keepAwakeStatus() });
    },
  });
  state.attachments = attachments;
  state.workspace = workspace;
  saveTask(state);
  return state;
}
