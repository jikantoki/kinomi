const $ = (id) => document.getElementById(id);
const PHASES = ['investigate', 'plan', 'implement', 'verify', 'report'];
const PHASE_LABEL = { investigate: '調査', plan: '計画', implement: '実装', verify: '検証', report: '納品' };
const CATEGORIES = {
  read: '読み取り', write: '作成・変更', delete: '削除', network: 'ネットワーク',
  package: 'パッケージ導入', process: 'プロセス終了', system: 'システム設定',
  script: '任意スクリプト', 'git-read': 'git 読み取り', 'git-write': 'git 変更',
  'git-push': 'git push', unknown: '未分類',
};
let config = null;
let forcedLlmStatus = null; // admin強制LLMの状態（apiKeyは含まれない）
let running = false;
let chatHistory = []; // 会話履歴（圧縮対象）。直近分は原文保持される
let compacting = false;
let attachments = [];
let captureInFlight = false;
// このタスク用のワークフォルダ。設定の既定（config.workspace）とは別に保持する。
let taskFolder = '';
let workfolders = { recent: [], favorites: [] };
let folderInfo = null;
let folderInfoSeq = 0;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const AUDIO_NOTE = '音声ファイルは文字起こし（言語への変換）のみ対応。音楽の理解・生成はできません';
const KIND_LABEL = {
  image: '画像', spreadsheet: '表計算', document: '文書', presentation: 'プレゼン',
  pdf: 'PDF', text: 'テキスト', source: 'ソース', audio: '音声',
};
const KIND_ICON = {
  image: '🖼', spreadsheet: '📊', document: '📄', presentation: '📽',
  pdf: '📕', text: '📝', source: '💻', audio: '🎙',
};
const SOURCE_EXTS = new Set(('js mjs cjs ts tsx jsx vue py rb php java c h cpp hpp cs go rs swift kt kts '
  + 'sh bash ps1 bat cmd sql html htm css scss json jsonc yaml yml toml ini cfg xml').split(' '));
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'log']);

