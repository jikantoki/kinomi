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
    <div class="m">${t.status} / ${new Date(t.updatedAt).toLocaleString('ja-JP')}</div>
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
  renderHistory();
  renderReminders();
  addMsg('Kinomi v0.10。右の設定でLLM API・モデル・ワークスペースを入れて、指示を送ってください。', 'sys');
}

$('pick').onclick = async () => {
  const dir = await window.kinomi.pickWorkspace();
  if (dir) $('workspace').value = dir;
};

$('save').onclick = async () => {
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
  addMsg('設定を保存しました', 'sys');
};

$('send').onclick = async () => {
  const instruction = $('instruction').value.trim();
  if (!instruction || running) return;
  await $('save').onclick();
  running = true;
  $('send').disabled = true;
  $('instruction').value = '';
  addMsg(instruction, 'me');
  try {
    const state = await window.kinomi.startTask(instruction);
    const lines = [`状態: ${state.status}`, state.result?.summary || ''];
    if (state.changedFiles.length) lines.push(`変更ファイル: ${state.changedFiles.join(', ')}`);
    for (const e of state.evidence) lines.push(`検証: ${e.command} → exit ${e.exitCode}`);
    for (const u of state.result?.unverified || []) lines.push(`未確認: ${u}`);
    addMsg(lines.filter(Boolean).join('\n'), 'ki');
  } catch (err) {
    addMsg(`エラー: ${err.message}`, 'ki');
  } finally {
    running = false;
    $('send').disabled = false;
    renderHistory();
  }
};

window.kinomi.onTaskEvent((event) => {
  renderCurrent(event.state);
  if (event.type === 'phase') addMsg(`フェーズ: ${PHASE_LABEL[event.phase]} ${event.summary || ''}`, 'sys');
  if (event.type === 'tool') addMsg(`${event.ok ? '✓' : '✗'} ${event.name}`, 'sys');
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
