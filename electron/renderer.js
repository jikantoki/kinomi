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
let running = false;
let attachments = [];
let captureInFlight = false;
// このタスク用のワークフォルダ。設定の既定（config.workspace）とは別に保持する。
let taskFolder = '';
let workfolders = { recent: [], favorites: [] };
let folderInfo = null;
let folderInfoSeq = 0;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;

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

function renderCurrent(state) {
  if (!state) return;
  const evidence = state.evidence.map((e) =>
    `<div class="m">検証: ${escapeHtml(e.command)} → exit ${e.exitCode}</div>`).join('');
  $('current').innerHTML = `<div class="task">
    <div class="t">${escapeHtml(state.instruction)}</div>
    ${phaseHtml(state.phase)}
    <div class="m">状態: ${state.status} / ステップ ${state.steps} / リトライ ${state.retries}</div>
    ${state.workspace ? `<div class="m">ワークフォルダ: ${escapeHtml(state.workspace)}</div>` : ''}
    <div class="m">変更: ${state.changedFiles.join(', ') || 'なし'}</div>
    ${evidence}
  </div>`;
}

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

async function init() {
  config = await window.kinomi.getConfig();
  $('baseUrl').value = config.llm.baseUrl;
  $('model').value = config.llm.model;
  $('apiKey').value = config.llm.apiKey;
  $('workspace').value = config.workspace;
  $('whitelist').value = config.permissions.whitelist.join(', ');
  $('blacklist').value = config.permissions.blacklist.join(', ');
  config.alarm = { enabled: true, seconds: 15, maxVolume: true, ...(config.alarm || {}) };
  $('alarmEnabled').checked = config.alarm.enabled;
  $('alarmMaxVolume').checked = config.alarm.maxVolume;
  $('alarmSeconds').value = config.alarm.seconds;
  renderPerms();
  taskFolder = config.workspace || '';
  if (taskFolder) await window.kinomi.rememberWorkfolder(taskFolder).catch(() => {});
  await refreshWorkfolders().catch(() => {});
  renderTaskFolder();
  refreshFolderInfo().catch(() => {});
  renderHistory();
  renderReminders();
  refreshScreenshots().catch(() => {});
  addMsg('Kinomi v0.12。右の設定でLLM API・モデル・ワークスペースを入れて、指示を送ってください。入力欄上の📁でタスクごとのワークフォルダも選べます。', 'sys');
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

async function saveConfigFromForm(showMessage = true) {
  config.llm = { baseUrl: $('baseUrl').value.trim(), model: $('model').value.trim(), apiKey: $('apiKey').value };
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
  await window.kinomi.saveConfig(config);
  if (!taskFolder && config.workspace) await setTaskFolder(config.workspace);
  else renderTaskFolder();
  if (showMessage) addMsg('設定を保存しました', 'sys');
}
$('save').onclick = () => saveConfigFromForm(true);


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
    const div = document.createElement('div');
    div.className = 'thumb';
    const img = document.createElement('img');
    img.src = item.dataUrl;
    img.alt = item.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '添付を削除';
    remove.onclick = () => {
      attachments = attachments.filter((a) => a.id !== item.id);
      renderAttachments();
    };
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name;
    name.title = item.name;
    div.append(img, remove, name);
    wrap.appendChild(div);
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('画像を読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(fileList) {
  const files = [...(fileList || [])];
  for (const file of files) {
    if (attachments.length >= MAX_ATTACHMENTS) {
      addMsg(`添付画像は${MAX_ATTACHMENTS}枚までです`, 'sys');
      break;
    }
    const looksImage = file.type?.startsWith('image/')
      || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name || '');
    if (!looksImage) {
      addMsg(`画像ではないため添付しませんでした: ${file.name || '(名前なし)'}`, 'sys');
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      addMsg(`10MBを超えるため添付しませんでした: ${file.name}`, 'sys');
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      attachments.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name || `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}.png`,
        mime: file.type || '',
        size: file.size,
        dataUrl,
      });
    } catch (err) {
      addMsg(`画像を読み込めませんでした: ${err.message}`, 'sys');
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
    [instruction || '添付画像を確認してください',
      `［ワークフォルダ: ${taskFolder}］`,
      ...sendingAttachments.map((a) => `［画像: ${a.name}］`)].join('\n'),
    'me',
  );
  try {
    const state = await window.kinomi.startTask({
      instruction,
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
  } catch (err) {
    if (attachments.length === 0) {
      attachments = sendingAttachments;
      renderAttachments();
    }
    addMsg(`エラー: ${err.message}`, 'ki');
  } finally {
    running = false;
    $('send').disabled = false;
    renderHistory();
    refreshFolderInfo().catch(() => {});
    refreshWorkfolders().catch(() => {});
  }
};

window.kinomi.onTaskEvent((event) => {
  renderCurrent(event.state);
  if (event.type === 'phase') addMsg(`フェーズ: ${PHASE_LABEL[event.phase]} ${event.summary || ''}`, 'sys');
  if (event.type === 'tool') {
    addMsg(`${event.ok ? '✓' : '✗'} ${event.name}`, 'sys');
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
});

window.kinomi.onApprovalRequest((req) => {
  const div = document.createElement('div');
  div.className = 'task approve';
  const deadline = Date.now() + req.timeoutMs;
  div.innerHTML = `<div class="t">承認リクエスト</div>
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
