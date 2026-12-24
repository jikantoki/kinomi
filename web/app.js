// Kinomi Remote: ブラウザ/Android(Capacitor)共通の操作クライアント。
// 外部依存なし。サーバーAPIの契約は src/remote.js と同じ。
'use strict';

const $ = (id) => document.getElementById(id);
const store = {
  get serverUrl() { return localStorage.getItem('kinomi.serverUrl') || ''; },
  set serverUrl(v) { localStorage.setItem('kinomi.serverUrl', v); },
  get token() { return localStorage.getItem('kinomi.token') || ''; },
  set token(v) { v ? localStorage.setItem('kinomi.token', v) : localStorage.removeItem('kinomi.token'); },
  get deviceId() { return localStorage.getItem('kinomi.deviceId') || ''; },
  set deviceId(v) { v ? localStorage.setItem('kinomi.deviceId', v) : localStorage.removeItem('kinomi.deviceId'); },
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

function baseUrl() {
  return $('serverUrl').value.trim().replace(/\/+$/, '');
}

async function api(method, path, body) {
  const root = baseUrl();
  if (!root) throw new Error('サーバーURLを入力してください');
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (store.token) headers.Authorization = `Bearer ${store.token}`;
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
    throw new Error(`${response.status}: ${detail}`);
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && 'data' in payload && Object.keys(payload).length <= 3) return payload.data;
  return payload;
}

function refreshConnStatus() {
  setStatus('connStatus', store.token ? 'ログイン中' : '未ログイン', store.token ? 'ok' : '');
}

async function login() {
  store.serverUrl = baseUrl();
  const result = await api('POST', '/api/login', {
    username: $('username').value.trim(),
    password: $('password').value,
  });
  const token = result?.token || result?.accessToken;
  if (!token) throw new Error('サーバーからトークンが返りませんでした');
  store.token = token;
  currentUser = result?.user || null;
  $('password').value = '';
  refreshConnStatus();
  await refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  setStatus('loginStatus', 'ログインしました', 'ok');
  log('ログイン成功');
  startPolling();
  await refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  await refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  await refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
}

function logout() {
  store.token = '';
  currentUser = null;
  $('adminSection').hidden = true;
  $('librarySection').hidden = true;
  libItems = [];
  resetLibraryForm();
  attachedImages = [];
  renderImageThumbs();
  stopScreenshotAuto();
  if (screenshotTracker) screenshotTracker.clear();
  stopPolling();
  refreshConnStatus();
  setStatus('loginStatus', 'ログアウトしました');
  log('ログアウト');
}

async function registerThisDevice() {
  const platform = /Android/i.test(navigator.userAgent) ? 'android' : 'browser';
  const result = await api('POST', '/api/devices', {
    name: platform === 'android' ? 'Android (Kinomi Remote)' : 'Browser (Kinomi Remote)',
    platform,
    role: 'operator',
  });
  const id = result?.device?.id || result?.id || result?.deviceId;
  if (id) store.deviceId = String(id);
  setStatus('deviceStatus', `登録しました${id ? ` (id: ${id})` : ''}`, 'ok');
  log(`端末登録: ${id || '(idなし)'}`);
  await refreshDevices();
}

