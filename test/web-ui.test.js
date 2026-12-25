import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'web/app.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

test('未ログイン入口: ロゴ・キャッチフレーズ・ログイン/アカウント作成ボタン', () => {
  assert.match(html, /id="authView"/);
  assert.match(html, /自宅で動くAIエージェント/);
  assert.match(html, /id="showLoginBtn"[^>]*>ログイン</);
  assert.match(html, /id="showSignupBtn"[^>]*>アカウントを作成</);
});

test('アカウント作成導線: 確認入力・管理者注記・自動ログイン', () => {
  for (const id of ['signupForm', 'signupUsername', 'signupPassword',
    'signupPasswordConfirm', 'signupBtn', 'signupStatus']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} がある`);
  }
  assert.match(html, /最初のアカウントを作成すると、そのアカウントが管理者になります/);
  assert.match(js, /api\('POST', '\/api\/signup'/);
  assert.match(js, /確認用パスワードが一致しません/);
  assert.match(js, /renderSignupAvailability/);
});

test('ログイン後レイアウト: サイドバー・履歴・新規チャット・下部アカウント', () => {
  for (const id of ['sidebar', 'newChatBtn', 'historyList', 'accountName',
    'logoutBtn', 'settingsOpenBtn', 'modelSelect', 'chatMessages',
    'instruction', 'sendTaskBtn', 'attachBtn', 'targetDevice']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} がある`);
  }
  assert.match(html, /data-nav="chat"/);
  assert.match(js, /function renderChat\(\)/);
  assert.match(js, /function newChat\(\)/);
});

test('設定・admin・ライブラリ等はモーダルダイアログ', () => {
  for (const name of ['screenshot', 'knowhow', 'library', 'schedule', 'log']) {
    assert.match(html, new RegExp(`<dialog class="app-dialog" data-dialog="${name}"`));
  }
  assert.match(html, /id="settingsDialog"/);
  assert.match(html, /data-settings-tab="admin"/);
  assert.match(js, /showModal/);
  // 背景クリックで閉じる
  assert.match(js, /e\.target === dlg/);
});

test('設定ダイアログ: タブ内に設定項目を直接表示し二重ダイアログにしない', () => {
  // 「開く」ボタンで別ダイアログを開く二段構えは無い
  assert.doesNotMatch(html, /settingsTabOpenBtn/);
  assert.doesNotMatch(html, /settingsTabNote/);
  assert.doesNotMatch(js, /settingsTabOpenBtn/);
  // 設定系の個別ダイアログは存在しない
  for (const name of ['devices', 'notify', 'token', 'alarm', 'admin']) {
    assert.doesNotMatch(html, new RegExp(`data-dialog="${name}"`), `${name} の個別ダイアログなし`);
  }
  // 各タブパネルが設定ダイアログ内にあり、対応する設定項目を含む
  const dialogStart = html.indexOf('id="settingsDialog"');
  const dialogEnd = html.indexOf('</dialog>', dialogStart);
  assert.ok(dialogStart >= 0 && dialogEnd > dialogStart);
  const dialog = html.slice(dialogStart, dialogEnd);
  const expected = {
    notify: ['notifySection', 'answerLanguage', 'japaneseTone', 'notifySaveBtn'],
    token: ['tokenSection', 'tokenUsageReloadBtn'],
    devices: ['registerBtn', 'deviceList'],
    alarm: ['alarmAuto', 'alarmTestBtn'],
    admin: ['adminSection', 'adminSaveBtn', 'adminUserList'],
  };
  for (const [tab, ids] of Object.entries(expected)) {
    const panelStart = dialog.indexOf(`data-settings-panel="${tab}"`);
    assert.ok(panelStart >= 0, `${tab} タブパネルが設定ダイアログ内にある`);
    for (const id of ids) {
      assert.ok(dialog.includes(`id="${id}"`), `#${id} が設定ダイアログ内にある`);
    }
  }
  // 初期表示は通知タブのみ、他タブはhidden
  assert.match(dialog, /data-settings-panel="notify" role="tabpanel">/);
  for (const tab of ['token', 'devices', 'alarm', 'admin']) {
    assert.match(dialog, new RegExp(`data-settings-panel="${tab}" role="tabpanel" hidden`));
  }
  // タブ切替でパネル表示が切り替わる配線
  assert.match(js, /function selectSettingsTab\(name\)/);
  assert.match(js, /panel\.hidden = panel\.dataset\.settingsPanel !== name/);
  assert.match(js, /btn\.onclick = \(\) => selectSettingsTab\(btn\.dataset\.settingsTab\)/);
  // サイドバーメニュー等の既存導線は設定ダイアログの該当タブを開く
  assert.match(js, /if \(SETTINGS_TABS\.includes\(name\)\) \{ openSettings\(name\); return; \}/);
  assert.match(js, /\$\('settingsOpenBtn'\)\.onclick = \(\) => openSettings\(\);/);
});

