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
  for (const name of ['devices', 'screenshot', 'knowhow', 'library', 'notify',
    'token', 'schedule', 'alarm', 'admin', 'log']) {
    assert.match(html, new RegExp(`<dialog class="app-dialog" data-dialog="${name}"`));
  }
  assert.match(html, /id="settingsDialog"/);
  assert.match(html, /data-settings-tab="admin"/);
  assert.match(js, /showModal/);
  // 背景クリックで閉じる
  assert.match(js, /e\.target === dlg/);
});

test('app.jsの参照IDがapp.htmlに全て存在し、ID重複がない', () => {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ID重複なし');
  const refs = new Set([...js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
  for (const id of refs) assert.ok(ids.includes(id), `#${id} が存在する`);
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