function attachmentKind(file) {
  const name = (file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (file.type?.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return 'image';
  if (ext === 'xlsx') return 'spreadsheet';
  if (ext === 'docx') return 'document';
  if (ext === 'pptx') return 'presentation';
  if (ext === 'pdf') return 'pdf';
  if (['wav', 'mp3'].includes(ext) || file.type === 'audio/wav' || file.type === 'audio/x-wav'
    || file.type === 'audio/mpeg') return 'audio';
  if (SOURCE_EXTS.has(ext)) return 'source';
  if (TEXT_EXTS.has(ext) || file.type?.startsWith('text/')) return 'text';
  return null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function addMsg(text, cls) {
  const div = document.createElement('div');
  div.className = `msg ${cls}`;
  div.textContent = text;
  $('log').appendChild(div);
  $('log').scrollTop = $('log').scrollHeight;
}

function phaseHtml(current) {
  const idx = PHASES.indexOf(current);
  return `<div class="phase">${PHASES.map((p, i) =>
    `<span class="${i < idx ? 'done' : i === idx ? 'now' : ''}">${PHASE_LABEL[p]}</span>`).join('')}</div>`;
}

const CMD_STATUS_LABEL = { running: '▶ 実行中', done: '✓ 完了', failed: '✗ 失敗', denied: '⛔ 拒否' };

function formatElapsed(startedAt, finishedAt) {
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return '';
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function commandHistoryHtml(state, openState) {
  const history = Array.isArray(state.commandHistory) ? state.commandHistory : [];
  if (!history.length) return '';
  const entries = history.map((c, i) => {
    const key = `${i}:${c.startedAt}`;
    const running = c.status === 'running';
    const exit = c.exitCode === null || c.exitCode === undefined ? '' : ` / exit ${c.exitCode}`;
    const elapsed = running
      ? ` <span class="elapsed" data-elapsed-since="${escapeHtml(c.startedAt)}">経過 ${formatElapsed(c.startedAt)}</span>`
      : c.finishedAt ? ` / ${formatElapsed(c.startedAt, c.finishedAt)}` : '';
    return `<details class="cmd-entry ${escapeHtml(c.status || '')}" data-cmd-key="${escapeHtml(key)}"${openState.entries.has(key) ? ' open' : ''}>
      <summary>${CMD_STATUS_LABEL[c.status] || escapeHtml(c.status || '')} ${escapeHtml(c.description || '(説明なし)')}${exit}${elapsed}</summary>
      <div class="cmdline">${escapeHtml(c.command || '')}</div>
      <div class="m">目的: ${c.purpose === 'verify' ? '検証' : 'その他'} / 開始: ${new Date(c.startedAt).toLocaleString('ja-JP')}${c.finishedAt ? ` / 終了: ${new Date(c.finishedAt).toLocaleString('ja-JP')}` : ''}</div>
      ${c.output ? `<pre>${escapeHtml(c.output)}</pre>` : '<div class="m">出力なし</div>'}
    </details>`;
  }).join('');
  const runningCount = history.filter((c) => c.status === 'running').length;
  return `<details class="cmd-history" id="cmdHistory"${openState.history ? ' open' : ''}>
    <summary>コマンド履歴（${history.length}件${runningCount ? ` / 実行中${runningCount}件` : ''}）</summary>
    ${entries}
  </details>`;
}

function renderCurrent(state) {
  if (!state) return;
  // 再描画でアコーディオンが閉じないよう、開閉状態を引き継ぐ。
  const prevHistory = document.querySelector('#current .cmd-history');
  const openState = {
    history: Boolean(prevHistory?.open),
    entries: new Set([...document.querySelectorAll('#current .cmd-entry[open]')]
      .map((el) => el.dataset.cmdKey)),
  };
  const evidence = state.evidence.map((e) =>
    `<div class="m">検証: ${escapeHtml(e.description || e.command)} → exit ${e.exitCode}</div>`).join('');
  $('current').innerHTML = `<div class="task">
    <div class="t">${escapeHtml(state.instruction)}</div>
    ${phaseHtml(state.phase)}
    <div class="m">状態: ${state.status} / ステップ ${state.steps} / リトライ ${state.retries}</div>
    ${state.workspace ? `<div class="m">ワークフォルダ: ${escapeHtml(state.workspace)}</div>` : ''}
    <div class="m">変更: ${state.changedFiles.join(', ') || 'なし'}</div>
    ${evidence}
    ${commandHistoryHtml(state, openState)}
  </div>`;
}

// 実行中コマンドの経過時間を1秒ごとに更新する（再描画はしない）。
setInterval(() => {
  document.querySelectorAll('[data-elapsed-since]').forEach((el) => {
    el.textContent = `経過 ${formatElapsed(el.dataset.elapsedSince)}`;
  });
}, 1000);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function renderHistory() {
  const tasks = await window.kinomi.listTasks();
  $('history').innerHTML = tasks.slice(0, 10).map((t) => `<div class="task">
    <div class="t">${escapeHtml(t.instruction)}</div>
    <div class="m">${t.status} / ${new Date(t.updatedAt).toLocaleString('ja-JP')}${t.workspace ? ` / 📁 ${escapeHtml(t.workspace)}` : ''}</div>
  </div>`).join('') || '<div class="task"><div class="m">まだありません</div></div>';
}

function renderPerms() {
  $('perms').innerHTML = Object.entries(CATEGORIES).map(([key, label]) => `
    <span>${label}</span>
    <select data-cat="${key}">
      <option value="allow" ${config.permissions.categories[key] === 'allow' ? 'selected' : ''}>許可</option>
      <option value="prompt" ${config.permissions.categories[key] === 'prompt' ? 'selected' : ''}>確認</option>
      <option value="deny" ${config.permissions.categories[key] === 'deny' ? 'selected' : ''}>拒否</option>
    </select>`).join('');
}

// ---- 接続先サーバーとLLM強制適用 ----
// トークンと強制LLMのapiKeyはmain側だけが持ち、ここには状態だけが来る。

function activeServerOf(state) {
  const servers = state?.servers?.servers || [];
  return servers.find((s) => s.id === state.servers.activeServerId) || servers[0] || null;
}

// 強制中はLLM欄を読み取り専用にして強制値を表示する（apiKeyは表示しない）。
// 解除されたらローカル設定の値を戻して編集可能にする。
function applyForcedLlmToForm() {
  const forced = Boolean(forcedLlmStatus?.forced);
  for (const id of ['baseUrl', 'model', 'apiKey']) $(id).readOnly = forced;
  if (forced) {
    $('baseUrl').value = forcedLlmStatus.baseUrl || '';
    $('model').value = forcedLlmStatus.model || '';
    $('apiKey').value = '';
    $('apiKey').placeholder = 'admin設定により固定（表示しません）';
  } else if (config?.llm) {
    $('baseUrl').value = config.llm.baseUrl || '';
    $('model').value = config.llm.model || '';
    $('apiKey').value = config.llm.apiKey || '';
    $('apiKey').placeholder = '';
  }
}

function renderServerState(state) {
  if (!state) return;
  if (state.servers) config.servers = state.servers;
  const server = activeServerOf(state);
  if (server) {
    $('serverSelect').innerHTML = state.servers.servers
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}（${escapeHtml(s.url)}）</option>`)
      .join('');
    $('serverSelect').value = server.id;
    $('serverName').value = server.name;
    $('serverUrl').value = server.url;
    $('serverUsername').value = server.username || '';
    $('serverLoginStatus').textContent = server.hasToken
      ? `ログイン中: ${server.username || ''}（${server.name}）${server.hasDeviceId ? ' / この端末は登録済み' : ''}`
      : '未ログイン（タスク実行はできます）';
  }
  const pub = state.serverPublicSettings;
  if (pub) {
    $('guestUseStatus').textContent = !pub.reachable
      ? '接続先サーバーに到達できませんでした（未ログイン使用の可否は不明です）'
      : pub.allowGuestUse === null
        ? '未ログイン使用の可否を取得できませんでした（サーバーが未対応の可能性があります）'
        : pub.allowGuestUse
          ? '未ログイン使用: 可（未ログインでもadminのLLM強制設定が適用されます）'
          : '未ログイン使用: 不可（LLM強制設定の取得にはログインが必要です。タスク実行自体は未ログインでもできます）';
  }
  if (state.forcedLlmStatus) {
    forcedLlmStatus = state.forcedLlmStatus;
    $('forcedLlmStatus').textContent = forcedLlmStatus.forced
      ? `LLM強制適用中: ${forcedLlmStatus.baseUrl} / ${forcedLlmStatus.model}（admin設定により固定）`
        + (forcedLlmStatus.notice ? ` ${forcedLlmStatus.notice}` : '')
      : (forcedLlmStatus.notice
        || 'LLM強制適用: なし（下のローカル設定を使用します）');
    applyForcedLlmToForm();
  }
}

async function serverAction(statusId, fn, doneMessage) {
  try {
    const state = await fn();
    renderServerState(state);
    if (doneMessage) $(statusId).textContent = doneMessage(state);
    return state;
  } catch (err) {
    $(statusId).textContent = `失敗: ${err.message}`;
    addMsg(`サーバー操作に失敗しました: ${err.message}`, 'sys');
    return null;
  }
}

$('serverSelect').onchange = () => serverAction('serverStatus',
  () => window.kinomi.selectServer($('serverSelect').value),
  () => `「${activeServerOf({ servers: config.servers })?.name || ''}」に切り替え、強制設定を取り直しました`);
$('serverAdd').onclick = () => serverAction('serverStatus',
  () => window.kinomi.addServer({ name: $('serverName').value, url: $('serverUrl').value }),
  () => 'サーバーを追加して選択しました');
$('serverSave').onclick = () => serverAction('serverStatus',
  () => window.kinomi.updateServer(config.servers?.activeServerId, {
    name: $('serverName').value, url: $('serverUrl').value,
  }),
  () => 'サーバー情報を保存しました（URL変更時は旧ログイン状態が消去されます）');
$('serverRemove').onclick = () => {
  const server = activeServerOf({ servers: config.servers });
  if (!server) return;
  if (!window.confirm(`サーバー「${server.name}」（${server.url}）を削除しますか？`
    + 'このサーバー用のログイン状態も消えます。')) return;
  serverAction('serverStatus',
    () => window.kinomi.removeServer(server.id),
    () => `「${server.name}」を削除しました`);
};
$('serverTest').onclick = async () => {
  $('serverStatus').textContent = '接続テスト中…';
  try {
    const result = await window.kinomi.testServer($('serverUrl').value);
    $('serverStatus').textContent = result.message;
  } catch (err) {
    $('serverStatus').textContent = `接続テスト失敗: ${err.message}`;
  }
};
$('serverLogin').onclick = async () => {
  const username = $('serverUsername').value.trim();
  try {
    const state = await window.kinomi.loginServer(username, $('serverPassword').value);
    renderServerState(state);
    $('serverLoginStatus').textContent = `ログインしました: ${state.user?.username || username}`;
    addMsg(`サーバーにログインしました: ${state.user?.username || username}`, 'sys');
  } catch (err) {
    $('serverLoginStatus').textContent = `ログイン失敗: ${err.message}`;
  } finally {
    $('serverPassword').value = '';
  }
};
$('serverLogout').onclick = () => serverAction('serverLoginStatus',
  () => window.kinomi.logoutServer(),
  () => 'ログアウトしました（このサーバーのログイン状態だけを消去しました）');
$('serverRegisterDevice').onclick = () => serverAction('serverLoginStatus',
  () => window.kinomi.registerDevice(),
  (state) => `この端末を登録しました${state.deviceId ? ` (id: ${state.deviceId})` : ''}`);
$('aboutLink').onclick = (event) => {
  event.preventDefault();
  window.kinomi.openAbout().catch((err) => addMsg(`製作者情報を開けませんでした: ${err.message}`, 'sys'));
};
// キャッシュfallback等のnoticeをログへ表示する。
window.kinomi.onForcedLlmNotice((notice) => {
  if (notice?.notice) addMsg(notice.notice, 'sys');
});

async function init() {
  config = await window.kinomi.getConfig();
  $('baseUrl').value = config.llm.baseUrl;
  $('model').value = config.llm.model;
  $('apiKey').value = config.llm.apiKey;
  renderServerState({
    servers: config.servers,
    forcedLlmStatus: config.forcedLlmStatus,
    serverPublicSettings: config.serverPublicSettings,
  });
  $('workspace').value = config.workspace;
  $('whitelist').value = config.permissions.whitelist.join(', ');
  $('blacklist').value = config.permissions.blacklist.join(', ');
  config.alarm = { enabled: true, seconds: 15, maxVolume: true, ...(config.alarm || {}) };
  $('alarmEnabled').checked = config.alarm.enabled;
  $('alarmMaxVolume').checked = config.alarm.maxVolume;
  $('alarmSeconds').value = config.alarm.seconds;
  $('sttCommand').value = config.stt?.command || config.voice?.sttCommand || '';
  config.context = { enabled: true, limitTokens: 32768, thresholdPercent: 75, ...(config.context || {}) };
  $('contextEnabled').checked = config.context.enabled !== false;
  $('contextLimit').value = config.context.limitTokens;
  $('contextThreshold').value = config.context.thresholdPercent;
  refreshContextUsage().catch(() => {});
  $('answerLanguage').value = ['ja', 'en', 'zh', 'ko', 'auto'].includes(config.language)
    ? config.language : 'ja';
  $('japaneseTone').value = ['keigo', 'tame', 'kansai'].includes(config.japaneseTone)
    ? config.japaneseTone : 'keigo';
  syncJapaneseToneEnabled();
  config.keepAwake = { enabled: true, preventDisplaySleep: true, onlyDuringTask: true, ...(config.keepAwake || {}) };
  $('keepAwakeEnabled').checked = config.keepAwake.enabled;
  $('keepAwakeDisplay').checked = config.keepAwake.preventDisplaySleep;
  $('keepAwakeOnlyTask').checked = config.keepAwake.onlyDuringTask;
  renderKeepAwakeStatus(config.keepAwakeStatus);
  renderPerms();
  taskFolder = config.workspace || '';
  if (taskFolder) await window.kinomi.rememberWorkfolder(taskFolder).catch(() => {});
  await refreshWorkfolders().catch(() => {});
  renderTaskFolder();
  refreshFolderInfo().catch(() => {});
  renderHistory();
  renderReminders();
  refreshScreenshots().catch(() => {});
  addMsg('Kinomi v0.29。右の設定でLLM API・モデル・ワークスペースを入れて、指示を送ってください。入力欄上の📁でタスクごとのワークフォルダも選べます。', 'sys');
}

$('pick').onclick = async () => {
  const dir = await window.kinomi.pickWorkspace($('workspace').value.trim() || taskFolder);
  if (!dir) return;
  $('workspace').value = dir;
  await window.kinomi.rememberWorkfolder(dir).catch(() => {});
  await refreshWorkfolders().catch(() => {});
  if (!taskFolder) await setTaskFolder(dir, { remember: false });
  else renderTaskFolder();
};

function syncJapaneseToneEnabled() {
  // 口調は回答言語が日本語のときだけ有効。
  $('japaneseTone').disabled = $('answerLanguage').value !== 'ja';
}
$('answerLanguage').onchange = syncJapaneseToneEnabled;

async function saveConfigFromForm(showMessage = true) {
  // LLM強制中は欄が強制値の表示専用なので、ローカル設定へ書き戻さない。
  if (!forcedLlmStatus?.forced) {
    config.llm = { baseUrl: $('baseUrl').value.trim(), model: $('model').value.trim(), apiKey: $('apiKey').value };
  }
  config.workspace = $('workspace').value.trim();
  document.querySelectorAll('#perms select').forEach((sel) => {
    config.permissions.categories[sel.dataset.cat] = sel.value;
  });
  const split = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);
  config.permissions.whitelist = split($('whitelist').value);
  config.permissions.blacklist = split($('blacklist').value);
  config.alarm = {
    enabled: $('alarmEnabled').checked,
    maxVolume: $('alarmMaxVolume').checked,
    seconds: Math.min(600, Math.max(1, Number($('alarmSeconds').value) || 15)),
  };
  config.stt = { ...(config.stt || {}), command: $('sttCommand').value.trim() };
  config.language = $('answerLanguage').value;
  config.japaneseTone = $('japaneseTone').value;
  config.context = {
    ...(config.context || {}),
    enabled: $('contextEnabled').checked,
    limitTokens: Math.min(2000000, Math.max(1024, Number($('contextLimit').value) || 32768)),
    thresholdPercent: Math.min(100, Math.max(10, Number($('contextThreshold').value) || 75)),
  };
  config.keepAwake = {
    enabled: $('keepAwakeEnabled').checked,
    preventDisplaySleep: $('keepAwakeDisplay').checked,
    onlyDuringTask: $('keepAwakeOnlyTask').checked,
  };
  const keepAwakeStatus = await window.kinomi.saveConfig(config);
  renderKeepAwakeStatus(keepAwakeStatus);
  if (!taskFolder && config.workspace) await setTaskFolder(config.workspace);
  else renderTaskFolder();
  if (showMessage) addMsg('設定を保存しました', 'sys');
}
$('save').onclick = () => saveConfigFromForm(true);

function renderKeepAwakeStatus(status) {
  const el = $('keepAwakeStatus');
  if (!el) return;
  if (!status) { el.textContent = '状態を確認中…'; return; }
  if (status.active) {
    el.textContent = status.type === 'prevent-display-sleep'
      ? '● 回避中（画面オフ＋スリープを防止）'
      : '● 回避中（スリープのみ防止、画面は消えます）';
  } else if (!status.settings?.enabled) {
    el.textContent = '○ 回避は無効です';
  } else {
    el.textContent = '○ 現在は回避していません（タスク開始で有効になります）';
  }
}
// チェック変更は保存ボタンを待たず即反映する。
for (const id of ['keepAwakeEnabled', 'keepAwakeDisplay', 'keepAwakeOnlyTask']) {
  $(id).addEventListener('change', () => saveConfigFromForm(false).catch(() => {}));
}


function defaultFolder() {
  return $('workspace').value.trim() || config?.workspace || '';
}

function isFavoriteFolder(folder) {
  return workfolders.favorites.some((f) => f.path === folder);
}

function renderTaskFolder() {
  const cur = $('taskFolder');
  cur.textContent = taskFolder || 'ワークフォルダ未設定';
  cur.title = taskFolder;
  const status = $('taskFolderStatus');
  status.classList.remove('warn');
  if (!taskFolder) {
    status.textContent = '「変更」からフォルダを選んでください';
    status.classList.add('warn');
  } else if (!folderInfo || folderInfo.path !== taskFolder) {
    status.textContent = '状態を確認中…';
  } else if (!folderInfo.exists) {
    status.textContent = '⚠ フォルダが存在しません';
    status.classList.add('warn');
  } else if (folderInfo.isGitRepo) {
    status.textContent = `git: ${folderInfo.branch || '(ブランチ不明)'} / `
      + (folderInfo.dirtyCount ? `未コミット変更 ${folderInfo.dirtyCount}件` : '未コミット変更なし');
  } else {
    status.textContent = folderInfo.message || '';
  }
  const fav = taskFolder && isFavoriteFolder(taskFolder);
  $('folderFavorite').textContent = fav ? '★' : '☆';
  $('folderFavorite').disabled = !taskFolder;
  $('folderResetDefault').style.display =
    taskFolder && defaultFolder() && taskFolder !== defaultFolder() ? '' : 'none';
  $('newFolderParent').textContent = taskFolder
    ? `親フォルダ: ${taskFolder}`
    : '親フォルダ: （先にワークフォルダを選んでください）';
  $('folderCreate').disabled = !taskFolder;
}

function folderItemElement(item) {
  const div = document.createElement('div');
  div.className = `folder-item${item.exists && item.isDirectory ? '' : ' missing'}`;
  const star = document.createElement('span');
  star.className = 'star';
  star.textContent = item.favorite ? '★' : '';
  const label = document.createElement('span');
  label.className = 'path';
  label.textContent = item.path + (item.exists ? '' : '（存在しません）');
  label.title = item.path;
  if (item.exists && item.isDirectory) {
    label.onclick = async () => {
      $('folderPanel').classList.remove('open');
      await setTaskFolder(item.path);
    };
  }
  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = 'ghost';
  favBtn.textContent = item.favorite ? '★解除' : '☆登録';
  favBtn.onclick = async () => {
    workfolders = await window.kinomi.toggleFavoriteWorkfolder(item.path);
    renderFolderLists();
    renderTaskFolder();
  };
  div.append(star, label, favBtn);
  return div;
}

function renderFolderLists() {
  const favWrap = $('favoriteFolders');
  favWrap.innerHTML = '';
  if (workfolders.favorites.length) {
    workfolders.favorites.forEach((item) => favWrap.appendChild(folderItemElement(item)));
  } else {
    favWrap.innerHTML = '<div class="folder-item missing">お気に入りはまだありません</div>';
  }
  const recentWrap = $('recentFolders');
  recentWrap.innerHTML = '';
  if (workfolders.recent.length) {
    workfolders.recent.forEach((item) => recentWrap.appendChild(folderItemElement(item)));
  } else {
    recentWrap.innerHTML = '<div class="folder-item missing">最近使ったフォルダはまだありません</div>';
  }
}

async function refreshWorkfolders() {
  workfolders = await window.kinomi.listWorkfolders();
  renderFolderLists();
  renderTaskFolder();
  return workfolders;
}

async function refreshFolderInfo() {
  const seq = ++folderInfoSeq;
  if (!taskFolder) { folderInfo = null; renderTaskFolder(); return null; }
  const info = await window.kinomi.workfolderInfo(taskFolder);
  if (seq !== folderInfoSeq) return info; // 古い応答で上書きしない
  folderInfo = info;
  renderTaskFolder();
  return info;
}

async function setTaskFolder(folder, { remember = true } = {}) {
  taskFolder = folder || '';
  folderInfo = null;
  renderTaskFolder();
  if (taskFolder && remember) {
    await window.kinomi.rememberWorkfolder(taskFolder).catch(() => {});
    await refreshWorkfolders().catch(() => {});
  }
  await refreshFolderInfo().catch(() => {});
  refreshScreenshots().catch(() => {});
}

$('folderPick').onclick = async () => {
  const dir = await window.kinomi.pickWorkspace(taskFolder || defaultFolder());
  if (dir) await setTaskFolder(dir);
};
$('folderListToggle').onclick = async () => {
  const panel = $('folderPanel');
  panel.classList.toggle('open');
  if (panel.classList.contains('open')) await refreshWorkfolders().catch(() => {});
};
$('folderFavorite').onclick = async () => {
  if (!taskFolder) return;
  workfolders = await window.kinomi.toggleFavoriteWorkfolder(taskFolder);
  renderFolderLists();
  renderTaskFolder();
};
$('folderResetDefault').onclick = async () => {
  if (defaultFolder()) await setTaskFolder(defaultFolder());
};
async function createFolderFromForm() {
  const name = $('newFolderName').value.trim();
  if (!taskFolder || !name) return;
  try {
    const created = await window.kinomi.createWorkfolder(taskFolder, name);
    workfolders = created;
    $('newFolderName').value = '';
    $('folderPanel').classList.remove('open');
    renderFolderLists();
    await setTaskFolder(created.path, { remember: false });
    addMsg(`フォルダを作成して指定しました: ${created.path}`, 'sys');
  } catch (err) {
    addMsg(`フォルダ作成に失敗しました: ${err.message}`, 'sys');
  }
}
$('folderCreate').onclick = createFolderFromForm;
$('newFolderName').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); createFolderFromForm(); }
});

function renderAttachments() {
  const wrap = $('attachments');
  wrap.innerHTML = '';
  attachments.forEach((item) => {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '添付を削除';
    remove.onclick = () => {
      attachments = attachments.filter((a) => a.id !== item.id);
      renderAttachments();
    };
    if (item.kind === 'image') {
      const div = document.createElement('div');
      div.className = 'thumb';
      const img = document.createElement('img');
      img.src = item.dataUrl;
      img.alt = item.name;
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = item.name;
      name.title = item.name;
      div.append(img, remove, name);
      wrap.appendChild(div);
      return;
    }
    const chip = document.createElement('div');
    chip.className = 'chip';
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = KIND_ICON[item.kind] || '📎';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name;
    name.title = item.name;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = `${KIND_LABEL[item.kind] || 'ファイル'} / ${formatBytes(item.size)}`;
    meta.append(name, sub);
    if (item.kind === 'audio') {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = AUDIO_NOTE;
      meta.appendChild(note);
    }
    chip.append(icon, meta, remove);
    wrap.appendChild(chip);
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('ファイルを読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(fileList) {
  const files = [...(fileList || [])];
  for (const file of files) {
    if (attachments.length >= MAX_ATTACHMENTS) {
      addMsg(`添付ファイルは${MAX_ATTACHMENTS}件までです`, 'sys');
      break;
    }
    const kind = attachmentKind(file);
    if (!kind) {
      addMsg(`対応していない形式のため添付しませんでした: ${file.name || '(名前なし)'}`
        + '（画像／xlsx・docx・pptx・pdf／テキスト／ソース／wav・mp3のみ）', 'sys');
      continue;
    }
    const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (file.size > limit) {
      addMsg(`${formatBytes(limit)}を超えるため添付しませんでした: ${file.name}`, 'sys');
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      attachments.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name || `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}.png`,
        mime: file.type || '',
        size: file.size,
        kind,
        dataUrl,
      });
      if (kind === 'audio') addMsg(AUDIO_NOTE, 'sys');
    } catch (err) {
      addMsg(`ファイルを読み込めませんでした: ${err.message}`, 'sys');
    }
  }
  renderAttachments();
}

$('attach').onclick = () => $('imageFiles').click();
$('imageFiles').onchange = async (event) => {
  await addImageFiles(event.target.files);
  event.target.value = '';
};

const composerWrap = $('composerWrap');
for (const type of ['dragenter', 'dragover']) {
  composerWrap.addEventListener(type, (event) => {
    event.preventDefault();
    composerWrap.classList.add('dragging');
  });
}
composerWrap.addEventListener('dragleave', (event) => {
  if (!composerWrap.contains(event.relatedTarget)) composerWrap.classList.remove('dragging');
});
composerWrap.addEventListener('drop', async (event) => {
  event.preventDefault();
  composerWrap.classList.remove('dragging');
  await addImageFiles(event.dataTransfer?.files);
});
document.addEventListener('paste', async (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  await addImageFiles(files);
});

function showCapture(shot) {
  if (!shot?.dataUrl) return;
  const img = $('capturePreview');
  img.src = shot.dataUrl;
  img.style.display = 'block';
  const size = shot.width && shot.height ? ` / ${shot.width}×${shot.height}` : '';
  $('captureMeta').textContent = `${shot.relativePath || shot.name}${size} / ${new Date(shot.savedAt).toLocaleString('ja-JP')}`;
}

async function refreshScreenshots(selectName = '') {
  const items = await window.kinomi.listScreenshots(taskFolder);
  const select = $('screenshotList');
  const current = selectName || select.value;
  select.innerHTML = items.length
    ? items.map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)}</option>`).join('')
    : '<option value="">（なし）</option>';
  if (items.some((item) => item.name === current)) select.value = current;
  return items;
}

async function captureNow({ quiet = false } = {}) {
  if (captureInFlight) return;
  captureInFlight = true;
  $('captureDesktop').disabled = true;
  try {
    await saveConfigFromForm(false);
    const shot = await window.kinomi.captureDesktop(taskFolder);
    showCapture(shot);
    await refreshScreenshots(shot.name);
  } catch (err) {
    $('captureMeta').textContent = `キャプチャ失敗: ${err.message}`;
    if (!quiet) addMsg(`画面キャプチャに失敗しました: ${err.message}`, 'sys');
  } finally {
    captureInFlight = false;
    $('captureDesktop').disabled = false;
  }
}

$('captureDesktop').onclick = () => captureNow();
$('refreshScreenshots').onclick = async () => {
  try {
    await saveConfigFromForm(false);
    await refreshScreenshots();
  } catch (err) {
    addMsg(`スクリーンショット一覧の取得に失敗しました: ${err.message}`, 'sys');
  }
};
$('screenshotList').onchange = async (event) => {
  if (!event.target.value) return;
  try {
    await saveConfigFromForm(false);
    showCapture(await window.kinomi.readScreenshot(event.target.value, taskFolder));
  } catch (err) {
    addMsg(`スクリーンショットの表示に失敗しました: ${err.message}`, 'sys');
  }
};
setInterval(() => {
  if (running && $('captureAuto').checked) captureNow({ quiet: true });
}, 5000);

async function refreshContextUsage() {
  const usage = await window.kinomi.contextUsage(chatHistory);
  $('contextUsage').textContent = `コンテキスト: 推定 ${usage.usedTokens} / ${usage.limitTokens} トークン（${usage.percent}%、履歴${usage.messageCount}件）`;
  return usage;
}

$('compactContext').onclick = async () => {
  if (compacting) return;
  compacting = true;
  $('compactContext').disabled = true;
  try {
    await saveConfigFromForm(false);
    const result = await window.kinomi.compactContext(chatHistory);
    chatHistory = Array.isArray(result.history) ? result.history : chatHistory;
    addMsg(result.text, 'sys');
    await refreshContextUsage();
  } catch (err) {
    addMsg(`コンテキスト圧縮に失敗しました: ${err.message}`, 'sys');
  } finally {
    compacting = false;
    $('compactContext').disabled = false;
  }
};

$('send').onclick = async () => {
  const instruction = $('instruction').value.trim();
  if ((!instruction && attachments.length === 0) || running) return;
  if (!taskFolder) {
    addMsg('ワークフォルダが未設定です。入力欄上の📁「変更」から選んでください。', 'sys');
    return;
  }
  await saveConfigFromForm(false);
  const sendingAttachments = attachments;
  running = true;
  $('send').disabled = true;
  $('instruction').value = '';
  attachments = [];
  renderAttachments();
  addMsg(
    [instruction || '添付ファイルを確認してください',
      `［ワークフォルダ: ${taskFolder}］`,
      ...sendingAttachments.map((a) => `［${KIND_LABEL[a.kind] || '添付'}: ${a.name}］`
        + (a.kind === 'audio' ? `\n※${AUDIO_NOTE}` : ''))].join('\n'),
    'me',
  );
  try {
    const state = await window.kinomi.startTask({
      instruction,
      history: chatHistory,
      workspace: taskFolder,
      attachments: sendingAttachments.map((a) => ({
        name: a.name,
        mime: a.mime,
        dataBase64: a.dataUrl.slice(a.dataUrl.indexOf(',') + 1),
      })),
    });
    const lines = [`状態: ${state.status}`, state.result?.summary || ''];
    if (state.changedFiles.length) lines.push(`変更ファイル: ${state.changedFiles.join(', ')}`);
    for (const e of state.evidence) lines.push(`検証: ${e.command} → exit ${e.exitCode}`);
    for (const u of state.result?.unverified || []) lines.push(`未確認: ${u}`);
    addMsg(lines.filter(Boolean).join('\n'), 'ki');
    if (instruction) chatHistory.push({ role: 'user', content: instruction });
    if (state.result?.summary) chatHistory.push({ role: 'assistant', content: state.result.summary });
    refreshContextUsage().catch(() => {});
  } catch (err) {
    if (attachments.length === 0) {
      attachments = sendingAttachments;
      renderAttachments();
    }
    addMsg(`エラー: ${err.message}`, 'ki');
  } finally {
    running = false;
    $('send').disabled = false;
    window.kinomi.getConfig()
      .then((c) => renderKeepAwakeStatus(c.keepAwakeStatus))
      .catch(() => {});
    renderHistory();
    refreshFolderInfo().catch(() => {});
    refreshWorkfolders().catch(() => {});
  }
};

window.kinomi.onTaskEvent((event) => {
  renderCurrent(event.state);
  if (event.keepAwakeStatus) renderKeepAwakeStatus(event.keepAwakeStatus);
  if (event.type === 'phase') addMsg(`フェーズ: ${PHASE_LABEL[event.phase]} ${event.summary || ''}`, 'sys');
  if (event.type === 'tool') {
    addMsg(`${event.ok ? '✓' : '✗'} ${event.name}${event.description ? `: ${event.description}` : ''}`, 'sys');
    if (event.ok && event.name === 'gui_screenshot') {
      refreshScreenshots()
        .then(async (items) => {
          if (items[0]) {
            $('screenshotList').value = items[0].name;
            showCapture(await window.kinomi.readScreenshot(items[0].name, taskFolder));
          }
        })
        .catch(() => {});
    }
  }
  if (event.type === 'stagnation') addMsg('停滞を検出。やり方の変更を促しました', 'sys');
  if (event.type === 'context-compacted') addMsg(event.text || 'コンテキストを圧縮しました', 'sys');
});

window.kinomi.onApprovalRequest((req) => {
  const div = document.createElement('div');
  div.className = 'task approve';
  const deadline = Date.now() + req.timeoutMs;
  div.innerHTML = `<div class="t">承認リクエスト</div>
    ${req.description ? `<div class="desc">意図: ${escapeHtml(req.description)}</div>` : ''}
    <div class="cmd">${escapeHtml(req.command)}</div>
    <div class="m">理由: ${escapeHtml(req.reasons.join(' / '))}<br>
    作業フォルダ: ${escapeHtml(req.cwd)}<br>
    <span class="count"></span> で自動拒否</div>
    <div class="btns"><button class="yes">許可</button><button class="no">拒否</button></div>`;
  $('approvals').appendChild(div);
  const countEl = div.querySelector('.count');
  const timer = setInterval(() => {
    const remain = Math.max(0, deadline - Date.now());
    countEl.textContent = `残り ${Math.floor(remain / 60000)}:${String(Math.floor(remain / 1000) % 60).padStart(2, '0')}`;
    if (remain === 0) { clearInterval(timer); div.remove(); }
  }, 500);
  const answer = (approved) => {
    clearInterval(timer);
    div.remove();
    window.kinomi.answerApproval(req.id, approved);
  };
  div.querySelector('.yes').onclick = () => answer(true);
  div.querySelector('.no').onclick = () => answer(false);
});

async function renderReminders() {
  const items = await window.kinomi.listReminders();
  $('reminders').innerHTML = items.filter((r) => !r.done).slice(0, 10).map((r) => `<div class="task">
    <div class="t">${escapeHtml(r.title)}</div>
    <div class="m">${new Date(r.dueAt).toLocaleString('ja-JP')}${r.repeat && r.repeat !== 'none' ? ' / 繰り返し' : ''}</div>
    <button class="ghost" data-complete="${r.id}" style="margin-top:6px;padding:4px 14px">完了</button>
  </div>`).join('') || '<div class="task"><div class="m">リマインドはありません</div></div>';
  document.querySelectorAll('[data-complete]').forEach((b) => {
    b.onclick = async () => { await window.kinomi.completeReminder(b.dataset.complete); renderReminders(); };
  });
}
$('reminderAdd').onclick = async () => {
  const text = $('reminderText').value.trim();
  if (!text) return;
  await window.kinomi.addReminder(text);
  $('reminderText').value = '';
  renderReminders();
};

init();
