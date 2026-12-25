// Kinomi Remote: ブラウザ/Android(Capacitor)共通の操作クライアント。
// 外部依存なし。サーバーAPIの契約は src/remote.js と同じ。
// 接続先サーバーは複数登録でき、ログイン状態（トークン・デバイスID）は
// サーバーごとに分離して保持する（servers.js の登録簿を localStorage に保存）。
import {
  normalizeServerUrl,
  normalizeServerRegistry,
  addServer,
  updateServer,
  removeServer,
  selectServer,
  activeServer,
  setServerSession,
} from './servers.js';
import { classifyInstruction } from './router.js';
import { renderMarkdown } from './markdown.js';

const $ = (id) => document.getElementById(id);

// ---- 接続先サーバー登録簿 ----
// 旧形式（kinomi.serverUrl / kinomi.token / kinomi.deviceId）は初回だけ
// 登録簿へ引き継ぎ、引き継いだら旧キーは消す（トークンの二重保持を避ける）。
function loadServerRegistry() {
  const raw = localStorage.getItem('kinomi.servers');
  const legacy = {
    serverUrl: localStorage.getItem('kinomi.serverUrl') || '',
    token: localStorage.getItem('kinomi.token') || '',
    deviceId: localStorage.getItem('kinomi.deviceId') || '',
  };
  const registry = normalizeServerRegistry(raw, legacy);
  localStorage.setItem('kinomi.servers', JSON.stringify(registry));
  if (legacy.serverUrl || legacy.token || legacy.deviceId) {
    localStorage.removeItem('kinomi.serverUrl');
    localStorage.removeItem('kinomi.token');
    localStorage.removeItem('kinomi.deviceId');
  }
  return registry;
}

let serverRegistry = loadServerRegistry();

function saveServerRegistry(registry) {
  serverRegistry = normalizeServerRegistry(registry);
  localStorage.setItem('kinomi.servers', JSON.stringify(serverRegistry));
  return serverRegistry;
}

function currentServer() {
  return activeServer(serverRegistry);
}

// token / deviceId は常に「選択中サーバー」のものを読み書きする。
// 切替時に別サーバーのトークンを送らないための要。
const store = {
  get serverUrl() { return currentServer().url; },
  get token() { return currentServer().token || ''; },
  set token(v) {
    saveServerRegistry(setServerSession(serverRegistry, serverRegistry.activeServerId, { token: v || '' }));
  },
  get deviceId() { return currentServer().deviceId || ''; },
  set deviceId(v) {
    saveServerRegistry(setServerSession(serverRegistry, serverRegistry.activeServerId, { deviceId: v || '' }));
  },
  get alarmAuto() { return localStorage.getItem('kinomi.alarmAuto') !== '0'; }, // 既定ON
  set alarmAuto(v) { localStorage.setItem('kinomi.alarmAuto', v ? '1' : '0'); },
};

// ---- アラーム（alarm.js。Androidではネイティブ、ブラウザではWeb Audio） ----

async function ringAlarmNow(reason) {
  const alarm = window.KinomiAlarm;
  if (!alarm) { log('アラーム未読込のため鳴らせませんでした'); return; }
  try {
    const result = await alarm.ringAlarm({ seconds: 30 });
    log(`アラーム: ${reason}（${result.method}、${result.seconds}秒）`);
    setStatus('alarmStatus', `鳴らしています（${result.method}）`, 'ok');
  } catch (err) {
    log(`アラーム失敗: ${err.message}`);
    setStatus('alarmStatus', `失敗: ${err.message}`, 'err');
  }
}

function maybeRingAlarm(reason) {
  if (store.alarmAuto) ringAlarmNow(reason);
}

// ---- コンテキスト圧縮（履歴はこの端末に保持し、圧縮は実行デバイスへ依頼） ----
let contextCompacting = false;
function contextSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('kinomi.contextSettings') || '{}');
    return {
      enabled: saved.enabled !== false,
      limitTokens: Math.min(2000000, Math.max(1024, Number(saved.limitTokens) || 32768)),
      thresholdPercent: Math.min(100, Math.max(10, Number(saved.thresholdPercent) || 75)),
    };
  } catch {
    return { enabled: true, limitTokens: 32768, thresholdPercent: 75 };
  }
}
function saveContextSettings() {
  const settings = {
    enabled: $('contextEnabled').checked,
    limitTokens: Math.min(2000000, Math.max(1024, Number($('contextLimit').value) || 32768)),
    thresholdPercent: Math.min(100, Math.max(10, Number($('contextThreshold').value) || 75)),
  };
  localStorage.setItem('kinomi.contextSettings', JSON.stringify(settings));
  renderContextUsage();
  return settings;
}
function chatHistory() {
  try {
    const items = JSON.parse(localStorage.getItem('kinomi.chatHistory') || '[]');
    return Array.isArray(items) ? items.filter((m) => m && typeof m.content === 'string') : [];
  } catch { return []; }
}
// チャット履歴同期の状態（詳細は pullChatSync / pushChatSync）。
let chatSyncTimer = null;
let chatSyncPending = false;
let applyingChatSync = false; // サーバー取得分を反映中はpushし返さない
function saveChatHistory(items) {
  localStorage.setItem('kinomi.chatHistory', JSON.stringify(items.slice(-200)));
  renderContextUsage();
  if (typeof renderChat === 'function') renderChat();
  // ログイン中は送信・回答確定のたびにデバウンスpushする。
  // 未ログイン時は従来どおりローカルのみ。
  if (!applyingChatSync && typeof notifyChatChanged === 'function') {
    notifyChatChanged();
  }
}
// src/llm.js estimateTokens と同じ概算（CJK約1文字=1、他は約4文字=1）。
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
function renderContextUsage() {
  const el = $('contextUsage');
  if (!el) return;
  const settings = contextSettings();
  const history = chatHistory();
  const used = history.reduce((sum, m) => sum + estimateTokens(m.content) + 4, 0);
  const percent = Math.round(used / settings.limitTokens * 1000) / 10;
  el.textContent = `コンテキスト: 推定 ${used} / ${settings.limitTokens} トークン（${percent}%、履歴${history.length}件）`;
}
async function compactContext() {
  if (contextCompacting) return;
  const targetDeviceId = $('targetDevice').value || undefined;
  const compactTarget = (lastDevices || []).find((d) => d.id === targetDeviceId);
  if (!targetDeviceId || compactTarget?.role !== 'execution') {
    throw new Error('実行デバイスがありません。Browser/Androidは操作用で、圧縮を実行できません。Electron版Kinomiを実行デバイスとして登録してください');
  }
  contextCompacting = true;
  $('compactContextBtn').disabled = true;
  try {
    const settings = saveContextSettings();
    const history = chatHistory();
    await api('POST', '/api/relay', {
      toDeviceId: targetDeviceId,
      type: 'task',
      fromDeviceId: store.deviceId || undefined,
      payload: { instruction: '/compact', kind: 'context-compact', history, contextSettings: settings },
    });
    setStatus('taskStatus', 'コンテキスト圧縮を実行デバイスへ依頼しました', 'ok');
    log(`コンテキスト圧縮を依頼: 履歴${history.length}件`);
  } finally {
    contextCompacting = false;
    $('compactContextBtn').disabled = false;
    if (typeof renderAuthControls === 'function') renderAuthControls();
  }
}

let relayCursor = '';
let currentUser = null; // ログイン中ユーザー（role判定用）
let pollTimer = null;
const approvals = new Map(); // id -> { el, expiresAt, timer }

function log(message) {
  const el = $('log');
  const time = new Date().toLocaleTimeString('ja-JP');
  el.textContent = `[${time}] ${message}\n` + el.textContent;
}