async function refreshDevices() {
  const devices = await api('GET', '/api/devices');
  const list = Array.isArray(devices) ? devices : (devices?.devices || []);
  $('deviceList').innerHTML = list.length
    ? list.map((d) => `<li class="card">
        <div class="title">${escapeHtml(d.name || d.id)}</div>
        <div class="meta">${escapeHtml([d.platform, d.role, d.online ? 'オンライン' : 'オフライン'].filter(Boolean).join(' / '))}</div>
        <div class="meta">id: ${escapeHtml(d.id)}</div>
      </li>`).join('')
    : '<li class="empty">デバイスがありません</li>';
  const executors = list.filter((d) => d.role === 'execution');
  const options = (executors.length ? executors : list);
  $('targetDevice').innerHTML = options.length
    ? options.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name || d.id)}${d.online ? '' : '（オフライン）'}</option>`).join('')
    : '<option value="">（デバイスなし）</option>';
}

async function sendTask() {
  const instruction = $('instruction').value.trim();
  if (!instruction) throw new Error('指示を入力してください');
  const targetDeviceId = $('targetDevice').value || undefined;
  if (!targetDeviceId) throw new Error('宛先デバイスがありません。実行デバイスを登録してください');
  const lib = await loadMediaLib();
  const payload = lib.buildTaskPayload(instruction, attachedImages);
  // サーバーの中継ペイロード上限（既定64KB）に当たる場合は送信前に明示する
  const check = lib.checkRelayPayload(payload);
  if (!check.ok) throw new Error(check.message);
  const result = await api('POST', '/api/relay', {
    toDeviceId: targetDeviceId,
    type: 'task',
    fromDeviceId: store.deviceId || undefined,
    payload,
  });
  setStatus('taskStatus', `送信しました${result?.message?.id ? ` (id: ${result.message.id})` : ''}`, 'ok');
  log(`タスク送信: ${instruction.slice(0, 60)}${attachedImages.length ? `（画像${attachedImages.length}枚添付）` : ''}`);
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
    } else {
      log(`通知: ${message.title || type || JSON.stringify(message).slice(0, 80)}`);
      if (/task\.(completed|failed)|queue\.completed/.test(type)) {
        maybeRingAlarm(`タスク通知（${type}）`);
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
  if (!show) return;
  renderWizard();
  await loadAdminSettings();
  await loadAdminUsers().catch((e) => setStatus('adminUsersStatus', e.message, 'err'));
}

async function loadAdminSettings() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/admin/settings');
  const form = lib.settingsToForm(result?.settings || result || {});
  $('adminAllowSignup').checked = form.allowSignup;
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
}

function readAdminForm() {
  return {
    allowSignup: $('adminAllowSignup').checked,
    knowhowMaxItemBytes: $('adminKnowhowMaxItem').value,
    knowhowMaxTotalBytes: $('adminKnowhowMaxTotal').value,
    relayRetentionDays: $('adminRelayRetention').value,
    relayMaxPerAccount: $('adminRelayMax').value,
    googleClientId: $('adminGoogleClientId').value,
    googleClientSecret: $('adminGoogleClientSecret').value,
  };
}

async function saveAdminSettings() {
  const lib = await loadAdminLib();
  const payload = lib.formToSettingsPayload(readAdminForm());
  await api('PUT', '/api/admin/settings', payload);
  setStatus('adminSettingsStatus', '保存しました', 'ok');
  log('サーバー設定を保存');
  await loadAdminSettings();
}

async function saveGoogleSettings() {
  const lib = await loadAdminLib();
  const form = readAdminForm();
  if (!form.googleClientId.trim()) throw new Error('クライアントIDを入力してください');
  const payload = lib.formToSettingsPayload(form);
  await api('PUT', '/api/admin/settings', payload);
  $('adminGoogleClientSecret').value = '';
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

async function loadAdminUsers() {
  const lib = await loadAdminLib();
  const result = await api('GET', '/api/admin/users');
  const users = lib.sortUsers(result?.users || []);
  $('adminUserList').innerHTML = users.length
    ? users.map((u) => `<li class="card">
        <div class="title">${escapeHtml(u.username)}</div>
        <div class="meta">${escapeHtml(lib.roleLabel(u.role))}${u.createdAt ? ` / 作成: ${escapeHtml(new Date(u.createdAt).toLocaleString('ja-JP'))}` : ''}</div>
        <div class="row">
          <select data-role-for="${escapeHtml(u.id)}" style="width:auto">
            <option value="normal" ${u.role === 'normal' ? 'selected' : ''}>通常 (normal)</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理者 (admin)</option>
          </select>
          <button data-role-apply="${escapeHtml(u.id)}">ロールを変更</button>
        </div>
      </li>`).join('')
    : '<li class="empty">ユーザーがいません</li>';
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
  if (!targetDeviceId) throw new Error('宛先デバイスがありません。実行デバイスを登録してください');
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
  if (!targetDeviceId) throw new Error('宛先デバイスがありません。実行デバイスを登録してください');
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
    throw err;
  }
  log(`スクリーンショット要求: ${targetDeviceId} (${requestId})`);
  // 応答は既存の5秒ポーリング（pollRelay）で受ける。30秒でタイムアウト。
  clearTimeout(screenshotTimeoutTimer);
  screenshotTimeoutTimer = setTimeout(() => {
    const expired = screenshotTracker.expire();
    if (expired.length) {
      $('screenshotBtn').disabled = false;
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

// ---- 配線 ----

function guard(statusId, fn) {
  return async (...args) => {
    try { await fn(...args); } catch (err) {
      setStatus(statusId, err.message, 'err');
      log(`エラー: ${err.message}`);
    }
  };
}

$('serverUrl').value = store.serverUrl;
$('serverUrl').addEventListener('change', () => { store.serverUrl = baseUrl(); });
$('loginBtn').onclick = guard('loginStatus', login);
$('logoutBtn').onclick = logout;
$('registerBtn').onclick = guard('deviceStatus', registerThisDevice);
$('devicesBtn').onclick = guard('deviceStatus', refreshDevices);
$('sendTaskBtn').onclick = guard('taskStatus', sendTask);
$('imageDropzone').onclick = () => $('imageInput').click();
$('imageDropzone').addEventListener('keydown', (e) => {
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
$('adminReloadBtn').onclick = guard('adminSettingsStatus', loadAdminSettings);
$('adminGoogleSaveBtn').onclick = guard('adminGoogleStatus', saveGoogleSettings);
$('adminUsersBtn').onclick = guard('adminUsersStatus', loadAdminUsers);

refreshConnStatus();
renderApprovals();
if (store.token) {
  startPolling();
  refreshAdminSection().catch((e) => log(`管理画面の確認失敗: ${e.message}`));
  refreshDevices().catch((e) => log(`デバイス取得失敗: ${e.message}`));
  refreshKnowhow().catch((e) => log(`ノウハウ取得失敗: ${e.message}`));
  refreshLibrarySection().catch((e) => log(`ライブラリ取得失敗: ${e.message}`));
}