test('管理者タブはadmin以外では非表示', () => {
  assert.match(html, /data-settings-tab="admin"[^>]*hidden/);
  assert.match(js, /function renderAdminTabVisibility\(show\)/);
  assert.match(js, /renderAdminTabVisibility\(show\)/);
  assert.match(js, /renderAdminTabVisibility\(false\)/);
  // 非表示の管理者タブは選択できない（通知タブへ倒す）
  assert.match(js, /name === 'admin' && adminTab\?\.hidden/);
});

test('app.jsの参照IDがapp.htmlに全て存在し、ID重複がない', () => {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ID重複なし');
  const refs = new Set([...js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
  // 生成中吹き出し等の動的生成要素は、app.js内のテンプレートにid定義があればよい
  const dynamicIds = new Set([...js.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]));
  for (const id of refs) {
    assert.ok(ids.includes(id) || dynamicIds.has(id), `#${id} が存在する`);
  }
});

test('サイドバー下部: 未ログイン時はログイン/作成、ログイン時のみログアウト', () => {
  assert.match(html, /id="sideGuest"/);
  assert.match(html, /id="sideLoginBtn"[^>]*>ログイン</);
  assert.match(html, /id="sideSignupBtn"[^>]*>アカウントを作成</);
  assert.match(html, /id="sideAccount" hidden/);
  assert.doesNotMatch(html, /id="accountName">未ログイン</);
  assert.doesNotMatch(html, /id="connStatus"[^>]*>未ログイン</);
  assert.match(js, /guest\.hidden = loggedIn/);
  assert.match(js, /accountBox\.hidden = !loggedIn/);
});

test('紹介ページ背景は無彩色グレー', () => {
  const landing = fs.readFileSync(path.join(root, 'web/landing.css'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  assert.match(landing, /--bg:#f7f7f8/);
  assert.match(landing, /--bg:#121214/);
  assert.doesNotMatch(landing, /--accent-soft:#fde7f3|--accent-soft:#3d1d38/);
  assert.match(index, /theme-color" media="\(prefers-color-scheme: light\)" content="#f7f7f8"/);
  assert.match(index, /theme-color" media="\(prefers-color-scheme: dark\)" content="#121214"/);
});

test('未ログイン時は使えない操作がグレーアウト対象として明示される', () => {
  for (const id of ['modelSelect', 'newChatBtn',
    'pollBtn', 'instruction', 'attachBtn', 'targetDevice', 'compactContextBtn',
    'sendTaskBtn', 'imageInput', 'imageDropzone', 'contextEnabled',
    'contextLimit', 'contextThreshold']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*data-auth-required`), `#${id} はログイン必須`);
  }
  const navButtons = [...html.matchAll(/<button type="button" data-nav="[^"]+"[^>]*>/g)];
  assert.equal(navButtons.length, 11);
  for (const [tag] of navButtons) assert.match(tag, /data-auth-required/, tag);
  // グレーアウトが見て分かる表示
  assert.match(html, /button:disabled[^{]*\{[^}]*grayscale/);
  assert.match(html, /cursor:not-allowed/);
  assert.match(html, /\[aria-disabled="true"\]/);
});

test('未ログインでも使える入口は無効化対象に含まれない', () => {
  for (const id of ['showLoginBtn', 'showSignupBtn', 'sideLoginBtn',
    'sideSignupBtn', 'serverOpenBtn', 'sidebarToggle', 'loginBtn', 'signupBtn',
    'serverSelect', 'serverAddBtn', 'serverTestBtn']) {
    const tag = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] || '';
    assert.ok(tag, `#${id} がある`);
    assert.doesNotMatch(tag, /data-auth-required/, `#${id} は未ログインでも使える`);
  }
  assert.doesNotMatch(html, /class="theme-toggle"[^>]*data-auth-required/);
  // 反応する配線がある
  assert.match(js, /\$\('sideLoginBtn'\)\.onclick/);
  assert.match(js, /\$\('serverOpenBtn'\)\.onclick/);
  assert.match(js, /\$\('sidebarToggle'\)\.onclick/);
});

test('renderAuthControls: 未ログインで無効化し理由表示、ログインで戻す', () => {
  const start = js.indexOf('const AUTH_REQUIRED_REASON');
  const end = js.indexOf('function renderAuthView()');
  assert.ok(start >= 0 && end > start);
  const code = js.slice(start, end);
  assert.match(code, /ログインすると使えます/);
  assert.match(code, /aria-disabled/);
  assert.match(js, /function renderAuthView\(\) \{\n  const loggedIn = Boolean\(store\.token\);\n  renderAuthControls\(\);/);

  const makeEl = (props = {}) => ({
    id: '', title: '', disabled: false, textContent: '', placeholder: '',
    dataset: {}, attrs: {}, tabIndex: 0, ...props,
    getAttribute(name) { return this.attrs[name] ?? null; },
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; if (name === 'title') this.title = ''; },
  });
  const send = makeEl({ id: 'sendTaskBtn', title: '送信', attrs: { 'aria-label': '送信' } });
  const preDisabled = makeEl({ id: 'modelSelect', disabled: true, textContent: 'モデル' });
  const tone = makeEl({ id: 'japaneseTone', textContent: '口調' });
  const dropzone = makeEl({ id: 'imageDropzone', textContent: '画像をドロップ' });
  const els = [send, preDisabled, tone, dropzone];
  const classes = new Set();
  const fakeDocument = {
    body: { classList: { toggle: (cls, on) => (on ? classes.add(cls) : classes.delete(cls)) } },
    querySelectorAll: () => els,
  };
  const store = { token: '' };
  const render = new Function('document', 'store', 'forcedLlmLocked', 'contextCompacting', '$',
    `${code}; return renderAuthControls;`)(
    fakeDocument, store, false, false, () => ({ value: 'en' }));

  render(); // 未ログイン
  assert.equal(send.disabled, true);
  assert.equal(send.title, 'ログインすると使えます');
  assert.match(send.attrs['aria-label'], /ログインすると使えます/);
  assert.equal(send.attrs['aria-disabled'], 'true');
  assert.equal(dropzone.tabIndex, -1);
  assert.ok(classes.has('logged-out'));

  store.token = 'token';
  render(); // ログイン後: ここで無効化した分だけ戻る
  assert.equal(send.disabled, false);
  assert.equal(send.title, '送信');
  assert.equal(send.attrs['aria-label'], '送信');
  assert.equal(dropzone.disabled, false);
  assert.equal(dropzone.tabIndex, 0);
  assert.equal(preDisabled.disabled, true, '他の理由で無効だったものは有効化しない');
  assert.equal(tone.disabled, true, '回答言語が日本語以外なら口調は無効のまま');
  assert.ok(!classes.has('logged-out'));

  store.token = '';
  render(); // ログアウトで再び無効化
  assert.equal(send.disabled, true);
  assert.equal(send.title, 'ログインすると使えます');
});

test('履歴ボタンはログイン後に反応する配線がある', () => {
  assert.match(js, /\$\('historyList'\)\.addEventListener\('click'/);
  assert.match(js, /item\.disabled \|\| !store\.token/);
});

test('保存済みトークンは起動時に検証され、無効なら明示して未ログインへ戻る', () => {
  assert.match(js, /async function verifySession\(\)/);
  assert.match(js, /api\('GET', '\/api\/me'\)/);
  assert.match(js, /保存されていたログインが無効でした/);
  assert.match(js, /ログイン確認中…/);
  // app.js読込前の初期表示でもトークン保持者はログイン表示
  assert.match(html, /保存済みトークンがある場合は、app\.js読込前からログイン表示/);
});

test('設定ボタンは未ログイン無効化の対象外で、ダイアログ内セクションを表示する', () => {
  assert.doesNotMatch(html, /id="settingsOpenBtn"[^>]*data-auth-required/);
  assert.match(js, /for \(const id of \['notifySection', 'tokenSection'\]\)/);
});

test('LLM未設定バナー: 要素・案内文・管理者ボタン配線', () => {
  for (const id of ['llmSetupBanner', 'llmSetupBannerText', 'llmSetupOpenAdminBtn']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} がある`);
  }
  assert.match(html, /id="llmSetupBanner"[^>]*hidden/);
  assert.match(html, /id="llmSetupOpenAdminBtn"[^>]*hidden[^>]*>管理者設定を開く</);
  // チャット上部（chatScrollの前）に置く
  assert.ok(html.indexOf('id="llmSetupBanner"') < html.indexOf('id="chatScroll"'));
  assert.match(js, /LLMがまだ設定されていません。管理者は 設定→管理者タブ で/);
  assert.match(js, /OpenAI互換APIのエンドポイントとモデルを設定してください/);
  assert.match(js, /実行デバイス側で設定する場合はElectron版Kinomiの設定画面から/);
  // 通常ユーザーには管理者への依頼文
  assert.match(js, /管理者に、設定→管理者タブで/);
  assert.match(js, /設定するよう依頼してください/);
  // 管理者ボタンは設定ダイアログの管理者タブを直接開く
  assert.match(js, /\$\('llmSetupOpenAdminBtn'\)\.onclick = \(\) => openSettings\('admin'\);/);
  // 状態変化への追随: 強制LLM取得・デバイス一覧・認証表示・admin判定
  assert.match(js, /forcedLlmConfigured = true;/);
  assert.match(js, /forcedLlmConfigured = false;/);
  assert.match(js, /lastDevices = list;\n  renderLlmSetupBanner\(\);/);
  assert.match(js, /renderAuthControls\(\);\n  renderLlmSetupBanner\(\);/);
  // 送信前ガード
  assert.match(js, /await ensureLlmReadyForSend\(\);/);
});

test('LLM未設定バナー判定: 未設定かつ実行デバイス不在のときだけ表示', async () => {
  const start = js.indexOf('const LLM_SETUP_GUIDE_ADMIN');
  const end = js.indexOf('// 公開設定と強制LLM状態を取り直す');
  assert.ok(start >= 0 && end > start);
  const code = js.slice(start, end);
  const els = {
    llmSetupBanner: { hidden: true },
    llmSetupBannerText: { textContent: '' },
    llmSetupOpenAdminBtn: { hidden: true },
  };
  const state = { token: 't', forced: false, devices: [], user: { role: 'admin' } };
  const factory = new Function('store', 'getForced', 'getDevices', 'getUser', '$',
    `let forcedLlmConfigured = getForced(); let lastDevices = getDevices();`
    + `let currentUser = getUser();`
    + `const refreshServerPublicState = async () => {};`
    + `const refreshDevices = async () => {};`
    + `${code}; return { renderLlmSetupBanner, llmSetupMissing, ensureLlmReadyForSend,`
    + ` set: (f, d, u) => { forcedLlmConfigured = f; lastDevices = d; currentUser = u; } };`);
  const api2 = factory({ get token() { return state.token; } },
    () => state.forced, () => state.devices, () => state.user, (id) => els[id]);

  // 未設定＋デバイスなし＋admin → 表示＋ボタンあり
  api2.renderLlmSetupBanner();
  assert.equal(els.llmSetupBanner.hidden, false);
  assert.match(els.llmSetupBannerText.textContent, /管理者は 設定→管理者タブ で/);
  assert.equal(els.llmSetupOpenAdminBtn.hidden, false);
  // 送信は止めて案内する
  await assert.rejects(api2.ensureLlmReadyForSend(), /LLMがまだ設定されていません/);

  // 通常ユーザー → 依頼文のみ、ボタンなし
  api2.set(false, [], { role: 'normal' });
  api2.renderLlmSetupBanner();
  assert.equal(els.llmSetupBanner.hidden, false);
  assert.match(els.llmSetupBannerText.textContent, /依頼してください/);
  assert.equal(els.llmSetupOpenAdminBtn.hidden, true);

  // オンライン実行デバイスあり → 出さない
  api2.set(false, [{ role: 'execution', online: true }], { role: 'admin' });
  api2.renderLlmSetupBanner();
  assert.equal(els.llmSetupBanner.hidden, true);
  await api2.ensureLlmReadyForSend();

  // オフライン実行デバイスのみ → 出す
  api2.set(false, [{ role: 'execution', online: false }], { role: 'admin' });
  assert.equal(api2.llmSetupMissing(), true);

  // 強制LLM設定済み → 出さない
  api2.set(true, [], { role: 'admin' });
  api2.renderLlmSetupBanner();
  assert.equal(els.llmSetupBanner.hidden, true);
  await api2.ensureLlmReadyForSend();

  // 未確認（null）では誤表示しない
  api2.set(null, null, { role: 'admin' });
  api2.renderLlmSetupBanner();
  assert.equal(els.llmSetupBanner.hidden, true);
});

test('モバイルサイドバー: スワイプ判定（閾値・速度・縦スクロール優先）', () => {
  const start = js.indexOf('const SIDEBAR_SWIPE_EDGE_PX');
  const end = js.indexOf('function setSidebarOpen');
  assert.ok(start >= 0 && end > start);
  const api = new Function(`${js.slice(start, end)};
    return { isHorizontalSwipe, sidebarSwipeOffset, sidebarSwipeDecision };`)();
  const W = 264;
  // 開いている状態: 幅の1/3以上の左スワイプで閉じる、未満は戻る
  assert.equal(api.sidebarSwipeDecision({ open: true, dx: -100, dy: 5, velocityX: -0.2, width: W }), 'close');
  assert.equal(api.sidebarSwipeDecision({ open: true, dx: -50, dy: 5, velocityX: -0.2, width: W }), 'return');
  // 速いフリックは距離が短くても閉じる
  assert.equal(api.sidebarSwipeDecision({ open: true, dx: -40, dy: 2, velocityX: -0.8, width: W }), 'close');
  // 閉じている状態: 右スワイプで開く
  assert.equal(api.sidebarSwipeDecision({ open: false, dx: 100, dy: 5, velocityX: 0.2, width: W }), 'open');
  assert.equal(api.sidebarSwipeDecision({ open: false, dx: 40, dy: 2, velocityX: 0.9, width: W }), 'open');
  assert.equal(api.sidebarSwipeDecision({ open: false, dx: 50, dy: 5, velocityX: 0.2, width: W }), 'return');
  // 縦方向が優勢ならスワイプ判定しない（スクロール優先）
  assert.equal(api.sidebarSwipeDecision({ open: true, dx: -100, dy: -120, velocityX: -1, width: W }), 'ignore');
  assert.equal(api.isHorizontalSwipe(30, 10), true);
  assert.equal(api.isHorizontalSwipe(10, 30), false);
  // 追従オフセットは範囲内に収まる
  assert.equal(api.sidebarSwipeOffset(true, -100, W), -100);
  assert.equal(api.sidebarSwipeOffset(true, 50, W), 0);
  assert.equal(api.sidebarSwipeOffset(true, -999, W), -W);
  assert.equal(api.sidebarSwipeOffset(false, 100, W), 100 - W);
  assert.equal(api.sidebarSwipeOffset(false, 999, W), 0);
  // 配線: 背景タップで閉じる・左端スワイプ・モバイル幅のみ
  assert.match(html, /id="sidebarBackdrop"/);
  assert.match(js, /backdrop\.addEventListener\('click', \(\) => setSidebarOpen\(false\)\)/);
  assert.match(js, /t\.clientX > SIDEBAR_SWIPE_EDGE_PX/);
  assert.match(js, /matchMedia\('\(max-width:820px\)'\)/);
  assert.match(html, /body\.sidebar-dragging \.sidebar\{transition:none\}/);
});