function setStatus(id, message, kind = '') {
  const el = $(id);
  el.textContent = message;
  el.className = `status ${kind}`.trim();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// APIの宛先は入力欄ではなく、選択中サーバーの登録URL。
// 呼び出し時点のサーバーとそのトークンに固定し、途中で切り替えても
// 別サーバーのトークンを送らない。
function baseUrl() {
  return currentServer().url;
}

async function api(method, path, body) {
  const server = currentServer();
  const root = server.url;
  if (!root) throw new Error('サーバーURLを入力してください');
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (server.token) headers.Authorization = `Bearer ${server.token}`;
  const response = await fetch(`${root}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = text; } }
  if (!response.ok) {
    const detail = (payload && typeof payload === 'object' && (payload.error || payload.message))
      || (typeof payload === 'string' ? payload : '') || response.statusText;
    const err = new Error(`${response.status}: ${detail}`);
    err.status = response.status;
    err.body = payload;
    throw err;
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && 'data' in payload && Object.keys(payload).length <= 3
      // 同期レコード { data, updatedAt, version } は剥がさない
      && !('updatedAt' in payload) && !('version' in payload)) return payload.data;
  return payload;
}

function refreshConnStatus() {
  const server = currentServer();
  setStatus('connStatus',
    store.token ? `ログイン中（${server.name}）` : '',
    store.token ? 'ok' : '');
  const account = $('accountName');
  if (account) account.textContent = currentUser?.username || server.username
    || (store.token ? 'ログイン確認中…' : '');
  const top = $('topbarServer');
  if (top) top.textContent = server.name;
  const authName = $('authServerName');
  if (authName) authName.textContent = `${server.name}（${server.url}）`;
  if (typeof renderAuthView === 'function') renderAuthView();
}

// ---- 接続先サーバーの選択・追加・編集・削除・接続テスト ----

let serverStateSeq = 0; // 切替前の取得結果を後から表示しないための世代番号
let lastPublicSettings = null; // 選択中サーバーの { allowSignup, allowGuestUse }
let forcedLlmLocked = false; // admin強制LLMでモデル選択が固定されているか
let forcedLlmConfigured = null; // true=強制LLM設定済み / false=未設定 / null=未確認
let lastDevices = null; // 直近のデバイス一覧（null=未取得）

function renderServerControls() {
  const server = currentServer();
  $('serverSelect').innerHTML = serverRegistry.servers
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}（${escapeHtml(s.url)}）</option>`)
    .join('');
  $('serverSelect').value = server.id;
  $('serverName').value = server.name;
  $('serverUrl').value = server.url;
  $('username').value = server.username || '';
  $('password').value = '';
}

// サーバー切替時に、前サーバーのユーザー・管理・ライブラリ等の表示を残さない。
// トークンとデバイスIDはサーバーごとに保持したまま切り替える（消さない）。
function resetServerScopedState() {
  if (streamAbort) streamAbort.abort();
  pendingStatuses = [];
  currentUser = null;
  lastPublicSettings = null;
  forcedLlmConfigured = null;
  lastDevices = null;
  if (typeof renderLlmSetupBanner === 'function') renderLlmSetupBanner();
  if (typeof clearScheduleSyncLocal === 'function') clearScheduleSyncLocal();
  if (typeof clearChatSyncLocal === 'function') clearChatSyncLocal();
  $('adminSection').hidden = true;
  renderAdminTabVisibility(false);
  $('librarySection').hidden = true;
  $('notifySection').hidden = true;
  $('scheduleSection').hidden = true;
  $('tokenSection').hidden = true;
  libItems = [];
  resetLibraryForm();
  attachedImages = [];
  renderImageThumbs();
  $('deviceList').innerHTML = '';
  $('targetDevice').innerHTML = '';
  $('knowhowList').innerHTML = '';
  approvals.clear();
  renderApprovals();
  stopScreenshotAuto();
  if (screenshotTracker) screenshotTracker.clear();
  stopPolling();
  setStatus('publicSettingsStatus', 'サーバーの公開設定を確認中…');
  setStatus('forcedLlmStatus', '');
}

// 認証ヘッダなし・タイムアウト付きの軽いGET（公開設定・接続テスト用）。
async function fetchJsonNoAuth(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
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

// 選択中サーバーの公開設定（新規登録可否・未ログイン使用可否）を表示する。
async function refreshPublicSettings(server, seq) {
  try {
    const { ok, status, payload } = await fetchJsonNoAuth(`${server.url}/api/public/settings`);
    if (seq !== serverStateSeq) return null;
    if (!ok) throw new Error(`HTTP ${status}`);
    const settings = {
      allowSignup: Boolean(payload?.allowSignup),
      allowGuestUse: Boolean(payload?.allowGuestUse),
    };
    lastPublicSettings = settings;
    const lines = [
      `新規アカウント追加: ${settings.allowSignup ? '可' : '不可'}`
      + ` ／ 未ログイン使用: ${settings.allowGuestUse ? '可' : '不可'}`,
    ];
    if (!server.token && settings.allowGuestUse) {
      lines.push('未ログイン使用が許可されています。チャット／タスク実行は実行デバイス'
        + '（Electron/CLI）で利用でき、同期・ライブラリ等はログインが必要です。');
    } else if (!server.token) {
      lines.push('ログインが必要です。');
    }
    setStatus('publicSettingsStatus', lines.join(' '), 'ok');
    if (typeof renderSignupAvailability === 'function') renderSignupAvailability(settings);
    return settings;
  } catch (err) {
    if (seq !== serverStateSeq) return null;
    lastPublicSettings = null;
    setStatus('publicSettingsStatus',
      `サーバーの公開設定を取得できませんでした（${err.name === 'AbortError' ? 'タイムアウト' : err.message}）。`
      + '接続テストで到達可否を確認してください。', 'err');
    return null;
  }
}

// 選択中サーバーのLLM強制設定を secret=0 で取得して状態だけ表示する。
// apiKey は受け取らず、万一含まれていても表示しない。
// 未ログインでも試行する（allowGuestUse=true のサーバーでは取得できる）。
async function refreshForcedLlmStatus(server, seq) {
  try {
    const headers = { Accept: 'application/json' };
    if (server.token) headers.Authorization = `Bearer ${server.token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch(`${server.url}/api/me/llm-settings?secret=0`, {
        headers, signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (seq !== serverStateSeq) return;
    if (response.status === 401 || response.status === 403) {
      forcedLlmConfigured = null;
      setStatus('forcedLlmStatus',
        'LLM強制設定: ログイン後に確認できます（未ログイン使用が許可されていないサーバーでは取得できません）。');
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json().catch(() => null);
    if (seq !== serverStateSeq) return;
    if (data?.forced && String(data.baseUrl || '').trim()) {
      forcedLlmConfigured = true;
      const sel = $('modelSelect');
      if (sel) {
        sel.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = data.model || '';
        opt.textContent = `モデル: ${data.model || '(未指定)'}（admin固定）`;
        sel.appendChild(opt);
        forcedLlmLocked = true;
        sel.disabled = true;
      }
      setStatus('forcedLlmStatus',
        `LLM強制適用中: ${data.baseUrl || ''} / ${data.model || ''}`
        + `${data.hasApiKey ? '（APIキー設定済み）' : ''}（admin設定により固定）`, 'ok');
    } else {
      forcedLlmConfigured = false;
      const sel = $('modelSelect');
      if (sel) {
        sel.innerHTML = '<option value="">モデル: 実行デバイスのローカル設定</option>';
        forcedLlmLocked = false;
        sel.disabled = false;
      }
      setStatus('forcedLlmStatus', 'LLM強制適用: なし（各端末のローカル設定を使用します）。');
    }
  } catch (err) {
    if (seq !== serverStateSeq) return;
    forcedLlmConfigured = null;
    setStatus('forcedLlmStatus',
      `LLM強制設定を取得できませんでした（${err.name === 'AbortError' ? 'タイムアウト' : err.message}）。`, 'err');
  } finally {
    if (typeof renderAuthControls === 'function') renderAuthControls();
    renderLlmSetupBanner();
  }
}


// ---- LLM未設定時の設定導線バナー ----
// admin強制LLMが未設定で、オンラインの実行デバイスも無いと、指示を送っても
// 返事が来ない。その状態ではチャット上部に設定方法を案内する。
const LLM_SETUP_GUIDE_ADMIN = 'LLMがまだ設定されていません。管理者は 設定→管理者タブ で'
  + 'OpenAI互換APIのエンドポイントとモデルを設定してください。'
  + '実行デバイス側で設定する場合はElectron版Kinomiの設定画面から。';
const LLM_SETUP_GUIDE_NORMAL = 'LLMがまだ設定されていません。管理者に、設定→管理者タブで'
  + 'OpenAI互換APIのエンドポイントとモデルを設定するよう依頼してください。'
  + '実行デバイス側で設定する場合はElectron版Kinomiの設定画面から。';

function hasOnlineExecutor() {
  return Array.isArray(lastDevices)
    && lastDevices.some((d) => d.role === 'execution' && d.online);
}

function llmSetupMissing() {
  return Boolean(store.token) && forcedLlmConfigured === false
    && Array.isArray(lastDevices) && !hasOnlineExecutor();
}

function renderLlmSetupBanner() {
  const banner = $('llmSetupBanner');
  if (!banner) return;
  const show = llmSetupMissing();
  banner.hidden = !show;
  if (!show) return;
  const isAdmin = currentUser?.role === 'admin';
  $('llmSetupBannerText').textContent = isAdmin
    ? LLM_SETUP_GUIDE_ADMIN : LLM_SETUP_GUIDE_NORMAL;
  $('llmSetupOpenAdminBtn').hidden = !isAdmin;
}

// 送信前チェック。未設定のまま中継へ積んで無反応にしないため、送信を止めて案内する。
async function ensureLlmReadyForSend() {
  if (forcedLlmConfigured === null || lastDevices === null) {
    await refreshServerPublicState().catch(() => {});
    if (store.token) await refreshDevices().catch(() => {});
  }
  renderLlmSetupBanner();
  if (llmSetupMissing()) {
    throw new Error(currentUser?.role === 'admin'
      ? LLM_SETUP_GUIDE_ADMIN : LLM_SETUP_GUIDE_NORMAL);
  }
}

// 公開設定と強制LLM状態を取り直す（起動時・切替時・ログイン/ログアウト時・admin保存後）。
async function refreshServerPublicState() {
  const server = currentServer();
  const seq = ++serverStateSeq;
  await refreshPublicSettings(server, seq);
  await refreshForcedLlmStatus(server, seq);
}

// 選択中サーバーを有効化する: 表示リセット → 公開設定/強制LLM取得 →
// そのサーバーでログイン済みなら各セクションを読み直す。
async function activateCurrentServer() {
  resetServerScopedState();
  renderServerControls();
  refreshConnStatus();
  await refreshServerPublicState();
  if (!store.token) return;
  if (!await verifySession()) return;
  startPolling();
  await refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  await refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  await refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  await refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
  await refreshNotifySection().catch((e) => log(`通知設定取得失敗: ${e.message}`));
  await refreshTokenSection().catch((e) => log(`トークン使用量取得失敗: ${e.message}`));
}

async function switchServer(id) {
  if (id === serverRegistry.activeServerId) return;
  saveServerRegistry(selectServer(serverRegistry, id));
  setStatus('serverStatus', `「${currentServer().name}」に切り替えました`, 'ok');
  log(`接続先サーバー切替: ${currentServer().name}（${currentServer().url}）`);
  await activateCurrentServer();
}


// 入力欄のサーバーURLを検証する。スキーム省略時は https:// を補う。
function inputServerUrl() {
  const raw = $('serverUrl').value.trim();
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`;
  try {
    return normalizeServerUrl(candidate);
  } catch {
    throw new Error('サーバーURLが不正です（http:// または https:// のURLを入力してください）');
  }
}

async function addServerFromForm() {
  const url = inputServerUrl();
  saveServerRegistry(addServer(serverRegistry, { name: $('serverName').value, url }));
  setStatus('serverStatus', `「${currentServer().name}」を追加して選択しました`, 'ok');
  log(`接続先サーバー追加: ${currentServer().name}（${currentServer().url}）`);
  await activateCurrentServer();
}

// 名前・URLの編集を保存する。URLが変わった場合は旧トークンが消えるため
// 表示もリセットして取り直す。名前だけなら表示更新のみ。
async function saveServerEdit() {
  const before = currentServer();
  const url = inputServerUrl();
  saveServerRegistry(updateServer(serverRegistry, before.id, {
    name: $('serverName').value, url,
  }));
  if (url !== before.url) {
    setStatus('serverStatus',
      'サーバーURLを変更しました。旧URL用のログイン状態は消去されました。再度ログインしてください。', 'ok');
    log(`接続先サーバーURL変更: ${before.url} -> ${url}`);
    await activateCurrentServer();
  } else {
    renderServerControls();
    refreshConnStatus();
    setStatus('serverStatus', 'サーバー情報を保存しました', 'ok');
  }
}

async function removeCurrentServer() {
  const target = currentServer();
  if (!window.confirm(`サーバー「${target.name}」（${target.url}）を削除しますか？`
    + 'このサーバー用のログイン状態も消えます。')) return;
  saveServerRegistry(removeServer(serverRegistry, target.id));
  setStatus('serverStatus',
    `「${target.name}」を削除し、「${currentServer().name}」に切り替えました`, 'ok');
  log(`接続先サーバー削除: ${target.name}（${target.url}）`);
  await activateCurrentServer();
}

// 入力欄のURLへ未認証で /healthz を叩き、到達可否だけを表示する
// （ログイン試行はしない。トークンも送らない）。
async function testServerConnection() {
  const url = inputServerUrl();
  setStatus('serverStatus', `接続テスト中…（${url}）`);
  try {
    const { ok, status, payload } = await fetchJsonNoAuth(`${url}/healthz`);
    if (ok && payload?.ok) {
      setStatus('serverStatus', `接続できました（${url}）`, 'ok');
    } else if (ok) {
      setStatus('serverStatus', `到達しましたが、Kinomiサーバーの応答ではありません（${url}）`, 'err');
    } else {
      setStatus('serverStatus', `到達しましたが応答が異常です（HTTP ${status} / ${url}）`, 'err');
    }
  } catch (err) {
    setStatus('serverStatus',
      `接続できませんでした（${url}）: ${err.name === 'AbortError' ? 'タイムアウト' : err.message}`, 'err');
  }
}

// ログイン前に、入力欄で編集された名前・URLが未保存なら先に保存する
// （旧UIの「URL欄を書き換えてログイン」の感覚を壊さないため）。
// URL変更時は旧トークンが消え、表示もリセットされる。
async function applyPendingServerEdit() {
  const before = currentServer();
  const url = inputServerUrl();
  const name = $('serverName').value.trim();
  if (url === before.url && (!name || name === before.name)) return;
  const typedUsername = $('username').value;
  const typedPassword = $('password').value;
  saveServerRegistry(updateServer(serverRegistry, before.id, { name, url }));
  if (url !== before.url) {
    resetServerScopedState();
    log(`接続先サーバーURL変更: ${before.url} -> ${url}`);
  }
  renderServerControls();
  if (typedUsername) $('username').value = typedUsername;
  if (typedPassword) $('password').value = typedPassword;
}


// ---- 入口画面・サイドバー・ダイアログ制御 ----
let authMode = 'choice'; // choice | login | signup
let authOverlayOpen = false; // ログイン中に接続先サーバーを開いたとき

function showAuthForm(mode) {
  authMode = mode;
  $('authActions').hidden = mode !== 'choice';
  $('loginForm').hidden = mode !== 'login';
  $('signupForm').hidden = mode !== 'signup';
  const focusId = mode === 'login' ? 'username' : mode === 'signup' ? 'signupUsername' : '';
  if (focusId) $(focusId).focus();
}

// 未ログイン時に使えない操作は、無反応にせず disabled＋グレーアウト＋理由表示にする。
// ログイン/アカウント作成/接続先変更/テーマ切替/サイドバー開閉は対象外で常に反応する。
// 他の理由（モデル固定・圧縮中・口調の言語条件等）で無効化されていたものは、
// ログインしても勝手に有効化しないよう、ここで無効化した分だけを戻す。
const AUTH_REQUIRED_REASON = 'ログインすると使えます';
function renderAuthControls() {
  const loggedIn = Boolean(store.token);
  document.body.classList.toggle('logged-out', !loggedIn);
  const selector = '[data-auth-required], .history-item, [data-approve], [data-deny], [data-image-remove], '
    + 'dialog.app-dialog button:not([data-dialog-close]), '
    + 'dialog.app-dialog input, dialog.app-dialog select, dialog.app-dialog textarea';
  document.querySelectorAll(selector).forEach((el) => {
    if (!loggedIn) {
      if (!('authOriginalTitle' in el.dataset)) el.dataset.authOriginalTitle = el.title || '';
      if (!('authOriginalAriaLabel' in el.dataset)) {
        el.dataset.authOriginalAriaLabel = el.getAttribute('aria-label') || '';
      }
      if (!el.disabled) el.dataset.authDisabled = '1';
      el.disabled = true;
      el.title = AUTH_REQUIRED_REASON;
      const baseLabel = el.dataset.authOriginalAriaLabel
        || (el.textContent || '').trim() || el.placeholder || '';
      el.setAttribute('aria-label',
        baseLabel ? `${baseLabel}（${AUTH_REQUIRED_REASON}）` : AUTH_REQUIRED_REASON);
      el.setAttribute('aria-disabled', 'true');
      if (el.id === 'imageDropzone') el.tabIndex = -1;
    } else {
      if ('authOriginalTitle' in el.dataset) {
        if (el.dataset.authOriginalTitle) el.title = el.dataset.authOriginalTitle;
        else el.removeAttribute('title');
        delete el.dataset.authOriginalTitle;
      }
      if ('authOriginalAriaLabel' in el.dataset) {
        if (el.dataset.authOriginalAriaLabel) {
          el.setAttribute('aria-label', el.dataset.authOriginalAriaLabel);
        } else el.removeAttribute('aria-label');
        delete el.dataset.authOriginalAriaLabel;
      }
      el.removeAttribute('aria-disabled');
      if (el.id === 'imageDropzone') el.tabIndex = 0;
      if (el.dataset.authDisabled === '1') {
        el.disabled = false;
        delete el.dataset.authDisabled;
      }
      // 他の理由による無効化は維持する
      if (el.id === 'modelSelect' && forcedLlmLocked) el.disabled = true;
      if (el.id === 'compactContextBtn' && contextCompacting) el.disabled = true;
      if (el.id === 'japaneseTone') {
        el.disabled = $('answerLanguage')?.value !== 'ja';
      }
    }
  });
}

// 保存済みトークンの検証状態。checking の間もログイン表示を維持し、
// 未ログイン表示へ一瞬戻らないようにする。
let authState = store.token ? 'checking' : 'out';

async function verifySession() {
  if (!store.token) { authState = 'out'; renderAuthView(); return false; }
  authState = 'checking';
  renderAuthView();
  const serverId = serverRegistry.activeServerId;
  try {
    const me = await api('GET', '/api/me');
    if (serverId !== serverRegistry.activeServerId) return false;
    currentUser = me?.user || null;
    if (currentUser?.username) {
      saveServerRegistry(setServerSession(serverRegistry, serverId,
        { username: currentUser.username }));
    }
    authState = 'in';
    refreshConnStatus();
    return true;
  } catch (err) {
    if (serverId !== serverRegistry.activeServerId) return false;
    if (err.status === 401 || err.status === 403) {
      // 無効なトークンを残すと「ログイン中なのに使えない」状態になるため消す
      store.token = '';
      currentUser = null;
      authState = 'out';
      refreshConnStatus();
      setStatus('loginStatus',
        '保存されていたログインが無効でした。再度ログインしてください。', 'err');
      log('保存済みトークンが無効だったため未ログイン表示に戻しました');
      return false;
    }
    // 通信エラーではログアウトさせず、ログイン表示のまま理由を出す
    authState = 'in';
    refreshConnStatus();
    setStatus('connStatus', `ログイン確認に失敗しました（${err.message}）`, 'err');
    log(`ログイン確認失敗: ${err.message}`);
    return true;
  }
}

function renderAuthView() {
  const loggedIn = Boolean(store.token);
  renderAuthControls();
  renderLlmSetupBanner();
  const guest = $('sideGuest');
  const accountBox = $('sideAccount');
  if (guest) guest.hidden = loggedIn;
  if (accountBox) accountBox.hidden = !loggedIn;
  $('authView').hidden = loggedIn && !authOverlayOpen;
  $('authCloseBtn').hidden = !loggedIn;
  if (!loggedIn && authMode === 'choice') showAuthForm('choice');
}

function renderSignupAvailability(settings) {
  const allowed = !settings || settings.allowSignup;
  $('showSignupBtn').disabled = !allowed;
  const sideSignup = $('sideSignupBtn');
  if (sideSignup) sideSignup.disabled = !allowed;
  $('signupBtn').disabled = !allowed;
  $('signupNote').textContent = allowed
    ? '最初のアカウントを作成すると、そのアカウントが管理者になります。作成後は自動でログインして、そのままチャットへ進みます。'
    : 'このサーバーでは新規アカウント登録が無効化されています。管理者にアカウント作成を依頼してください。';
}

// 設定ダイアログのタブ。タブ内に設定項目をそのまま表示し、二重ダイアログにしない。
const SETTINGS_TABS = ['notify', 'token', 'devices', 'alarm', 'admin'];
let settingsTab = 'notify';

function selectSettingsTab(name) {
  // admin以外（タブ非表示）では管理者タブを選べない
  const adminTab = document.querySelector('[data-settings-tab="admin"]');
  if (!SETTINGS_TABS.includes(name) || (name === 'admin' && adminTab?.hidden)) {
    name = 'notify';
  }
  settingsTab = name;
  document.querySelectorAll('[data-settings-tab]').forEach((b) => {
    const active = b.dataset.settingsTab === name;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-settings-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== name;
  });
}

function renderAdminTabVisibility(show) {
  const adminTab = document.querySelector('[data-settings-tab="admin"]');
  if (adminTab) adminTab.hidden = !show;
  if (!show && settingsTab === 'admin') selectSettingsTab('notify');
}

function openSettings(name = settingsTab) {
  if (!store.token) return; // 未ログインでは設定ダイアログを開かない
  renderAuthControls();
  // 取得失敗で hidden のまま残ったセクションも、ダイアログ内では表示する
  for (const id of ['notifySection', 'tokenSection']) {
    const section = $(id);
    if (section) section.hidden = false;
  }
  selectSettingsTab(name);
  const dlg = $('settingsDialog');
  try {
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); }
    else dlg.setAttribute('open', '');
  } catch {
    dlg.setAttribute('open', '');
  }
}

function openDialog(name) {
  if (!store.token) return; // 未ログインでは設定系ダイアログを開かない
  // 設定系（通知・使用量・デバイス・アラーム・管理者）は設定ダイアログの該当タブを開く
  if (SETTINGS_TABS.includes(name)) { openSettings(name); return; }
  const dlg = document.querySelector(`dialog[data-dialog="${name}"]`);
  if (!dlg) return;
  if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); }
  else dlg.setAttribute('open', '');
}

function showPanel(name) {
  setSidebarOpen(false);
  document.querySelectorAll('[data-nav]').forEach((b) =>
    b.classList.toggle('active', b.dataset.nav === name));
  if (name !== 'chat') { openDialog(name); return; }
  document.querySelectorAll('dialog.app-dialog[open]').forEach((d) => d.close?.());
  $('instruction').focus();
}

// 生成中・実行デバイス待ち等のリアルタイム状態（履歴には保存しない表示専用）。
// kind: 'stream'（SSE生成中） | 'relay'（実行デバイス経路）
let pendingStatuses = [];
let streamAbort = null; // 生成停止用 AbortController

function elapsedText(startedAt, now = Date.now()) {
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  return sec < 60 ? `${sec}秒` : `${Math.floor(sec / 60)}分${sec % 60}秒`;
}

// ---- 実行デバイス経路の状態可視化・滞留検知 ----
const RELAY_STALL_MS = 2 * 60 * 1000;
const RELAY_PHASE_LABELS = {
  investigate: '調査', plan: '計画', implement: '実装', verify: '検証',
  report: '納品', chat: '対話',
};

function deviceCanExecute(device) {
  return device?.role === 'execution';
}

function relayIsStalled(item, now = Date.now()) {
  return item?.kind === 'relay'
    && ['waiting', 'running'].includes(item.state)
    && now - (item.lastEventAt || item.startedAt || now) >= RELAY_STALL_MS;
}

function relayStageLabel(item, now = Date.now()) {
  if (!item || item.kind !== 'relay') return '';
  if (item.state === 'sending') return '送信中';
  if (item.state === 'waiting') {
    return item.online ? '実行デバイス受信待ち' : '実行デバイス待ち（オフライン）';
  }
  if (item.state === 'running') {
    const phase = RELAY_PHASE_LABELS[item.phase] || item.phase;
    return phase ? `実行中（${phase}）` : '実行中';
  }
  if (item.state === 'done') return '完了';
  if (item.state === 'failed') return '失敗';
  if (item.state === 'cancelled') return 'キャンセル済み';
  return item.state || '状態不明';
}

function targetDeviceOptions(devices) {
  const list = Array.isArray(devices) ? devices : [];
  const executors = list.filter(deviceCanExecute);
  if (executors.length) {
    return executors.map((d) => ({
      value: d.id,
      label: `${d.name || d.id}${d.online ? '' : '（オフライン）'}`,
      disabled: false,
    }));
  }
  const operators = list.filter((d) => !deviceCanExecute(d));
  return [{
    value: '',
    label: operators.length
      ? '実行デバイスがありません（Browser/Androidは操作用）'
      : '（実行デバイスなし）',
    disabled: true,
  }, ...operators.map((d) => ({
    value: d.id,
    label: `${d.name || d.id}（操作用・実行できません）`,
    disabled: true,
  }))];
}

function pendingHtml(item) {
  const now = Date.now();
  const elapsed = `<span data-elapsed="${item.startedAt}">${elapsedText(item.startedAt, now)}</span>`;
  if (item.kind === 'stream') {
    if (item.state === 'error') {
      return `<div class="msg assistant error-msg"><div class="bubble md">`
        + `${item.content ? renderMarkdown(item.content) : ''}`
        + `<p>⚠ ${escapeHtml(item.error || '生成に失敗しました')}</p>`
        + `<br><button type="button" class="retry-btn" data-retry-stream>再送する</button>`
        + `</div></div>`;
    }
    const statusLabel = item.content ? '生成中…' : '考え中…';
    return `<div class="msg assistant"><div class="bubble md">`
      + `<div id="streamingBubbleText">${renderMarkdown(item.content)}</div>`
      + `<span class="stream-cursor" aria-hidden="true"></span>`
      + `<div class="stream-status"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>`
      + `<span id="streamingStatus"><span id="streamingStatusLabel">${statusLabel}</span> ${elapsed}</span>`
      + `<button type="button" class="stop-btn" data-stop-stream>生成を停止</button></div>`
      + `</div></div>`;
  }

  const device = escapeHtml(item.deviceName || '');
  const stage = relayStageLabel(item, now);
  const stalled = relayIsStalled(item, now);
  const lastEventAt = item.lastEventAt || item.startedAt;
  const lastElapsed = `<span data-elapsed="${lastEventAt}">${elapsedText(lastEventAt, now)}</span>`;
  const stageIndex = item.state === 'sending' ? 0
    : item.state === 'waiting' ? 1
      : item.state === 'running' ? 2 : 3;
  const stages = ['送信', '受信待ち', '実行中', item.state === 'failed' ? '失敗'
    : item.state === 'cancelled' ? 'キャンセル' : '完了'];
  const stageHtml = `<ol class="relay-stages" aria-label="実行段階">${stages.map((label, i) =>
    `<li class="${i < stageIndex ? 'done' : i === stageIndex ? 'current' : ''}">${label}</li>`).join('')}</ol>`;
  let textHtml;
  if (item.state === 'sending') textHtml = `送信中…（経過 ${elapsed}）`;
  else if (item.state === 'waiting') {
    textHtml = item.online
      ? `送信済み・実行デバイス「${device}」の受信待ち…（経過 ${elapsed}）`
      : `送信済み・実行デバイス待ち（オフライン）: 「${device}」がオンラインになると実行されます（経過 ${elapsed}）`;
  } else if (item.state === 'running') {
    textHtml = `実行デバイス「${device}」で${escapeHtml(stage)}…（経過 ${elapsed}）`
      + '。承認が必要な操作は承認要求カードに出ます。';
  } else if (item.state === 'done') {
    textHtml = `実行デバイスから完了通知を受けました（${elapsed}）`;
  } else if (item.state === 'failed') {
    textHtml = `実行デバイスから失敗通知を受けました（${elapsed}）`;
  } else if (item.state === 'cancelled') {
    textHtml = `この表示をキャンセルしました（${elapsed}）。`
      + 'すでに実行デバイスが受け取っていた場合、そちらの処理自体は止まらないことがあります。';
  } else textHtml = `${escapeHtml(stage)}（経過 ${elapsed}）`;

  const active = ['sending', 'waiting', 'running'].includes(item.state);
  const canRetry = stalled || ['failed', 'cancelled'].includes(item.state);
  const canDirect = canRetry && forcedLlmConfigured === true && !item.hasAttachments;
  const warning = stalled
    ? '<p class="relay-stall-warning" role="alert">⚠ 応答がありません。'
      + '実行デバイスがオフラインか、処理が止まっている可能性があります。</p>'
    : '';
  const actions = (active || canRetry)
    ? `<div class="relay-actions">`
      + (active ? `<button type="button" class="stop-btn" data-relay-cancel="${escapeHtml(item.id || '')}">キャンセル</button>` : '')
      + (canRetry ? `<button type="button" class="retry-btn" data-relay-resend="${escapeHtml(item.id || '')}">再送する</button>` : '')
      + (canDirect ? `<button type="button" class="retry-btn" data-relay-direct="${escapeHtml(item.id || '')}">LLMで直接生成</button>` : '')
      + '</div>'
    : '';
  return `<div class="msg assistant status-msg${stalled ? ' stalled' : ''}"><div class="bubble">`
    + `${active ? '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span> ' : ''}`
    + `${textHtml}${stageHtml}`
    + `<div class="relay-last-event">直近イベント: ${escapeHtml(item.lastEventLabel || '送信開始')}`
    + `（${lastElapsed}前）</div>${warning}${actions}</div></div>`;
}

function renderChat() {
  const history = chatHistory();
  const box = $('chatMessages');
  if (!box) return;
  $('chatEmpty').hidden = history.length > 0 || pendingStatuses.length > 0;
  box.innerHTML = history.map((m) => {
    const role = m.role === 'user' ? 'user' : 'assistant';
    return `<div class="msg ${role}"><div class="bubble md">${renderMarkdown(m.content)}</div></div>`;
  }).join('') + pendingStatuses.map(pendingHtml).join('');
  const users = history.filter((m) => m.role === 'user').slice(-12).reverse();
  $('historyList').innerHTML = users.length
    ? users.map((m) => `<button type="button" class="history-item" title="${escapeHtml(m.content)}">${escapeHtml(m.content)}</button>`).join('')
    : '<div class="empty" style="padding:4px 10px">まだ履歴がありません</div>';
  const scroll = $('chatScroll');
  if (scroll) scroll.scrollTop = scroll.scrollHeight;
  if (typeof renderAuthControls === 'function') renderAuthControls();
}

// 経過秒数を1秒ごとに更新する（生成中・デバイス待ちの表示用）
let lastRelayDeviceRefreshAt = 0;
setInterval(() => {
  document.querySelectorAll('[data-elapsed]').forEach((el) => {
    el.textContent = elapsedText(Number(el.dataset.elapsed));
  });
  let relayViewChanged = false;
  for (const item of pendingStatuses) {
    if (item.kind !== 'relay') continue;
    const stalled = relayIsStalled(item);
    if (Boolean(item.stallWarned) !== stalled) {
      item.stallWarned = stalled;
      relayViewChanged = true;
    }
  }
  if (relayViewChanged) renderChat();
  // 実行中表示のオンライン状態が古くならないよう、待ちがある間だけ定期更新する。
  if (store.token && pendingStatuses.some((x) => x.kind === 'relay'
    && ['waiting', 'running'].includes(x.state))
    && Date.now() - lastRelayDeviceRefreshAt >= 30000) {
    lastRelayDeviceRefreshAt = Date.now();
    refreshDevices().then(() => {
      let changed = false;
      for (const item of pendingStatuses) {
        if (item.kind !== 'relay' || !item.targetDeviceId) continue;
        const device = (lastDevices || []).find((d) => d.id === item.targetDeviceId);
        if (device && item.online !== Boolean(device.online)) {
          item.online = Boolean(device.online);
          changed = true;
        }
      }
      if (changed) renderChat();
    }).catch(() => {});
  }
  const item = pendingStatuses.find((x) => x.kind === 'stream' && x.state !== 'error');
  const labelEl = $('streamingStatusLabel');
  if (item && labelEl) {
    labelEl.textContent = item.content ? '生成中…' : '考え中…';
  }
}, 1000);

function newChat() {
  if (!store.token) return;
  if (streamAbort) streamAbort.abort();
  pendingStatuses = [];
  saveChatHistory([]);
  $('instruction').value = '';
  setStatus('taskStatus', '');
  showPanel('chat');
}

// アカウント作成。サーバーは作成と同時にトークンを返すので自動ログインになる。
// 最初の登録者はサーバー仕様で自動的にadminになる。
async function signup() {
  await applyPendingServerEdit();
  const username = $('signupUsername').value.trim();
  const password = $('signupPassword').value;
  if (!username) throw new Error('ユーザー名を入力してください');
  if (password.length < 8) throw new Error('パスワードは8文字以上にしてください');
  if (password !== $('signupPasswordConfirm').value) {
    throw new Error('確認用パスワードが一致しません');
  }
  const serverId = serverRegistry.activeServerId;
  const result = await api('POST', '/api/signup', { username, password });
  const token = result?.token || result?.accessToken;
  if (!token) throw new Error('サーバーからトークンが返りませんでした');
  saveServerRegistry(setServerSession(serverRegistry, serverId, {
    token, username: result?.user?.username || username,
  }));
  currentUser = result?.user || null;
  authState = 'in';
  $('signupPassword').value = '';
  $('signupPasswordConfirm').value = '';
  authOverlayOpen = false;
  refreshConnStatus();
  setStatus('signupStatus',
    currentUser?.role === 'admin'
      ? 'アカウントを作成しました（管理者としてログイン中）'
      : 'アカウントを作成しました', 'ok');
  log(`アカウント作成・ログイン: ${username}`);
  await refreshServerPublicState().catch(() => {});
  await refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  startPolling();
  await refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  await refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  await refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
  await refreshNotifySection().catch((e) => log(`通知設定取得失敗: ${e.message}`));
  await refreshTokenSection().catch((e) => log(`トークン使用量取得失敗: ${e.message}`));
  showPanel('chat');
}

async function login() {
  await applyPendingServerEdit();
  const serverId = serverRegistry.activeServerId;
  const result = await api('POST', '/api/login', {
    username: $('username').value.trim(),
    password: $('password').value,
  });
  const token = result?.token || result?.accessToken;
  if (!token) throw new Error('サーバーからトークンが返りませんでした');
  // トークンはログインしたサーバー（選択中）の分としてだけ保存する。
  saveServerRegistry(setServerSession(serverRegistry, serverId, {
    token,
    username: result?.user?.username || $('username').value.trim(),
  }));
  currentUser = result?.user || null;
  authState = 'in';
  $('password').value = '';
  refreshConnStatus();
  await refreshServerPublicState().catch(() => {});
  await refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  authOverlayOpen = false;
  refreshConnStatus();
  setStatus('loginStatus', 'ログインしました', 'ok');
  log('ログイン成功');
  showPanel('chat');
  startPolling();
  await refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  await refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  await refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
  await refreshNotifySection().catch((e) => log(`通知設定取得失敗: ${e.message}`));
  await refreshTokenSection().catch((e) => log(`トークン使用量取得失敗: ${e.message}`));
}

function logout() {
  if (streamAbort) streamAbort.abort();
  pendingStatuses = [];
  // 消すのは選択中サーバーのトークンだけ（他サーバーのログイン状態は保持）。
  store.token = '';
  currentUser = null;
  lastDevices = null;
  authState = 'out';
  // 別ユーザーのログイン時に前ユーザーの分を同期しないよう、ローカル分も消す
  if (typeof clearScheduleSyncLocal === 'function') clearScheduleSyncLocal();
  if (typeof clearChatSyncLocal === 'function') clearChatSyncLocal();
  $('adminSection').hidden = true;
  renderAdminTabVisibility(false);
  $('librarySection').hidden = true;
  $('notifySection').hidden = true;
  $('scheduleSection').hidden = true;
  $('tokenSection').hidden = true;
  libItems = [];
  resetLibraryForm();
  attachedImages = [];
  renderImageThumbs();
  stopScreenshotAuto();
  if (screenshotTracker) screenshotTracker.clear();
  stopPolling();
  authOverlayOpen = false;
  authMode = 'choice';
  refreshConnStatus();
  showAuthForm('choice');
  setStatus('loginStatus', 'ログアウトしました');
  log('ログアウト');
  // 未ログイン状態の公開設定・強制LLM表示（未ログイン使用の可否）を取り直す。
  refreshServerPublicState().catch(() => {});
}

async function registerThisDevice() {
  const platform = /Android/i.test(navigator.userAgent) ? 'android' : 'browser';
  const result = await api('POST', '/api/devices', {
    name: platform === 'android' ? 'Android (Kinomi Remote)' : 'Browser (Kinomi Remote)',
    platform,
    role: 'operator',
  });
  const id = result?.device?.id || result?.id || result?.deviceId;
  // デバイス登録IDも選択中サーバーの分として保存する。
  if (id) store.deviceId = String(id);
  setStatus('deviceStatus', `登録しました${id ? ` (id: ${id})` : ''}`, 'ok');
  log(`端末登録: ${id || '(idなし)'}`);
  await refreshDevices();
}

async function refreshDevices() {
  const devices = await api('GET', '/api/devices');
  const list = Array.isArray(devices) ? devices : (devices?.devices || []);
  lastDevices = list;
  renderLlmSetupBanner();
  $('deviceList').innerHTML = list.length
    ? list.map((d) => `<li class="card">
        <div class="title">${escapeHtml(d.name || d.id)}</div>
        <div class="meta">${escapeHtml([d.platform, d.role, d.online ? 'オンライン' : 'オフライン'].filter(Boolean).join(' / '))}</div>
        <div class="meta">id: ${escapeHtml(d.id)}</div>
      </li>`).join('')
    : '<li class="empty">デバイスがありません</li>';
  const previousTarget = $('targetDevice').value;
  const options = targetDeviceOptions(list);
  $('targetDevice').innerHTML = options.map((o) =>
    `<option value="${escapeHtml(o.value)}"${o.disabled ? ' disabled' : ''}>${escapeHtml(o.label)}</option>`).join('');
  if (options.some((o) => o.value === previousTarget && !o.disabled)) {
    $('targetDevice').value = previousTarget;
  }
}

// ---- ストリーミングチャット（雑談・質問はブラウザ単体で生成表示） ----
// サーバーの POST /api/chat/stream（SSE）を受け、deltaを逐次描画する。
// WebSocketではなくSSEなのは、依存なしサーバーで単方向配信には十分なため。
async function streamChat(instruction, messages) {
  const item = {
    kind: 'stream', state: 'waiting', content: '',
    startedAt: Date.now(), instruction, messages,
  };
  pendingStatuses = pendingStatuses.filter((x) => x.kind !== 'stream');
  pendingStatuses.push(item);
  renderChat();
  setStatus('taskStatus', '生成中…');
  const server = currentServer();
  streamAbort = new AbortController();
  let doneData = null;
  let errorMessage = '';
  try {
    const response = await fetch(`${server.url}/api/chat/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
      },
      body: JSON.stringify({ messages }),
      signal: streamAbort.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let detail = text;
      try { detail = JSON.parse(text)?.error || text; } catch { /* そのまま */ }
      throw new Error(`${response.status}: ${detail || response.statusText}`);
    }
    if (!response.body) throw new Error('ストリーミング応答を受け取れませんでした');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const handleEvent = (raw) => {
      let event = 'message';
      const dataLines = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) return;
      let data = null;
      try { data = JSON.parse(dataLines.join('\n')); } catch { return; }
      if (event === 'delta' && typeof data.content === 'string') {
        item.state = 'streaming';
        item.content += data.content;
        const el = $('streamingBubbleText');
        if (el) el.innerHTML = renderMarkdown(item.content);
        const scroll = $('chatScroll');
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
      } else if (event === 'done') {
        doneData = data;
        if (typeof data.content === 'string' && data.content) item.content = data.content;
      } else if (event === 'error') {
        errorMessage = data.message || '生成中にエラーが発生しました';
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        handleEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleEvent(buffer);
    if (errorMessage) throw new Error(errorMessage);
    if (!doneData) throw new Error('接続が途中で切れました（完了通知がありません）');
    const finalText = item.content || '（空の応答でした）';
    pendingStatuses = pendingStatuses.filter((x) => x !== item);
    saveChatHistory([...chatHistory(), { role: 'assistant', content: finalText }]);
    setStatus('taskStatus',
      `生成完了（${elapsedText(item.startedAt)}${doneData.usage
        ? ` / ${doneData.usage.totalTokens}トークン${doneData.usage.estimated ? '推定' : ''}` : ''}）`,
      'ok');
    log(`チャット応答完了: ${finalText.length}文字`);
  } catch (err) {
    item.state = 'error';
    item.error = err.name === 'AbortError'
      ? '生成を停止しました。'
      : `生成に失敗しました: ${err.message}`;
    renderChat();
    setStatus('taskStatus', item.error, 'err');
    log(`チャット生成失敗: ${err.message}`);
  } finally {
    streamAbort = null;
  }
}

function newRelayItem({ instruction, payload, target, hasAttachments }) {
  const now = Date.now();
  return {
    id: `relay-${now}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'relay', state: 'sending', startedAt: now,
    lastEventAt: now, lastEventLabel: '送信開始', stallWarned: false,
    deviceName: target?.name || target?.id || '',
    targetDeviceId: target?.id || '',
    online: Boolean(target?.online), instruction, payload,
    hasAttachments: Boolean(hasAttachments),
  };
}

async function sendRelayPayload({ instruction, payload, target, hasAttachments, appendHistory = true }) {
  if (!deviceCanExecute(target)) {
    throw new Error('宛先は実行デバイスではありません。Browser/Androidは操作用で作業を実行できません。Electron版Kinomiを実行デバイスとして登録してください');
  }
  const item = newRelayItem({ instruction, payload, target, hasAttachments });
  pendingStatuses.push(item);
  if (appendHistory) {
    saveChatHistory([...chatHistory(), { role: 'user', content: instruction }]);
  }
  renderChat();
  setStatus('taskStatus', '送信中…');
  try {
    const result = await api('POST', '/api/relay', {
      toDeviceId: target.id,
      type: 'task',
      fromDeviceId: store.deviceId || undefined,
      payload,
    });
    item.state = 'waiting';
    item.messageId = result?.message?.id || '';
    item.lastEventAt = Date.now();
    item.lastEventLabel = 'サーバーへ送信済み・実行デバイス受信待ち';
    renderChat();
    setStatus('taskStatus', item.online
      ? `送信しました・実行デバイス「${item.deviceName}」の受信待ち…`
      : `送信しました・実行デバイス待ち（オフライン）: 「${item.deviceName}」がオンラインになると実行されます`,
    'ok');
    log(`タスク送信: ${instruction.slice(0, 60)}${hasAttachments ? '（画像添付）' : ''}`);
    return item;
  } catch (err) {
    pendingStatuses = pendingStatuses.filter((x) => x !== item);
    renderChat();
    throw err;
  }
}

function cancelRelay(item) {
  if (!item || !['sending', 'waiting', 'running'].includes(item.state)) return;
  item.state = 'cancelled';
  item.lastEventAt = Date.now();
  item.lastEventLabel = 'ユーザーが表示をキャンセル';
  item.stallWarned = false;
  renderChat();
  setStatus('taskStatus', '実行待ち表示をキャンセルしました', 'err');
  log(`タスク表示をキャンセル: ${item.instruction?.slice(0, 60) || item.id}`);
}

async function resendRelay(item) {
  if (!item) return;
  await refreshDevices().catch(() => {});
  const executors = (lastDevices || []).filter(deviceCanExecute);
  const target = executors.find((d) => d.id === item.targetDeviceId)
    || executors.find((d) => d.online) || executors[0];
  if (!target) {
    throw new Error('実行デバイスがありません。Browser/Androidは操作用で作業を実行できません。Electron版Kinomiを実行デバイスとして登録してください');
  }
  const sent = await sendRelayPayload({
    instruction: item.instruction,
    payload: item.payload,
    target,
    hasAttachments: item.hasAttachments,
    appendHistory: false,
  });
  pendingStatuses = pendingStatuses.filter((x) => x !== item);
  renderChat();
  return sent;
}

async function directGenerateRelay(item) {
  if (!item || forcedLlmConfigured !== true) {
    throw new Error('LLM直接生成が設定されていません');
  }
  pendingStatuses = pendingStatuses.filter((x) => x !== item);
  renderChat();
  const messages = chatHistory().slice(-20)
    .filter((m) => m.role === 'user' || m.role === 'assistant');
  if (!messages.some((m) => m.role === 'user' && m.content === item.instruction)) {
    messages.push({ role: 'user', content: item.instruction });
  }
  await streamChat(item.instruction, messages);
}

async function sendTask() {
  const instruction = $('instruction').value.trim();
  if (!instruction) throw new Error('指示を入力してください');
  if (pendingStatuses.some((x) => x.kind === 'stream' && x.state !== 'error')) {
    throw new Error('生成中です。完了するか「生成を停止」してから送ってください');
  }
  const route = classifyInstruction(instruction, {
    hasAttachments: attachedImages.length > 0,
  });
  if (route.route === 'chat') {
    if (forcedLlmConfigured === null) {
      await refreshServerPublicState().catch(() => {});
    }
    if (forcedLlmConfigured === true) {
      const messages = [
        ...chatHistory().slice(-20)
          .filter((m) => m.role === 'user' || m.role === 'assistant'),
        { role: 'user', content: instruction },
      ];
      saveChatHistory([...chatHistory(), { role: 'user', content: instruction }]);
      $('instruction').value = '';
      await streamChat(instruction, messages);
      return;
    }
  }
  await ensureLlmReadyForSend();
  await refreshDevices().catch(() => {});
  const executors = (lastDevices || []).filter(deviceCanExecute);
  const selectedId = $('targetDevice').value || '';
  const target = executors.find((d) => d.id === selectedId)
    || executors.find((d) => d.online) || executors[0];
  if (!target) {
    // 実行能力のないBrowser/Androidへ積んで滞留させない。
    // 文章生成で済む指示は、強制LLMで直接生成する導線へ回す。
    if (forcedLlmConfigured === true && attachedImages.length === 0) {
      const messages = [
        ...chatHistory().slice(-20)
          .filter((m) => m.role === 'user' || m.role === 'assistant'),
        { role: 'user', content: instruction },
      ];
      saveChatHistory([...chatHistory(), { role: 'user', content: instruction }]);
      $('instruction').value = '';
      setStatus('taskStatus',
        '実行デバイスが無いため、LLMで直接生成します（ファイル操作やコマンド実行はできません）');
      log('実行デバイスなし: LLM直接生成へ振り分け');
      await streamChat(instruction, messages);
      return;
    }
    throw new Error('実行デバイスがありません。Browser/Androidは操作用で作業を実行できません。Electron版Kinomiを実行デバイスとして登録してください');
  }
  const lib = await loadMediaLib();
  const payload = {
    ...lib.buildTaskPayload(instruction, attachedImages),
    history: chatHistory(),
    contextSettings: saveContextSettings(),
  };
  const check = lib.checkRelayPayload(payload);
  if (!check.ok) throw new Error(check.message);
  await sendRelayPayload({
    instruction, payload, target,
    hasAttachments: attachedImages.length > 0,
  });
  $('instruction').value = '';
  attachedImages = [];
  renderImageThumbs();
}

// ---- 承認要求 ----

function renderApprovals() {
  const list = $('approvalList');
  if (!approvals.size) {
    list.innerHTML = '<li class="empty">承認待ちはありません</li>';
    return;
  }
  list.innerHTML = '';
  for (const [id, item] of approvals) {
    const li = document.createElement('li');
    li.className = 'card approval';
    li.innerHTML = `
      <div class="title">${escapeHtml(item.title || '承認要求')}</div>
      <div>${escapeHtml(item.body || '')}</div>
      <div class="meta">id: ${escapeHtml(id)} / 残り <span class="countdown" data-countdown="${escapeHtml(id)}">--:--</span> で自動拒否</div>
      <div class="row">
        <button class="primary" data-approve="${escapeHtml(id)}">許可</button>
        <button class="danger" data-deny="${escapeHtml(id)}">拒否</button>
      </div>`;
    list.appendChild(li);
  }
  list.querySelectorAll('[data-approve]').forEach((b) => {
    b.onclick = () => respondApproval(b.dataset.approve, 'allow');
  });
  list.querySelectorAll('[data-deny]').forEach((b) => {
    b.onclick = () => respondApproval(b.dataset.deny, 'deny');
  });
  tickCountdowns();
}

function tickCountdowns() {
  const now = Date.now();
  for (const [id, item] of approvals) {
    const el = document.querySelector(`[data-countdown="${CSS.escape(id)}"]`);
    if (!el) continue;
    const remain = Math.max(0, item.expiresAt - now);
    const mm = String(Math.floor(remain / 60000)).padStart(2, '0');
    const ss = String(Math.floor((remain % 60000) / 1000)).padStart(2, '0');
    el.textContent = `${mm}:${ss}`;
  }
}
setInterval(tickCountdowns, 1000);

function addApproval(message) {
  const data = message.payload || message.data || message;
  const id = String(data.approvalId || data.id || message.id || '');
  if (!id || approvals.has(id)) return;
  const created = Date.parse(data.createdAt || message.createdAt || '') || Date.now();
  const expiresAt = Date.parse(data.expiresAt || '') || (created + 5 * 60 * 1000);
  approvals.set(id, {
    title: data.title || message.title,
    body: data.body || data.summary || message.body || '',
    expiresAt,
  });
  log(`承認要求を受信: ${id}`);
  const relay = pendingStatuses.find((x) => x.kind === 'relay'
    && ['waiting', 'running'].includes(x.state));
  if (relay) {
    relay.state = 'running';
    relay.lastEventAt = Date.now();
    relay.lastEventLabel = '承認要求を受信';
    relay.stallWarned = false;
    renderChat();
  }
  renderApprovals();
  maybeRingAlarm('承認要求');
}

async function respondApproval(id, decision) {
  try {
    await api('POST', '/api/notify', {
      type: 'approval-response',
      payload: { approvalId: id, decision, deviceId: store.deviceId || undefined },
    });
    approvals.delete(id);
    renderApprovals();
    log(`承認要求 ${id} に ${decision === 'allow' ? '許可' : '拒否'} で回答`);
  } catch (err) {
    // 他端末が先に回答済み（first-response-wins）でも、表示は消してよい。
    approvals.delete(id);
    renderApprovals();
    log(`承認回答に失敗（回答済みの可能性）: ${err.message}`);
  }
}

function findRelayForEvent(message) {
  const data = message.payload || message.data || {};
  const ids = [data.relayMessageId, data.messageId, data.inReplyTo,
    data.taskId, message.inReplyTo].filter(Boolean).map(String);
  const active = pendingStatuses.filter((x) => x.kind === 'relay'
    && ['waiting', 'running'].includes(x.state));
  return active.find((x) => ids.includes(String(x.messageId || ''))
    || ids.includes(String(x.id || ''))) || active[0] || null;
}

function applyRelayEvent(message, type) {
  const data = message.payload || message.data || {};
  const item = findRelayForEvent(message);
  if (!item) return false;
  const phase = data.phase || data.status?.phase || data.task?.phase || '';
  const detail = data.message || data.summary || data.tool
    || data.status?.message || data.task?.summary || '';
  item.lastEventAt = Date.now();
  item.stallWarned = false;
  if (phase) item.phase = String(phase);
  if (/task\.(completed)|queue\.completed/.test(type)) {
    item.state = 'done';
    item.lastEventLabel = detail ? `完了: ${detail}` : '完了通知を受信';
  } else if (/task\.failed|queue\.failed/.test(type)) {
    item.state = 'failed';
    item.lastEventLabel = detail ? `失敗: ${detail}` : '失敗通知を受信';
  } else {
    item.state = 'running';
    item.lastEventLabel = detail
      ? `${RELAY_PHASE_LABELS[item.phase] || item.phase || '実行中'}: ${detail}`
      : (type === 'task.started' ? '実行デバイスが受信・開始'
        : `${RELAY_PHASE_LABELS[item.phase] || item.phase || '実行中'}の進捗を受信`);
  }
  renderChat();
  setStatus('taskStatus',
    item.state === 'done' ? 'タスク完了通知を受けました'
      : item.state === 'failed' ? 'タスク失敗通知を受けました'
        : `実行中: ${item.lastEventLabel}`,
    item.state === 'failed' ? 'err' : item.state === 'done' ? 'ok' : '');
  return true;
}

async function pollRelay() {
  if (!store.token) return;
  if (!store.deviceId) return;
  const params = new URLSearchParams({ deviceId: store.deviceId, markRead: 'true' });
  const result = await api('GET', `/api/relay?${params.toString()}`);
  const messages = Array.isArray(result) ? result : (result?.messages || []);
  if (result?.cursor) relayCursor = String(result.cursor);
  for (const message of messages) {
    const type = message.type || message.data?.type || '';
    if (type === 'screenshot') handleScreenshotResponse(message);
    else if (type === 'approval.requested' || type === 'approval' || type === 'approval-request') addApproval(message);
    else if (type === 'approval.resolved' || type === 'approval-response') {
      const id = String(message.payload?.approvalId || message.data?.approvalId || '');
      if (approvals.delete(id)) renderApprovals();
    } else if (type === 'task') {
      // 操作用Browser/Androidには実行ハンドラが無い。宛先制限をすり抜けた
      // 旧タスクを黙って捨てず、滞留原因として明示する。
      log('警告: 実行能力のないこのデバイス宛のタスクを受信しました。実行デバイス宛に再送してください');
      setStatus('taskStatus',
        '実行能力のないこのデバイス宛のタスクを受信しました。実行デバイスを登録して再送してください',
        'err');
    } else {
      log(`通知: ${message.title || type || JSON.stringify(message).slice(0, 80)}`);
      if (/task\.(started|progress|phase|tool|completed|failed)|queue\.(completed|failed)/.test(type)) {
        if (/completed|failed/.test(type)) maybeRingAlarm(`タスク通知（${type}）`);
        applyRelayEvent(message, type);
      }
    }
  }
}

function startPolling() {
  stopPolling();
  pollRelay().catch((e) => log(`リレー確認失敗: ${e.message}`));
  pollTimer = setInterval(() => {
    pollRelay().catch((e) => log(`リレー確認失敗: ${e.message}`));
  }, 5000);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// ---- ノウハウ ----

async function refreshKnowhow() {
  const result = await api('GET', '/api/knowhow');
  const items = Array.isArray(result) ? result : (result?.knowhow || result?.items || []);
  $('knowhowList').innerHTML = items.length
    ? items.map((item) => `<li class="card">
        <div class="title">${escapeHtml(item.title)}</div>
        <div>${escapeHtml(item.body || '')}</div>
        <div class="meta">${escapeHtml([item.scope, ...(item.tags || [])].filter(Boolean).join(' / '))}</div>
      </li>`).join('')
    : '<li class="empty">ノウハウはまだありません</li>';
  setStatus('knowhowStatus', `${items.length}件`, 'ok');
}

async function shareKnowhow() {
  const title = $('khTitle').value.trim();
  const body = $('khBody').value.trim();
  if (!title || !body) throw new Error('タイトルと本文が必要です');
  const tags = $('khTags').value.split(',').map((t) => t.trim()).filter(Boolean);
  await api('POST', '/api/knowhow', { title, body, tags });
  $('khTitle').value = '';
  $('khBody').value = '';
  $('khTags').value = '';
  log(`ノウハウを共有: ${title}`);
  await refreshKnowhow();
}

// ---- サーバー設定（管理者） ----
// admin ロールのときだけセクションを表示する。normal には存在自体を見せない。
// 純粋ロジックは admin.js（動的importで読み込む）。

let adminLib = null;
async function loadAdminLib() {
  if (!adminLib) adminLib = await import('./admin.js');
  return adminLib;
}

async function refreshAdminSection() {
  const lib = await loadAdminLib();
  if (!currentUser && store.token) {
    const me = await api('GET', '/api/me');
    currentUser = me?.user || null;
  }
  const show = lib.canShowAdmin(currentUser);
  $('adminSection').hidden = !show;
  renderAdminTabVisibility(show);
  renderLlmSetupBanner();
  if (!show) return;
  renderWizard();
  await loadAdminSettings();
  await loadAdminUsers().catch((e) => setStatus('adminUsersStatus', e.message, 'err'));
}

async function loadAdminSettings() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/admin/settings');
  const settings = result?.settings || result || {};
  const form = lib.settingsToForm(settings);
  $('adminAllowSignup').checked = form.allowSignup;
  // allowGuestUse / LLM強制は admin.js の settingsToForm 対応を正とし、
  // 未対応の版でも生settingsから読めるようフォールバックする。
  const allowGuestUse = form.allowGuestUse !== undefined
    ? Boolean(form.allowGuestUse) : Boolean(settings.allowGuestUse);
  $('adminAllowGuestUse').checked = allowGuestUse;
  setStatus('adminAllowSignupState',
    `現在: 新規アカウント追加は${form.allowSignup ? '許可されています' : '許可されていません'}。`,
    form.allowSignup ? 'ok' : '');
  setStatus('adminAllowGuestUseState',
    `現在: 未ログイン使用は${allowGuestUse ? '許可されています' : '許可されていません'}。`,
    allowGuestUse ? 'ok' : '');
  $('adminLlmForceEnabled').checked = form.llmForceEnabled !== undefined
    ? Boolean(form.llmForceEnabled) : Boolean(settings.llmForceEnabled);
  $('adminLlmBaseUrl').value = form.llmBaseUrl !== undefined
    ? form.llmBaseUrl : String(settings.llmBaseUrl || '');
  $('adminLlmModel').value = form.llmModel !== undefined
    ? form.llmModel : String(settings.llmModel || '');
  const hasLlmApiKey = form.hasLlmApiKey !== undefined
    ? Boolean(form.hasLlmApiKey) : Boolean(settings.hasLlmApiKey);
  $('adminLlmApiKey').value = '';
  $('adminLlmApiKey').placeholder = hasLlmApiKey
    ? '保存済み（変更する場合のみ入力）' : '未保存';
  setStatus('adminLlmApiKeyState',
    hasLlmApiKey ? 'APIキーは保存済みです（再表示しません）' : 'APIキーは未保存です',
    hasLlmApiKey ? 'ok' : '');
  $('adminKnowhowMaxItem').value = form.knowhowMaxItemBytes;
  $('adminKnowhowMaxTotal').value = form.knowhowMaxTotalBytes;
  $('adminRelayRetention').value = form.relayRetentionDays;
  $('adminRelayMax').value = form.relayMaxPerAccount;
  $('adminGoogleClientId').value = form.googleClientId;
  $('adminGoogleClientSecret').value = '';
  $('adminGoogleClientSecret').placeholder = form.hasGoogleClientSecret
    ? '保存済み（変更する場合のみ入力）' : '未保存';
  setStatus('adminGoogleSecretState',
    form.hasGoogleClientSecret ? 'クライアントシークレットは保存済みです（再表示しません）' : 'クライアントシークレットは未保存です',
    form.hasGoogleClientSecret ? 'ok' : '');
  $('adminVapidPublicKey').value = form.vapidPublicKey;
  $('adminVapidPrivateKey').value = '';
  $('adminVapidPrivateKey').placeholder = form.hasVapidPrivateKey
    ? '保存済み（変更する場合のみ入力）' : '未保存';
  $('adminVapidSubject').value = form.vapidSubject;
  setStatus('adminVapidSecretState',
    form.hasVapidPrivateKey ? 'VAPID秘密鍵は保存済みです（再表示しません）' : 'VAPID秘密鍵は未保存です',
    form.hasVapidPrivateKey ? 'ok' : '');
  await renderPushWizard(result?.settings || result || {});
}

function readAdminForm() {
  return {
    allowSignup: $('adminAllowSignup').checked,
    allowGuestUse: $('adminAllowGuestUse').checked,
    llmForceEnabled: $('adminLlmForceEnabled').checked,
    llmBaseUrl: $('adminLlmBaseUrl').value,
    llmModel: $('adminLlmModel').value,
    llmApiKey: $('adminLlmApiKey').value,
    knowhowMaxItemBytes: $('adminKnowhowMaxItem').value,
    knowhowMaxTotalBytes: $('adminKnowhowMaxTotal').value,
    relayRetentionDays: $('adminRelayRetention').value,
    relayMaxPerAccount: $('adminRelayMax').value,
    googleClientId: $('adminGoogleClientId').value,
    googleClientSecret: $('adminGoogleClientSecret').value,
  };
}

// admin.js の formToSettingsPayload を正とし、新キー（allowGuestUse / LLM強制）が
// 含まれていない版でも保存できるよう不足分だけ補う。
// llmApiKey は write-only: 入力されたときだけ送る（空欄なら既存値を維持）。
function buildAdminSettingsPayload(lib, form) {
  const payload = lib.formToSettingsPayload(form);
  if (!('allowGuestUse' in payload) && form.allowGuestUse !== undefined) {
    payload.allowGuestUse = Boolean(form.allowGuestUse);
  }
  if (!('llmForceEnabled' in payload) && form.llmForceEnabled !== undefined) {
    payload.llmForceEnabled = Boolean(form.llmForceEnabled);
    payload.llmBaseUrl = String(form.llmBaseUrl || '').trim();
    payload.llmModel = String(form.llmModel || '').trim();
    const llmApiKey = String(form.llmApiKey || '').trim();
    if (llmApiKey) payload.llmApiKey = llmApiKey;
  }
  return payload;
}

async function saveAdminSettings() {
  const lib = await loadAdminLib();
  const payload = buildAdminSettingsPayload(lib, readAdminForm());
  await api('PUT', '/api/admin/settings', payload);
  $('adminLlmApiKey').value = '';
  setStatus('adminSettingsStatus', '保存しました', 'ok');
  log('サーバー設定を保存');
  await loadAdminSettings();
  await refreshServerPublicState().catch(() => {});
}

// LLM強制設定だけを保存する（基本設定と同じPUTへ現在のフォーム全体を送る）。
async function saveLlmForceSettings() {
  const lib = await loadAdminLib();
  const form = readAdminForm();
  if (form.llmForceEnabled && !String(form.llmBaseUrl || '').trim()) {
    throw new Error('LLM強制適用を有効にする場合はLLM APIのURLを入力してください');
  }
  if (form.llmForceEnabled && !String(form.llmModel || '').trim()) {
    throw new Error('LLM強制適用を有効にする場合はモデル名を入力してください');
  }
  const payload = buildAdminSettingsPayload(lib, form);
  await api('PUT', '/api/admin/settings', payload);
  $('adminLlmApiKey').value = '';
  setStatus('adminLlmStatus',
    form.llmForceEnabled ? 'LLM強制設定を保存しました（全ユーザーへ適用されます）'
      : 'LLM強制適用を無効にして保存しました', 'ok');
  log(`LLM強制設定を保存（有効: ${form.llmForceEnabled ? 'はい' : 'いいえ'}）`);
  await loadAdminSettings();
  await refreshServerPublicState().catch(() => {});
}

// 管理者による新規アカウント追加。allowSignup=false でも使える。
// 初期パスワードは送信後に必ず消し、表示・ログにも出さない。
async function createAdminUser() {
  const lib = await loadAdminLib();
  const form = {
    username: $('adminNewUsername').value,
    password: $('adminNewPassword').value,
    role: $('adminNewRole').value,
  };
  let payload;
  try {
    payload = typeof lib.userCreateFormToPayload === 'function'
      ? lib.userCreateFormToPayload(form)
      : {
        username: String(form.username || '').trim(),
        password: String(form.password || ''),
        role: form.role === 'admin' ? 'admin' : 'normal',
      };
    if (!payload.username) throw new Error('ユーザー名を入力してください');
    if (!payload.password) throw new Error('初期パスワードを入力してください');
    const result = await api('POST', '/api/admin/users', payload);
    const created = result?.user || result || {};
    setStatus('adminCreateUserStatus',
      `アカウント「${created.username || payload.username}」を作成しました`
      + `（${lib.roleLabel ? lib.roleLabel(created.role || payload.role) : (created.role || payload.role)}）`, 'ok');
    log(`新規アカウント追加: ${created.username || payload.username}`);
    $('adminNewUsername').value = '';
    await loadAdminUsers().catch((e) => setStatus('adminUsersStatus', e.message, 'err'));
  } finally {
    $('adminNewPassword').value = '';
  }
}

async function saveGoogleSettings() {
  const lib = await loadAdminLib();
  const form = readAdminForm();
  if (!form.googleClientId.trim()) throw new Error('クライアントIDを入力してください');
  const payload = buildAdminSettingsPayload(lib, form);
  await api('PUT', '/api/admin/settings', payload);
  $('adminGoogleClientSecret').value = '';
  $('adminLlmApiKey').value = '';
  markWizardDone('save');
  setStatus('adminGoogleStatus', '保存しました', 'ok');
  log('Google連携設定を保存');
  await loadAdminSettings();
}

// ウィザード
function wizardDoneIds() {
  try { return JSON.parse(localStorage.getItem('kinomi.googleWizardDone') || '[]'); }
  catch { return []; }
}
function markWizardDone(id) {
  const done = new Set(wizardDoneIds());
  done.add(id);
  localStorage.setItem('kinomi.googleWizardDone', JSON.stringify([...done]));
  renderWizard();
}

async function renderWizard() {
  const lib = await loadAdminLib();
  const done = new Set(wizardDoneIds());
  const progress = lib.wizardProgress([...done]);
  $('wizardProgressBar').style.width = `${progress.percent}%`;
  $('wizardProgressText').textContent = progress.complete
    ? '完了' : `${progress.done} / ${progress.total} ステップ`;
  $('wizardSteps').innerHTML = lib.GOOGLE_SETUP_STEPS.map((step, i) => `
    <div class="wizard-step ${done.has(step.id) ? 'done' : ''}">
      <div class="step-head">
        <span>${done.has(step.id) ? '✅' : `${i + 1}.`}</span>
        <span>${escapeHtml(step.title)}</span>
      </div>
      <p>${escapeHtml(step.body)}</p>
      <div class="row">
        ${step.links.map((l) => `<a class="btn" href="${escapeHtml(l.url)}" target="_blank" rel="noopener">${escapeHtml(l.label)}</a>`).join('')}
        <label class="check"><input type="checkbox" data-wizard-done="${escapeHtml(step.id)}"
          ${done.has(step.id) ? 'checked' : ''}> 完了</label>
      </div>
    </div>`).join('');
  document.querySelectorAll('[data-wizard-done]').forEach((box) => {
    box.onchange = () => {
      const set = new Set(wizardDoneIds());
      if (box.checked) set.add(box.dataset.wizardDone); else set.delete(box.dataset.wizardDone);
      localStorage.setItem('kinomi.googleWizardDone', JSON.stringify([...set]));
      renderWizard();
    };
  });
}

async function loadAdminTokenUsage() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/admin/token-usage');
  const total = result?.total || {};
  setStatus('adminTokenTotal',
    `今週（${result?.week || ''}）全ユーザー合計 ${lib.formatTokenCount(total.totalTokens)} トークン`
    + `（入力 ${lib.formatTokenCount(total.promptTokens)} / 出力 ${lib.formatTokenCount(total.completionTokens)}`
    + ` / ${lib.formatTokenCount(total.requests)} リクエスト）`, 'ok');
  const ranking = lib.sortUsersByTokenUsage(result?.users || []);
  $('adminTokenRanking').innerHTML = ranking.length
    ? ranking.map((u, i) => {
      const summary = lib.tokenUsageSummary({
        week: result?.week, used: u.used, limit: u.weeklyTokenLimit,
        remaining: u.remaining, exceeded: u.exceeded,
      });
      return `<li class="card">
        <div class="title">${i + 1}. ${escapeHtml(u.username)}</div>
        <div class="meta">${escapeHtml(summary.label)}${summary.exceeded ? ' / 上限超過' : ''}</div>
      </li>`;
    }).join('')
    : '<li class="empty">ユーザーがいません</li>';
  return result;
}

async function loadAdminUsers() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/admin/users');
  const users = lib.sortUsers(result?.users || []);
  $('adminUserList').innerHTML = users.length
    ? users.map((u) => {
      const summary = lib.tokenUsageSummary(u.tokenUsage || {
        used: {}, limit: u.weeklyTokenLimit ?? null,
      });
      return `<li class="card">
        <div class="title">${escapeHtml(u.username)}</div>
        <div class="meta">${escapeHtml(lib.roleLabel(u.role))}${u.createdAt ? ` / 作成: ${escapeHtml(new Date(u.createdAt).toLocaleString('ja-JP'))}` : ''}</div>
        <div class="meta">${escapeHtml(summary.label)}${summary.exceeded ? ' / 上限超過' : ''}</div>
        <div class="row">
          <select data-role-for="${escapeHtml(u.id)}" style="width:auto">
            <option value="normal" ${u.role === 'normal' ? 'selected' : ''}>通常 (normal)</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理者 (admin)</option>
          </select>
          <button data-role-apply="${escapeHtml(u.id)}">ロールを変更</button>
        </div>
        <div class="row">
          <label class="check"><input type="checkbox" data-token-unlimited="${escapeHtml(u.id)}"
            ${summary.unlimited ? 'checked' : ''}> 無制限</label>
          <input type="number" min="0" inputmode="numeric" style="width:160px"
            data-token-limit="${escapeHtml(u.id)}"
            value="${summary.unlimited ? '' : escapeHtml(summary.limit)}"
            placeholder="週次上限トークン" ${summary.unlimited ? 'disabled' : ''}>
          <button data-token-apply="${escapeHtml(u.id)}">上限を保存</button>
        </div>
      </li>`;
    }).join('')
    : '<li class="empty">ユーザーがいません</li>';
  document.querySelectorAll('[data-token-unlimited]').forEach((box) => {
    box.onchange = () => {
      const input = document.querySelector(
        `[data-token-limit="${CSS.escape(box.dataset.tokenUnlimited)}"]`);
      if (input) input.disabled = box.checked;
    };
  });
  document.querySelectorAll('[data-token-apply]').forEach((btn) => {
    btn.onclick = guard('adminUsersStatus', async () => {
      const id = btn.dataset.tokenApply;
      const unlimited = document.querySelector(
        `[data-token-unlimited="${CSS.escape(id)}"]`)?.checked;
      const value = document.querySelector(
        `[data-token-limit="${CSS.escape(id)}"]`)?.value;
      const payload = lib.tokenLimitFormToPayload({ unlimited, value });
      await api('PUT', `/api/admin/users/${encodeURIComponent(id)}/token-limit`, payload);
      setStatus('adminUsersStatus', '週次トークン上限を保存しました', 'ok');
      log(`週次トークン上限変更: ${id} -> ${payload.weeklyTokenLimit === null ? '無制限' : payload.weeklyTokenLimit}`);
      await loadAdminUsers();
    });
  });
  await loadAdminTokenUsage().catch((e) => setStatus('adminTokenStatus', e.message, 'err'));
  document.querySelectorAll('[data-role-apply]').forEach((btn) => {
    btn.onclick = guard('adminUsersStatus', async () => {
      const id = btn.dataset.roleApply;
      const select = document.querySelector(`[data-role-for="${CSS.escape(id)}"]`);
      await api('PUT', `/api/admin/users/${encodeURIComponent(id)}/role`, { role: select.value });
      setStatus('adminUsersStatus', 'ロールを変更しました', 'ok');
      log(`ユーザーロール変更: ${id} -> ${select.value}`);
      await loadAdminUsers();
      // 自分のロールが変わった場合は表示も更新する
      const me = await api('GET', '/api/me').catch(() => null);
      if (me?.user) { currentUser = me.user; await refreshAdminSection(); }
    });
  });
}

// ---- トークン使用量（自分の今週分） ----

async function refreshTokenSection() {
  $('tokenSection').hidden = !store.token;
  if (!store.token) return;
  await loadTokenUsage();
}

async function loadTokenUsage() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/me/token-usage');
  const summary = lib.tokenUsageSummary(result || {});
  setStatus('tokenUsageLabel', summary.label + (summary.exceeded ? '（上限超過）' : ''),
    summary.exceeded ? 'err' : 'ok');
  $('tokenUsageBar').style.width = `${summary.unlimited ? 0 : summary.percent}%`;
  $('tokenUsagePercent').textContent = summary.unlimited
    ? '無制限' : `${summary.percent}%`;
  setStatus('tokenUsageMeta',
    `${summary.week} / 入力 ${lib.formatTokenCount(summary.promptTokens)}`
    + ` / 出力 ${lib.formatTokenCount(summary.completionTokens)}`
    + ` / ${lib.formatTokenCount(summary.requests)} リクエスト`);
  setStatus('tokenUsageStatus', '', '');
  return result;
}

// ---- ライブラリ（スキル/パイプライン/マクロ） ----
// ログイン中ユーザー全員に表示し、自分の項目だけが見える前提。
// 純粋ロジックは library.js（動的importで読み込む）。

let libraryLib = null;
let libType = 'skill';
let libItems = [];
let libEditingId = '';

async function loadLibraryLib() {
  if (!libraryLib) libraryLib = await import('./library.js');
  return libraryLib;
}

async function refreshLibrarySection() {
  $('librarySection').hidden = !store.token;
  if (!store.token) return;
  if (!libEditingId) await resetLibraryForm();
  await loadLibrary();
}

async function loadLibrary() {
  const lib = await loadLibraryLib();
  const result = await api('GET', `/api/library?type=${encodeURIComponent(libType)}`);
  libItems = Array.isArray(result) ? result : (result?.items || []);
  document.querySelectorAll('[data-lib-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.libTab === libType);
  });
  renderLibraryList();
  setStatus('libStatus', `${lib.TYPE_LABELS[libType]} ${libItems.length}件`, 'ok');
}

async function renderLibraryList() {
  const lib = await loadLibraryLib();
  const items = lib.filterItems(libItems, $('libSearch').value);
  $('libList').innerHTML = items.length
    ? items.map((item) => `<li class="card">
        <div class="title">${escapeHtml(item.name)}</div>
        ${item.description ? `<div>${escapeHtml(item.description)}</div>` : ''}
        <div class="meta">${escapeHtml(lib.summarizeItem(item))}${item.updatedAt ? ` / 更新: ${escapeHtml(new Date(item.updatedAt).toLocaleString('ja-JP'))}` : ''}</div>
        <div class="row">
          <button class="primary" data-lib-send="${escapeHtml(item.id)}">実行デバイスへ送る</button>
          <button data-lib-edit="${escapeHtml(item.id)}">編集</button>
          <button class="danger" data-lib-delete="${escapeHtml(item.id)}">削除</button>
        </div>
      </li>`).join('')
    : '<li class="empty">まだ登録がありません。「例を入れる」から作れます。</li>';

  document.querySelectorAll('[data-lib-send]').forEach((btn) => {
    btn.onclick = guard('libStatus', () => sendLibraryItem(btn.dataset.libSend));
  });
  document.querySelectorAll('[data-lib-edit]').forEach((btn) => {
    btn.onclick = guard('libFormStatus', () => editLibraryItem(btn.dataset.libEdit));
  });
  document.querySelectorAll('[data-lib-delete]').forEach((btn) => {
    btn.onclick = guard('libStatus', () => deleteLibraryItem(btn.dataset.libDelete));
  });
}

async function sendLibraryItem(id) {
  const item = libItems.find((i) => String(i.id) === String(id));
  if (!item) throw new Error('項目が見つかりません。一覧を更新してください');
  const targetDeviceId = $('targetDevice').value || undefined;
  const target = (lastDevices || []).find((d) => d.id === targetDeviceId);
  if (!targetDeviceId || !deviceCanExecute(target)) {
    throw new Error('実行デバイスがありません。Browser/Androidは操作用で実行できません');
  }
  await api('POST', '/api/relay', {
    toDeviceId: targetDeviceId,
    type: 'library-run',
    fromDeviceId: store.deviceId || undefined,
    payload: { item },
  });
  setStatus('libStatus', `「${item.name}」を実行デバイスへ送りました`, 'ok');
  log(`ライブラリ送信: ${item.type} ${item.name}`);
}

async function editLibraryItem(id) {
  const lib = await loadLibraryLib();
  const item = libItems.find((i) => String(i.id) === String(id));
  if (!item) throw new Error('項目が見つかりません。一覧を更新してください');
  libEditingId = String(item.id);
  fillLibraryForm(lib.itemToForm(item));
  $('libFormTitle').textContent = `編集: ${item.name}`;
  $('libCancelBtn').hidden = false;
  setStatus('libFormStatus', '');
  $('libName').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteLibraryItem(id) {
  const item = libItems.find((i) => String(i.id) === String(id));
  const name = item ? item.name : id;
  if (!confirm(`「${name}」を削除しますか？この操作は戻せません。`)) return;
  await api('DELETE', `/api/library/${encodeURIComponent(id)}`);
  if (libEditingId === String(id)) resetLibraryForm();
  setStatus('libStatus', `「${name}」を削除しました`, 'ok');
  log(`ライブラリ削除: ${name}`);
  await loadLibrary();
}

function renderLibrarySteps(steps) {
  // 種別セレクトの選択肢は現在のタブに合わせる（library.jsの定義を直接使う）
  const kinds = libraryLib ? libraryLib.stepKindsFor(libType) : [];
  $('libSteps').innerHTML = steps.map((step, i) => `
    <div class="step-row">
      <select data-lib-step-kind="${i}">
        ${kinds.map((k) => `<option value="${escapeHtml(k.value)}" ${k.value === step.kind ? 'selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}
      </select>
      <input data-lib-step-text="${i}" value="${escapeHtml(step.text)}"
        placeholder="${libType === 'macro' ? 'コマンド / 秒数 / 操作 / ツール名' : '指示文 / マクロ名 / スキル名'}">
      <button data-lib-step-remove="${i}" title="このステップを削除">✕</button>
    </div>`).join('');
  document.querySelectorAll('[data-lib-step-remove]').forEach((btn) => {
    btn.onclick = () => {
      const form = readLibraryForm();
      form.steps.splice(Number(btn.dataset.libStepRemove), 1);
      if (!form.steps.length) {
        form.steps = [{ kind: kinds[0]?.value || 'instruction', text: '' }];
      }
      renderLibrarySteps(form.steps);
    };
  });
}

function fillLibraryForm(form) {
  $('libName').value = form.name || '';
  $('libDescription').value = form.description || '';
  $('libPrompt').value = form.prompt || '';
  $('libTools').value = form.toolsText || '';
  $('libParams').value = form.paramsText || '';
  $('libSkillFields').hidden = libType !== 'skill';
  $('libMacroFields').hidden = libType !== 'macro';
  $('libStepsFields').hidden = libType === 'skill';
  renderLibrarySteps(form.steps || []);
}

function readLibraryForm() {
  const steps = [];
  document.querySelectorAll('[data-lib-step-text]').forEach((input) => {
    const i = input.dataset.libStepText;
    const kind = document.querySelector(`[data-lib-step-kind="${CSS.escape(i)}"]`)?.value || '';
    steps.push({ kind, text: input.value });
  });
  return {
    id: libEditingId,
    type: libType,
    name: $('libName').value,
    description: $('libDescription').value,
    prompt: $('libPrompt').value,
    toolsText: $('libTools').value,
    paramsText: $('libParams').value,
    steps,
  };
}

async function resetLibraryForm() {
  const lib = await loadLibraryLib().catch(() => null);
  libEditingId = '';
  $('libFormTitle').textContent = '新規作成';
  $('libCancelBtn').hidden = true;
  setStatus('libFormStatus', '');
  if (lib) fillLibraryForm(lib.emptyForm(libType));
}

async function switchLibraryTab(type) {
  libType = type;
  await resetLibraryForm();
  await loadLibrary();
}

async function saveLibraryItem() {
  const lib = await loadLibraryLib();
  const payload = lib.formToPayload(readLibraryForm()); // 検証エラーはここで投げる
  if (libEditingId) {
    await api('PUT', `/api/library/${encodeURIComponent(libEditingId)}`, payload);
    setStatus('libFormStatus', '更新しました', 'ok');
    log(`ライブラリ更新: ${payload.type} ${payload.name}`);
  } else {
    await api('POST', '/api/library', payload);
    setStatus('libFormStatus', '登録しました', 'ok');
    log(`ライブラリ登録: ${payload.type} ${payload.name}`);
  }
  await resetLibraryForm();
  await loadLibrary();
}

async function fillLibraryTemplate() {
  const lib = await loadLibraryLib();
  libEditingId = '';
  $('libFormTitle').textContent = '新規作成（例）';
  $('libCancelBtn').hidden = true;
  fillLibraryForm(lib.templateForm(libType));
  setStatus('libFormStatus', '例を入れました。内容を変えて保存してください');
}

// ---- メディア（画像添付 / リモート画面確認） ----
// 純粋ロジックは media.js（動的importで読み込む）。
// 注意: サーバーの中継ペイロード上限は既定64KB（RELAY_MAX_PAYLOAD_BYTES）。
// 画像・スクリーンショットとも当たることがあるため、送信前チェックと
// エラー表示で明示する。実用にはサーバー側の上限引き上げが必要。

let mediaLib = null;
let attachedImages = []; // [{ id, name, mimeType, size, base64, dataUrl }]
let screenshotTracker = null;
let screenshotAutoTimer = null;
let screenshotTimeoutTimer = null;

async function loadMediaLib() {
  if (!mediaLib) {
    mediaLib = await import('./media.js');
    screenshotTracker = new mediaLib.ScreenshotTracker();
  }
  return mediaLib;
}

function renderImageThumbs() {
  $('imageThumbs').innerHTML = attachedImages.map((img) => `
    <div class="thumb">
      <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}">
      <button data-image-remove="${escapeHtml(img.id)}" title="添付を外す">✕</button>
      <div class="name">${escapeHtml(img.name)}</div>
    </div>`).join('');
  document.querySelectorAll('[data-image-remove]').forEach((btn) => {
    btn.onclick = () => {
      attachedImages = attachedImages.filter((img) => img.id !== btn.dataset.imageRemove);
      renderImageThumbs();
    };
  });
}

async function addImageFiles(fileList) {
  const lib = await loadMediaLib();
  const { accepted, errors } = lib.validateImageFiles([...(fileList || [])]);
  for (const file of accepted) {
    const buffer = await file.arrayBuffer();
    const base64 = lib.arrayBufferToBase64(buffer);
    attachedImages.push({
      id: `img-${Date.now()}-${attachedImages.length}-${Math.random().toString(36).slice(2, 8)}`,
      name: file.name,
      mimeType: file.type,
      size: file.size,
      base64,
      dataUrl: lib.base64ToDataUrl(base64, file.type),
    });
  }
  renderImageThumbs();
  if (errors.length) {
    setStatus('taskStatus', errors.join(' / '), 'err');
    errors.forEach((e) => log(`画像添付エラー: ${e}`));
  } else if (accepted.length) {
    const total = attachedImages.reduce((sum, img) => sum + img.size, 0);
    setStatus('taskStatus',
      `画像${attachedImages.length}枚を添付中（合計 ${lib.formatBytes(total)}）`, 'ok');
  }
}

async function requestScreenshot() {
  const lib = await loadMediaLib();
  if (!store.token) throw new Error('先にログインしてください');
  if (!store.deviceId) {
    throw new Error('この端末が未登録です。応答を受け取るため「この端末を登録」を先に行ってください');
  }
  const targetDeviceId = $('targetDevice').value || undefined;
  const target = (lastDevices || []).find((d) => d.id === targetDeviceId);
  if (!targetDeviceId || !deviceCanExecute(target)) {
    throw new Error('実行デバイスがありません。Browser/Androidは操作用で画面取得できません');
  }
  if (screenshotTracker.pendingCount > 0) return; // 取得中は重ねて送らない

  const requestId = screenshotTracker.register(targetDeviceId);
  setStatus('screenshotStatus', '画面を取得中…');
  $('screenshotBtn').disabled = true;
  try {
    await api('POST', '/api/relay', lib.buildScreenshotRequest({
      targetDeviceId,
      fromDeviceId: store.deviceId,
      requestId,
    }));
  } catch (err) {
    screenshotTracker.cancel(requestId);
    $('screenshotBtn').disabled = false;
    if (typeof renderAuthControls === 'function') renderAuthControls();
    throw err;
  }
  log(`スクリーンショット要求: ${targetDeviceId} (${requestId})`);
  // 応答は既存の5秒ポーリング（pollRelay）で受ける。30秒でタイムアウト。
  clearTimeout(screenshotTimeoutTimer);
  screenshotTimeoutTimer = setTimeout(() => {
    const expired = screenshotTracker.expire();
    if (expired.length) {
      $('screenshotBtn').disabled = false;
    if (typeof renderAuthControls === 'function') renderAuthControls();
      setStatus('screenshotStatus',
        'タイムアウト: 30秒以内に応答がありませんでした。実行デバイスが起動しているか、' +
        'スクリーンショットPNGが中継ペイロード上限（既定64KB）に当たっていないか確認してください',
        'err');
      log('スクリーンショット取得タイムアウト');
    }
  }, lib.SCREENSHOT_TIMEOUT_MS);
}

function handleScreenshotResponse(message) {
  if (!screenshotTracker || !mediaLib) return;
  const hit = screenshotTracker.matchResponse(message);
  if (!hit.matched) {
    log('スクリーンショット応答を受信しましたが、待機中の要求と一致しませんでした');
    return;
  }
  clearTimeout(screenshotTimeoutTimer);
  $('screenshotBtn').disabled = false;
    if (typeof renderAuthControls === 'function') renderAuthControls();
  if (hit.error) {
    setStatus('screenshotStatus', `取得失敗: ${hit.error}`, 'err');
    log(`スクリーンショット取得失敗: ${hit.error}`);
    return;
  }
  if (!hit.pngBase64) {
    setStatus('screenshotStatus', '応答に画像データが含まれていません', 'err');
    return;
  }
  const img = $('screenshotImg');
  img.src = mediaLib.base64ToDataUrl(hit.pngBase64, hit.mimeType);
  img.hidden = false;
  const time = new Date(hit.capturedAt || Date.now()).toLocaleString('ja-JP');
  const size = hit.width && hit.height ? `${hit.width}×${hit.height} / ` : '';
  $('screenshotMeta').textContent = `${size}${time} 時点`;
  setStatus('screenshotStatus', '取得しました', 'ok');
  log('スクリーンショットを表示');
}

function stopScreenshotAuto() {
  if (screenshotAutoTimer) clearInterval(screenshotAutoTimer);
  screenshotAutoTimer = null;
  const box = $('screenshotAuto');
  if (box) box.checked = false;
}

async function setScreenshotAuto(enabled) {
  stopScreenshotAuto();
  if (!enabled) {
    setStatus('screenshotStatus', '自動更新を止めました');
    return;
  }
  const lib = await loadMediaLib();
  $('screenshotAuto').checked = true;
  await requestScreenshot();
  screenshotAutoTimer = setInterval(() => {
    requestScreenshot().catch((e) => {
      setStatus('screenshotStatus', e.message, 'err');
      log(`スクリーンショット自動更新エラー: ${e.message}`);
    });
  }, lib.SCREENSHOT_AUTO_INTERVAL_MS);
  setStatus('screenshotStatus', '自動更新中（10秒ごと）', 'ok');
}

// ---- 通知設定 / Web Push / スケジュール一覧 (v0.18) ----

let notifyLib = null;
let pushTestSent = false;
async function loadNotifyLib() {
  if (!notifyLib) notifyLib = await import('./notify-settings.js');
  return notifyLib;
}

async function refreshNotifySection() {
  const show = Boolean(store.token);
  $('notifySection').hidden = !show;
  $('scheduleSection').hidden = !show;
  if (!show) return;
  renderScheduleList();
  // ログイン時・起動時（トークン保持時）にサーバーからpullする
  await pullChatSync().catch((e) => log(`チャット履歴の同期失敗（ローカル保持）: ${e.message}`));
  await pullScheduleSync().catch((e) => {
    setStatus('scheduleStatus', `同期失敗（ローカル保持）: ${e.message}`, 'err');
  });
  await loadNotifySettings();
  await loadAnswerLanguage().catch((e) => setStatus('languageStatus', e.message, 'err'));
  await refreshPushState();
}

async function loadNotifySettings() {
  const lib = await loadNotifyLib();
  const result = await api('GET', '/api/me/notify-settings');
  const form = lib.notifySettingsToForm(result?.settings || {});
  $('notifyPush').checked = form.push;
  $('notifyEmail').checked = form.email;
  $('notifyEmailAddress').value = form.emailAddress;
  $('notifyWebhook').checked = form.webhook;
  $('notifyAlarm').checked = form.alarm;
  return result;
}

async function saveNotifySettings() {
  const lib = await loadNotifyLib();
  const payload = lib.formToNotifyPayload({
    push: $('notifyPush').checked,
    email: $('notifyEmail').checked,
    emailAddress: $('notifyEmailAddress').value,
    webhook: $('notifyWebhook').checked,
    alarm: $('notifyAlarm').checked,
  });
  await api('PUT', '/api/me/notify-settings', payload);
  setStatus('notifyStatus', '保存しました', 'ok');
  log('通知設定を保存');
}

function syncJapaneseToneEnabled() {
  // 口調は回答言語が日本語のときだけ有効。それ以外は選べない表示にする。
  const enabled = $('answerLanguage').value === 'ja';
  $('japaneseTone').disabled = !enabled;
  if (typeof renderAuthControls === 'function') renderAuthControls();
  return enabled;
}

async function loadAnswerLanguage() {
  const result = await api('GET', '/api/me/language');
  const language = ['ja', 'en', 'zh', 'ko', 'auto'].includes(result?.language)
    ? result.language : 'ja';
  const japaneseTone = ['keigo', 'tame', 'kansai'].includes(result?.japaneseTone)
    ? result.japaneseTone : 'keigo';
  $('answerLanguage').value = language;
  $('japaneseTone').value = japaneseTone;
  syncJapaneseToneEnabled();
  return language;
}

async function saveAnswerLanguage() {
  const language = $('answerLanguage').value;
  const japaneseTone = $('japaneseTone').value;
  syncJapaneseToneEnabled();
  const result = await api('PUT', '/api/me/language', { language, japaneseTone });
  $('answerLanguage').value = result?.language || language;
  $('japaneseTone').value = ['keigo', 'tame', 'kansai'].includes(result?.japaneseTone)
    ? result.japaneseTone : japaneseTone;
  syncJapaneseToneEnabled();
  setStatus('languageStatus', '回答言語・口調を保存しました', 'ok');
  log(`回答言語を保存: ${$('answerLanguage').value} / 口調: ${$('japaneseTone').value}`);
}

async function currentPushSubscription() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.pushManager) return null;
  return reg.pushManager.getSubscription();
}

async function refreshPushState() {
  const lib = await loadNotifyLib();
  let vapidConfigured = null;
  try {
    const result = await api('GET', '/api/push/subscriptions');
    vapidConfigured = result?.vapidConfigured;
  } catch { /* 未ログイン等は下の表示で足りる */ }
  const state = lib.pushSupportState({
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    permission: 'Notification' in window ? Notification.permission : 'denied',
    vapidConfigured,
  });
  const sub = await currentPushSubscription().catch(() => null);
  setStatus('pushState',
    sub ? `${state.message}（この端末は購読済み）` : state.message,
    sub ? 'ok' : (state.state === 'denied' || state.state === 'unconfigured' ? 'err' : ''));
  return { state, subscription: sub };
}

async function enablePush() {
  const lib = await loadNotifyLib();
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('このブラウザはWeb Pushに対応していません');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('通知が許可されませんでした。ブラウザのサイト設定から許可してください');
  }
  // VAPID公開鍵取得 (未設定ならサーバーが503で理由を返す)
  const keyResult = await api('GET', '/api/push/vapid-public-key');
  const publicKey = keyResult?.publicKey;
  if (!publicKey) throw new Error('サーバーからVAPID公開鍵が返りませんでした');
  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: lib.urlBase64ToUint8Array(publicKey),
    });
  }
  await api('POST', '/api/push/subscriptions', lib.subscriptionToPayload(sub));
  setStatus('pushStatus', 'この端末の購読を登録しました', 'ok');
  log('プッシュ購読を登録');
  await refreshPushState();
  await renderPushWizard().catch(() => {});
}

async function disablePush() {
  const lib = await loadNotifyLib();
  const sub = await currentPushSubscription();
  if (sub) {
    await api('DELETE',
      `/api/push/subscriptions?endpoint=${encodeURIComponent(sub.endpoint)}`)
      .catch((e) => log(`サーバー側の購読削除失敗: ${e.message}`));
    await sub.unsubscribe().catch(() => {});
  }
  setStatus('pushStatus', 'この端末の購読を解除しました', 'ok');
  await refreshPushState();
}

// スケジュール/リマインド: サーバー同期（/api/me/sync/reminders|schedules）。
// ローカル（localStorage）はキャッシュ兼オフライン保持。ログイン時にpull、
// 変更時にデバウンスpush。失敗時はローカル保持＋その旨を表示する。
// 競合は updatedAt の新しい方を採用し、競合したことを表示する。
const SCHEDULE_SYNC_KINDS = { reminder: 'reminders', schedule: 'schedules' };
let scheduleSyncTimer = null;
const scheduleSyncPending = new Set();

function localScheduleItems() {
  try { return JSON.parse(localStorage.getItem('kinomi.scheduleItems') || '[]'); }
  catch { return []; }
}
function saveLocalScheduleItems(items) {
  localStorage.setItem('kinomi.scheduleItems', JSON.stringify(items));
}
function scheduleSyncMeta() {
  try { return JSON.parse(localStorage.getItem('kinomi.scheduleSyncMeta') || '{}'); }
  catch { return {}; }
}
function saveScheduleSyncMeta(meta) {
  localStorage.setItem('kinomi.scheduleSyncMeta', JSON.stringify(meta));
}
function clearScheduleSyncLocal() {
  if (scheduleSyncTimer) clearTimeout(scheduleSyncTimer);
  scheduleSyncTimer = null;
  scheduleSyncPending.clear();
  localStorage.removeItem('kinomi.scheduleItems');
  localStorage.removeItem('kinomi.scheduleSyncMeta');
}
function itemsForSyncKind(kind) {
  const itemKind = kind === 'schedules' ? 'schedule' : 'reminder';
  return localScheduleItems().filter((i) => (i.kind === 'schedule' ? 'schedule' : 'reminder') === itemKind);
}
function replaceItemsForSyncKind(kind, items) {
  const itemKind = kind === 'schedules' ? 'schedule' : 'reminder';
  const others = localScheduleItems()
    .filter((i) => (i.kind === 'schedule' ? 'schedule' : 'reminder') !== itemKind);
  const normalized = (Array.isArray(items) ? items : [])
    .map((i) => ({ ...i, kind: itemKind }));
  saveLocalScheduleItems([...others, ...normalized]);
}
function syncRecordOf(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload.current && typeof payload.current === 'object' ? payload.current : payload;
  if (!('data' in rec) && !('version' in rec) && !('updatedAt' in rec)) return null;
  return { data: rec.data ?? null, updatedAt: rec.updatedAt || null, version: rec.version ?? null };
}

async function pullScheduleSync() {
  if (!store.token) return;
  const meta = scheduleSyncMeta();
  const notes = [];
  for (const kind of ['reminders', 'schedules']) {
    try {
      const record = syncRecordOf(await api('GET', `/api/me/sync/${kind}`));
      const local = itemsForSyncKind(kind);
      const localUpdatedAt = meta[kind]?.localUpdatedAt || null;
      if (!record || record.data === null || record.data === undefined) {
        if (local.length) scheduleSyncPending.add(kind); // 初回push
        continue;
      }
      const serverTime = record.updatedAt ? Date.parse(record.updatedAt) : null;
      const localTime = localUpdatedAt ? Date.parse(localUpdatedAt) : null;
      if (JSON.stringify(local) === JSON.stringify(record.data)) {
        meta[kind] = { version: record.version, updatedAt: record.updatedAt, localUpdatedAt: record.updatedAt, dirty: false };
      } else if (local.length && localTime && (!serverTime || localTime > serverTime)) {
        meta[kind] = { ...(meta[kind] || {}), version: record.version };
        scheduleSyncPending.add(kind);
        notes.push('競合: ローカルの新しい方を採用');
      } else {
        replaceItemsForSyncKind(kind, record.data);
        meta[kind] = { version: record.version, updatedAt: record.updatedAt, localUpdatedAt: record.updatedAt, dirty: false };
        if (local.length && localTime) notes.push('競合: サーバーの新しい方を採用');
      }
    } catch (err) {
      notes.push(`同期失敗（ローカル保持）: ${err.message}`);
    }
  }
  saveScheduleSyncMeta(meta);
  await renderScheduleList();
  if (scheduleSyncPending.size) await pushScheduleSync();
  else if (notes.length) {
    setStatus('scheduleStatus', notes.join(' / '), notes.some((n) => n.includes('失敗')) ? 'err' : 'ok');
  } else {
    setStatus('scheduleStatus', 'サーバーと同期済み', 'ok');
  }
}

async function pushScheduleSync() {
  if (!store.token || !scheduleSyncPending.size) return;
  const kinds = [...scheduleSyncPending];
  scheduleSyncPending.clear();
  const meta = scheduleSyncMeta();
  const notes = [];
  for (const kind of kinds) {
    const localUpdatedAt = meta[kind]?.localUpdatedAt || new Date().toISOString();
    try {
      const record = syncRecordOf(await api('PUT', `/api/me/sync/${kind}`, {
        data: itemsForSyncKind(kind),
        ...(meta[kind]?.version !== undefined && meta[kind]?.version !== null
          ? { version: meta[kind].version } : {}),
        updatedAt: localUpdatedAt,
      }));
      meta[kind] = {
        version: record?.version ?? meta[kind]?.version ?? null,
        updatedAt: record?.updatedAt || localUpdatedAt,
        localUpdatedAt, dirty: false,
      };
    } catch (err) {
      const current = err.status === 409 ? syncRecordOf(err.body) : null;
      if (current) {
        const serverTime = current.updatedAt ? Date.parse(current.updatedAt) : null;
        const localTime = Date.parse(localUpdatedAt);
        if (localTime && (!serverTime || localTime > serverTime)) {
          // ローカルが新しい: サーバーのversionで1回だけ再送
          try {
            const record = syncRecordOf(await api('PUT', `/api/me/sync/${kind}`, {
              data: itemsForSyncKind(kind), version: current.version, updatedAt: localUpdatedAt,
            }));
            meta[kind] = { version: record?.version ?? null, updatedAt: record?.updatedAt || localUpdatedAt, localUpdatedAt, dirty: false };
            notes.push('競合: ローカルの新しい方を採用');
            continue;
          } catch (retryErr) {
            notes.push(`同期失敗（ローカル保持）: ${retryErr.message}`);
          }
        } else {
          replaceItemsForSyncKind(kind, current.data);
          meta[kind] = { version: current.version, updatedAt: current.updatedAt, localUpdatedAt: current.updatedAt, dirty: false };
          notes.push('競合: サーバーの新しい方を採用');
          continue;
        }
      } else {
        notes.push(`同期失敗（ローカル保持）: ${err.message}`);
      }
      meta[kind] = { ...(meta[kind] || {}), localUpdatedAt, dirty: true };
    }
  }
  saveScheduleSyncMeta(meta);
  await renderScheduleList();
  if (notes.length) {
    setStatus('scheduleStatus', notes.join(' / '), notes.some((n) => n.includes('失敗')) ? 'err' : 'ok');
  } else {
    setStatus('scheduleStatus', 'サーバーと同期済み', 'ok');
  }
}

// 変更時: ローカル保存済みの前提で、対象kindをデバウンスpush予約する。
function notifyScheduleChanged(itemKind) {
  const kind = SCHEDULE_SYNC_KINDS[itemKind] || 'reminders';
  const meta = scheduleSyncMeta();
  meta[kind] = { ...(meta[kind] || {}), localUpdatedAt: new Date().toISOString(), dirty: true };
  saveScheduleSyncMeta(meta);
  scheduleSyncPending.add(kind);
  if (scheduleSyncTimer) clearTimeout(scheduleSyncTimer);
  scheduleSyncTimer = setTimeout(() => {
    scheduleSyncTimer = null;
    pushScheduleSync().catch((e) => setStatus('scheduleStatus', `同期失敗（ローカル保持）: ${e.message}`, 'err'));
  }, 800);
}

// チャット履歴: サーバー同期（/api/me/sync/chats）。
// ローカル（localStorage kinomi.chatHistory）はキャッシュ兼オフライン保持。
// ログイン時にpull、送信・回答確定時にデバウンスpush。競合はスケジュール同期と
// 同じく楽観ロック（version）＋ updatedAt の新しい方を採用する。
// サーバー側は最新200件・1MB上限で古いものから間引く。
// ログアウト・サーバー切替ではローカル履歴とメタを消し、別ユーザーの履歴と
// 混ざらないようにする。未ログイン時は従来どおりローカルのみ。
function chatSyncMeta() {
  try { return JSON.parse(localStorage.getItem('kinomi.chatSyncMeta') || '{}'); }
  catch { return {}; }
}
function saveChatSyncMeta(meta) {
  localStorage.setItem('kinomi.chatSyncMeta', JSON.stringify(meta));
}
function clearChatSyncLocal() {
  if (chatSyncTimer) clearTimeout(chatSyncTimer);
  chatSyncTimer = null;
  chatSyncPending = false;
  localStorage.removeItem('kinomi.chatHistory');
  localStorage.removeItem('kinomi.chatSyncMeta');
  renderContextUsage();
  if (typeof renderChat === 'function') renderChat();
}
function applyServerChatHistory(items) {
  applyingChatSync = true;
  try {
    saveChatHistory(Array.isArray(items) ? items : []);
  } finally {
    applyingChatSync = false;
  }
}

async function pullChatSync() {
  if (!store.token) return;
  const meta = chatSyncMeta();
  try {
    const record = syncRecordOf(await api('GET', '/api/me/sync/chats'));
    const local = chatHistory();
    if (!record || record.data === null || record.data === undefined
      || (Array.isArray(record.data) && !record.data.length && !record.version)) {
      // サーバー未保存: ローカル履歴があれば初回pushで移行する
      if (local.length) {
        chatSyncPending = true;
        await pushChatSync();
      }
      return;
    }
    const serverItems = Array.isArray(record.data) ? record.data : [];
    const serverTime = record.updatedAt ? Date.parse(record.updatedAt) : null;
    const localTime = meta.localUpdatedAt ? Date.parse(meta.localUpdatedAt) : null;
    if (JSON.stringify(local) === JSON.stringify(serverItems)) {
      saveChatSyncMeta({
        version: record.version, updatedAt: record.updatedAt,
        localUpdatedAt: record.updatedAt, dirty: false,
      });
    } else if (local.length && meta.dirty && localTime
      && (!serverTime || localTime > serverTime)) {
      // 未送信のローカル変更が新しい: サーバーのversionを土台にpushする
      saveChatSyncMeta({ ...meta, version: record.version });
      chatSyncPending = true;
      log('チャット履歴の競合: ローカルの新しい方を採用');
      await pushChatSync();
    } else {
      applyServerChatHistory(serverItems);
      saveChatSyncMeta({
        version: record.version, updatedAt: record.updatedAt,
        localUpdatedAt: record.updatedAt, dirty: false,
      });
      if (local.length && localTime) log('チャット履歴の競合: サーバーの新しい方を採用');
    }
  } catch (err) {
    log(`チャット履歴の同期失敗（ローカル保持）: ${err.message}`);
  }
}

async function pushChatSync() {
  if (!store.token || !chatSyncPending) return;
  chatSyncPending = false;
  const meta = chatSyncMeta();
  const localUpdatedAt = meta.localUpdatedAt || new Date().toISOString();
  try {
    const record = syncRecordOf(await api('PUT', '/api/me/sync/chats', {
      data: chatHistory(),
      ...(meta.version !== undefined && meta.version !== null
        ? { version: meta.version } : {}),
      updatedAt: localUpdatedAt,
    }));
    saveChatSyncMeta({
      version: record?.version ?? meta.version ?? null,
      updatedAt: record?.updatedAt || localUpdatedAt,
      localUpdatedAt, dirty: false,
    });
  } catch (err) {
    const current = err.status === 409 ? syncRecordOf(err.body) : null;
    if (current) {
      const serverTime = current.updatedAt ? Date.parse(current.updatedAt) : null;
      const localTime = Date.parse(localUpdatedAt);
      if (localTime && (!serverTime || localTime > serverTime)) {
        // ローカルが新しい: サーバーのversionで1回だけ再送
        try {
          const record = syncRecordOf(await api('PUT', '/api/me/sync/chats', {
            data: chatHistory(), version: current.version, updatedAt: localUpdatedAt,
          }));
          saveChatSyncMeta({
            version: record?.version ?? null,
            updatedAt: record?.updatedAt || localUpdatedAt,
            localUpdatedAt, dirty: false,
          });
          log('チャット履歴の競合: ローカルの新しい方を採用');
          return;
        } catch (retryErr) {
          log(`チャット履歴の同期失敗（ローカル保持）: ${retryErr.message}`);
        }
      } else {
        applyServerChatHistory(Array.isArray(current.data) ? current.data : []);
        saveChatSyncMeta({
          version: current.version, updatedAt: current.updatedAt,
          localUpdatedAt: current.updatedAt, dirty: false,
        });
        log('チャット履歴の競合: サーバーの新しい方を採用');
        return;
      }
    } else {
      log(`チャット履歴の同期失敗（ローカル保持）: ${err.message}`);
    }
    saveChatSyncMeta({ ...meta, localUpdatedAt, dirty: true });
    chatSyncPending = true; // 次回pull/変更時に再試行する
  }
}

// 変更時: ローカル保存済みの前提でデバウンスpush予約する。
function notifyChatChanged() {
  if (!store.token) return;
  const meta = chatSyncMeta();
  saveChatSyncMeta({ ...meta, localUpdatedAt: new Date().toISOString(), dirty: true });
  chatSyncPending = true;
  if (chatSyncTimer) clearTimeout(chatSyncTimer);
  chatSyncTimer = setTimeout(() => {
    chatSyncTimer = null;
    pushChatSync().catch((e) => log(`チャット履歴の同期失敗（ローカル保持）: ${e.message}`));
  }, 800);
}

async function renderScheduleList() {
  const lib = await loadNotifyLib();
  const items = lib.normalizeScheduleItems(localScheduleItems());
  const list = $('scheduleList');
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = '<li class="empty">まだありません</li>';
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'card';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = lib.scheduleItemLabel(item);
    if (item.done) title.style.textDecoration = 'line-through';
    const row = document.createElement('div');
    row.className = 'row';
    const doneBtn = document.createElement('button');
    doneBtn.textContent = item.done ? '未完了に戻す' : '完了';
    doneBtn.onclick = () => {
      const all = localScheduleItems().map((i) =>
        (i.id === item.id ? { ...i, done: !item.done } : i));
      saveLocalScheduleItems(all);
      renderScheduleList();
      notifyScheduleChanged(item.kind);
    };
    const delBtn = document.createElement('button');
    delBtn.className = 'danger';
    delBtn.textContent = '削除';
    delBtn.onclick = () => {
      saveLocalScheduleItems(localScheduleItems().filter((i) => i.id !== item.id));
      renderScheduleList();
      notifyScheduleChanged(item.kind);
    };
    row.append(doneBtn, delBtn);
    li.append(title, row);
    list.append(li);
  }
}

async function addScheduleItem() {
  const title = $('scheduleTitle').value.trim();
  if (!title) throw new Error('タイトルを入力してください');
  const atRaw = $('scheduleAt').value;
  const items = localScheduleItems();
  items.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title,
    at: atRaw ? new Date(atRaw).toISOString() : '',
    kind: $('scheduleKind').value,
    done: false,
  });
  saveLocalScheduleItems(items);
  $('scheduleTitle').value = '';
  $('scheduleAt').value = '';
  setStatus('scheduleStatus', '追加しました（同期中…）', 'ok');
  await renderScheduleList();
  notifyScheduleChanged($('scheduleKind').value);
}

// ---- admin: プッシュ通知セットアップ導線 ----

async function renderPushWizard(settings) {
  const lib = await loadAdminLib();
  let current = settings;
  if (!current) {
    if ($('adminSection').hidden) return;
    const result = await api('GET', '/api/admin/settings').catch(() => null);
    current = result?.settings || {};
  }
  const sub = await currentPushSubscription().catch(() => null);
  const progress = lib.pushWizardProgress(current, {
    subscribed: Boolean(sub),
    testSent: pushTestSent,
  });
  $('pushWizardProgressBar').style.width = `${progress.percent}%`;
  $('pushWizardProgressText').textContent =
    `${progress.done}/${progress.total} 完了`;
  const wrap = $('pushWizardSteps');
  wrap.innerHTML = '';
  lib.PUSH_SETUP_STEPS.forEach((step, i) => {
    const done = progress.doneIds.includes(step.id);
    const div = document.createElement('div');
    div.className = `wizard-step${done ? ' done' : ''}`;
    div.innerHTML = `<div class="step-head">${done ? '✓' : `${i + 1}.`} ${escapeHtml(step.title)}</div>`
      + `<p>${escapeHtml(step.body)}</p>`;
    wrap.append(div);
  });
}

async function generateVapid() {
  const subject = $('adminVapidSubject').value.trim();
  const result = await api('POST', '/api/admin/push/generate-vapid',
    subject ? { subject } : {});
  $('adminVapidPublicKey').value = result?.publicKey || '';
  setStatus('adminPushGenerateStatus',
    result?.note || '鍵を生成して保存しました', 'ok');
  log(`VAPID鍵を生成（公開鍵: ${result?.publicKey || ''}）`);
  await loadAdminSettings();
}

async function savePushSettings() {
  const lib = await loadAdminLib();
  const payload = buildAdminSettingsPayload(lib, {
    ...readAdminForm(),
    vapidPublicKey: $('adminVapidPublicKey').value,
    vapidPrivateKey: $('adminVapidPrivateKey').value,
    vapidSubject: $('adminVapidSubject').value,
  });
  await api('PUT', '/api/admin/settings', payload);
  $('adminVapidPrivateKey').value = '';
  $('adminLlmApiKey').value = '';
  setStatus('adminPushStatus', 'プッシュ設定を保存しました', 'ok');
  log('プッシュ設定を保存');
  await loadAdminSettings();
}

async function testPush() {
  // 未設定/未購読はサーバーが理由付きで返す
  const result = await api('POST', '/api/admin/push/test', {});
  pushTestSent = (result?.sent || 0) > 0;
  const detail = (result?.results || [])
    .map((r) => (r.ok ? '送信OK' : `失敗: ${r.error || r.code || r.status || ''}`))
    .join(' / ');
  setStatus('adminPushStatus',
    `テスト送信: ${result?.sent || 0}/${result?.attempted || 0} 件 ${detail}`,
    pushTestSent ? 'ok' : 'err');
  log(`プッシュテスト送信: ${result?.sent || 0}/${result?.attempted || 0}`);
  await renderPushWizard();
}

// ---- 配線 ----

function guard(statusId, fn) {
  return async (...args) => {
    try { await fn(...args); } catch (err) {
      setStatus(statusId, err.message, 'err');
      log(`エラー: ${err.message}`);
    }
  };
}

renderServerControls();
$('serverSelect').onchange = guard('serverStatus', () => switchServer($('serverSelect').value));
$('serverAddBtn').onclick = guard('serverStatus', addServerFromForm);
$('serverSaveBtn').onclick = guard('serverStatus', saveServerEdit);
$('serverRemoveBtn').onclick = guard('serverStatus', removeCurrentServer);
$('serverTestBtn').onclick = guard('serverStatus', testServerConnection);
$('loginBtn').onclick = guard('loginStatus', login);
$('logoutBtn').onclick = logout;
$('registerBtn').onclick = guard('deviceStatus', registerThisDevice);
$('devicesBtn').onclick = guard('deviceStatus', refreshDevices);
$('sendTaskBtn').onclick = guard('taskStatus', sendTask);
{
  const settings = contextSettings();
  $('contextEnabled').checked = settings.enabled;
  $('contextLimit').value = settings.limitTokens;
  $('contextThreshold').value = settings.thresholdPercent;
  for (const id of ['contextEnabled', 'contextLimit', 'contextThreshold']) {
    $(id).addEventListener('change', saveContextSettings);
  }
  renderContextUsage();
}
$('compactContextBtn').onclick = guard('taskStatus', compactContext);
$('imageDropzone').onclick = () => { if (store.token) $('imageInput').click(); };
$('imageDropzone').addEventListener('keydown', (e) => {
  if (!store.token) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('imageInput').click(); }
});
$('imageInput').addEventListener('change', guard('taskStatus', async () => {
  await addImageFiles($('imageInput').files);
  $('imageInput').value = '';
}));
for (const eventName of ['dragenter', 'dragover']) {
  $('imageDropzone').addEventListener(eventName, (e) => {
    e.preventDefault();
    $('imageDropzone').classList.add('dragover');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  $('imageDropzone').addEventListener(eventName, (e) => {
    e.preventDefault();
    $('imageDropzone').classList.remove('dragover');
  });
}
$('imageDropzone').addEventListener('drop', guard('taskStatus', async (e) => {
  if (!store.token) return;
  await addImageFiles(e.dataTransfer?.files);
}));
$('screenshotBtn').onclick = guard('screenshotStatus', requestScreenshot);
$('screenshotAuto').addEventListener('change', guard('screenshotStatus', async () => {
  await setScreenshotAuto($('screenshotAuto').checked);
}));
$('pollBtn').onclick = guard('connStatus', pollRelay);
$('knowhowBtn').onclick = guard('knowhowStatus', refreshKnowhow);
$('khShareBtn').onclick = guard('knowhowStatus', shareKnowhow);
$('alarmAuto').checked = store.alarmAuto;
$('alarmAuto').addEventListener('change', () => { store.alarmAuto = $('alarmAuto').checked; });
$('alarmTestBtn').onclick = () => ringAlarmNow('テスト');
$('alarmStopBtn').onclick = async () => {
  await window.KinomiAlarm?.stopAlarm().catch(() => {});
  setStatus('alarmStatus', '止めました');
};

document.querySelectorAll('[data-lib-tab]').forEach((btn) => {
  btn.onclick = guard('libStatus', () => switchLibraryTab(btn.dataset.libTab));
});
$('libReloadBtn').onclick = guard('libStatus', loadLibrary);
$('libSearch').addEventListener('input', () => { renderLibraryList(); });
$('libAddStepBtn').onclick = () => {
  const form = readLibraryForm();
  const kinds = libraryLib ? libraryLib.stepKindsFor(libType) : [];
  form.steps.push({ kind: kinds[0]?.value || 'instruction', text: '' });
  renderLibrarySteps(form.steps);
};
$('libSaveBtn').onclick = guard('libFormStatus', saveLibraryItem);
$('libTemplateBtn').onclick = guard('libFormStatus', fillLibraryTemplate);
$('libCancelBtn').onclick = () => { resetLibraryForm(); };

$('adminSaveBtn').onclick = guard('adminSettingsStatus', saveAdminSettings);
$('adminLlmSaveBtn').onclick = guard('adminLlmStatus', saveLlmForceSettings);
$('adminCreateUserBtn').onclick = guard('adminCreateUserStatus', createAdminUser);
$('adminReloadBtn').onclick = guard('adminSettingsStatus', loadAdminSettings);
$('adminGoogleSaveBtn').onclick = guard('adminGoogleStatus', saveGoogleSettings);
$('adminUsersBtn').onclick = guard('adminUsersStatus', loadAdminUsers);
$('adminTokenReloadBtn').onclick = guard('adminTokenStatus', loadAdminTokenUsage);
$('tokenUsageReloadBtn').onclick = guard('tokenUsageStatus', loadTokenUsage);
$('pushEnableBtn').onclick = guard('pushStatus', enablePush);
$('pushDisableBtn').onclick = guard('pushStatus', disablePush);
$('notifySaveBtn').onclick = guard('notifyStatus', saveNotifySettings);
$('notifyReloadBtn').onclick = guard('notifyStatus', async () => {
  await loadNotifySettings();
  await loadAnswerLanguage();
});
$('answerLanguage').onchange = guard('languageStatus', saveAnswerLanguage);
$('japaneseTone').onchange = guard('languageStatus', saveAnswerLanguage);
$('scheduleAddBtn').onclick = guard('scheduleStatus', addScheduleItem);
$('adminPushGenerateBtn').onclick = guard('adminPushGenerateStatus', generateVapid);
$('adminPushSaveBtn').onclick = guard('adminPushStatus', savePushSettings);
$('adminPushTestBtn').onclick = guard('adminPushStatus', testPush);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'kinomi-push-subscription-change') {
      log('プッシュ購読が更新されました。再購読のため通知許可を押し直してください');
      refreshPushState().catch(() => {});
    }
  });
}


// ---- 入口・サイドバー・ダイアログ配線 ----
$('showLoginBtn').onclick = () => showAuthForm('login');
$('sideLoginBtn').onclick = () => { authOverlayOpen = false; showAuthForm('login'); renderAuthView(); };
$('sideSignupBtn').onclick = () => { authOverlayOpen = false; showAuthForm('signup'); renderAuthView(); };
$('showSignupBtn').onclick = () => showAuthForm('signup');
$('toSignupBtn').onclick = () => showAuthForm('signup');
$('toLoginBtn').onclick = () => showAuthForm('login');
$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  guard('loginStatus', login)();
});
$('signupForm').addEventListener('submit', (e) => {
  e.preventDefault();
  guard('signupStatus', signup)();
});
$('authCloseBtn').onclick = () => { authOverlayOpen = false; renderAuthView(); };
$('serverOpenBtn').onclick = () => {
  authOverlayOpen = true;
  $('serverDetails').open = true;
  renderAuthView();
};
// ---- モバイル: サイドバーのスワイプ開閉 ----
// 判定は純粋関数に切り出し、テスト可能にする。
const SIDEBAR_SWIPE_EDGE_PX = 24; // 閉じているときに開ける左端の幅
const SIDEBAR_SWIPE_VELOCITY = 0.45; // px/ms。これ以上速ければ距離が短くても開閉する
function isHorizontalSwipe(dx, dy) {
  return Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy) * 1.25;
}
function sidebarSwipeOffset(open, dx, width) {
  // 指に追従させる translateX(px)。開: 0〜-width、閉: -width〜0
  const clamped = Math.max(-width, Math.min(0, (open ? 0 : -width) + dx));
  return clamped;
}
function sidebarSwipeDecision({ open, dx, dy, velocityX, width }) {
  if (!isHorizontalSwipe(dx, dy)) return 'ignore';
  const threshold = width / 3;
  if (open) {
    return (dx <= -threshold || (dx <= -24 && velocityX <= -SIDEBAR_SWIPE_VELOCITY))
      ? 'close' : 'return';
  }
  return (dx >= threshold || (dx >= 24 && velocityX >= SIDEBAR_SWIPE_VELOCITY))
    ? 'open' : 'return';
}
function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', open);
  $('sidebarToggle').setAttribute('aria-expanded', String(open));
}
function initSidebarSwipe() {
  const sidebar = $('sidebar');
  const backdrop = $('sidebarBackdrop');
  const mobile = () => window.matchMedia('(max-width:820px)').matches;
  let drag = null;
  const finish = (decision) => {
    document.body.classList.remove('sidebar-dragging');
    sidebar.style.transform = '';
    backdrop.style.opacity = '';
    if (decision === 'close') setSidebarOpen(false);
    else if (decision === 'open') setSidebarOpen(true);
    drag = null;
  };
  document.addEventListener('touchstart', (e) => {
    if (!mobile() || e.touches.length !== 1) return;
    if (document.querySelector('dialog[open]')) return;
    const t = e.touches[0];
    const open = document.body.classList.contains('sidebar-open');
    if (!open && t.clientX > SIDEBAR_SWIPE_EDGE_PX) return;
    drag = {
      open, startX: t.clientX, startY: t.clientY, dx: 0, dy: 0,
      startedAt: performance.now(), horizontal: false,
      width: sidebar.getBoundingClientRect().width || 264,
    };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!drag || e.touches.length !== 1) return;
    const t = e.touches[0];
    drag.dx = t.clientX - drag.startX;
    drag.dy = t.clientY - drag.startY;
    if (!drag.horizontal) {
      // 縦方向が優勢ならスクロールに譲って追跡をやめる
      if (Math.abs(drag.dy) >= 10 && Math.abs(drag.dy) >= Math.abs(drag.dx)) { drag = null; return; }
      if (!isHorizontalSwipe(drag.dx, drag.dy)) return;
      drag.horizontal = true;
      document.body.classList.add('sidebar-dragging');
    }
    e.preventDefault();
    const offset = sidebarSwipeOffset(drag.open, drag.dx, drag.width);
    sidebar.style.transform = `translateX(${offset}px)`;
    backdrop.style.opacity = String(Math.max(0, Math.min(1, 1 + offset / drag.width)));
  }, { passive: false });
  const end = () => {
    if (!drag) return;
    if (!drag.horizontal) { drag = null; return; }
    const elapsed = Math.max(1, performance.now() - drag.startedAt);
    finish(sidebarSwipeDecision({
      open: drag.open, dx: drag.dx, dy: drag.dy,
      velocityX: drag.dx / elapsed, width: drag.width,
    }));
  };
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', () => { if (drag?.horizontal) finish('return'); else drag = null; }, { passive: true });
  backdrop.addEventListener('click', () => setSidebarOpen(false));
}
$('sidebarToggle').onclick = () =>
  setSidebarOpen(!document.body.classList.contains('sidebar-open'));
initSidebarSwipe();
$('newChatBtn').onclick = newChat;
// 履歴クリックで、その指示を入力欄へ戻して編集・再送できるようにする
$('chatMessages').addEventListener('click', async (e) => {
  const copyBtn = e.target.closest?.('[data-copy-code]');
  if (copyBtn) {
    const code = copyBtn.closest('.code-block')?.querySelector('pre code')?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = 'コピーしました';
    } catch {
      copyBtn.textContent = 'コピー失敗';
    }
    setTimeout(() => { copyBtn.textContent = 'コピー'; }, 1500);
    return;
  }
  if (e.target.closest?.('[data-stop-stream]')) {
    if (streamAbort) streamAbort.abort();
    return;
  }
  if (e.target.closest?.('[data-retry-stream]')) {
    const item = pendingStatuses.find((x) => x.kind === 'stream' && x.state === 'error');
    if (item) streamChat(item.instruction, item.messages);
    return;
  }
  const relayId = e.target.closest?.('[data-relay-cancel],[data-relay-resend],[data-relay-direct]');
  if (relayId) {
    const id = relayId.dataset.relayCancel || relayId.dataset.relayResend
      || relayId.dataset.relayDirect;
    const item = pendingStatuses.find((x) => x.kind === 'relay' && x.id === id);
    if (!item) return;
    try {
      if (relayId.hasAttribute('data-relay-cancel')) cancelRelay(item);
      else if (relayId.hasAttribute('data-relay-resend')) await resendRelay(item);
      else await directGenerateRelay(item);
    } catch (err) {
      setStatus('taskStatus', err.message, 'err');
      log(`タスク操作失敗: ${err.message}`);
    }
  }
});
$('historyList').addEventListener('click', (e) => {
  const item = e.target.closest?.('.history-item');
  if (!item || item.disabled || !store.token) return;
  $('instruction').value = item.title || item.textContent || '';
  showPanel('chat');
  $('instruction').focus();
});
document.querySelectorAll('[data-nav]').forEach((btn) => {
  btn.onclick = () => showPanel(btn.dataset.nav);
});
document.querySelectorAll('dialog.app-dialog').forEach((dlg) => {
  dlg.querySelector('[data-dialog-close]')?.addEventListener('click', () => dlg.close());
  // 背景クリックで閉じる（Escは<dialog>標準）
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
});
$('attachBtn').onclick = () => { if (store.token) $('imageInput').click(); };
$('instruction').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    guard('taskStatus', sendTask)();
  }
});
$('settingsOpenBtn').onclick = () => openSettings();
$('llmSetupOpenAdminBtn').onclick = () => openSettings('admin');
document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
  btn.onclick = () => selectSettingsTab(btn.dataset.settingsTab);
});
selectSettingsTab(settingsTab);
renderChat();
renderAuthView();

refreshConnStatus();
renderApprovals();
// 未ログインでも公開設定（未ログイン使用の可否）と強制LLM状態を表示する。
refreshServerPublicState().catch(() => {});
if (store.token) {
  verifySession().then((ok) => {
    if (!ok) return;
    startPolling();
    refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
  refreshNotifySection().catch((e) => log(`通知設定取得失敗: ${e.message}`));
    refreshTokenSection().catch((e) => log(`トークン使用量取得失敗: ${e.message}`));
  });
}
