import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  normalizeServerRegistry,
  addServer,
  updateServer,
  removeServer,
  selectServer,
  activeServer,
  setServerSession,
} from '../web/servers.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('normalizeServerUrl: 正規化とURL検証', () => {
  assert.equal(DEFAULT_SERVER_URL, 'https://kinomi.enoki.xyz');
  assert.equal(normalizeServerUrl('https://kinomi.enoki.xyz/'), 'https://kinomi.enoki.xyz');
  assert.equal(normalizeServerUrl('  https://example.com:8443/kinomi/  '),
    'https://example.com:8443/kinomi');
  assert.equal(normalizeServerUrl('http://localhost:3000'), 'http://localhost:3000');
  // クエリ/ハッシュは取り除く（src/servers.js と同じ意味論）
  assert.equal(normalizeServerUrl('https://example.com/?token=abc'), 'https://example.com');
  assert.equal(normalizeServerUrl('https://example.com/#frag'), 'https://example.com');
  // 不正・危険なURLは Error（スキーム省略もここでは不可。UI側で https:// を補う）
  assert.throws(() => normalizeServerUrl(''), /未設定/);
  assert.throws(() => normalizeServerUrl(null), /未設定/);
  assert.throws(() => normalizeServerUrl('kinomi.enoki.xyz'), /不正/);
  assert.throws(() => normalizeServerUrl('not a url'), /不正/);
  assert.throws(() => normalizeServerUrl('ftp://example.com'), /http\/https のみ/);
  assert.throws(() => normalizeServerUrl('javascript:alert(1)'), /http\/https のみ/);
  assert.throws(() => normalizeServerUrl('https://user:pass@example.com'), /認証情報/);
});

test('normalizeServerRegistry: 空なら既定サーバー1件', () => {
  for (const raw of [null, undefined, '', '壊れたJSON', {}, { servers: [] }]) {
    const registry = normalizeServerRegistry(raw);
    assert.equal(registry.servers.length, 1);
    assert.equal(registry.servers[0].url, DEFAULT_SERVER_URL);
    assert.equal(registry.activeServerId, registry.servers[0].id);
    assert.equal(activeServer(registry).url, DEFAULT_SERVER_URL);
  }
});

test('legacy引き継ぎ: 旧 serverUrl/token/deviceId を登録簿へ移す', () => {
  const registry = normalizeServerRegistry(null, {
    serverUrl: 'https://home.example.com/',
    token: 'legacy-token',
    deviceId: 'legacy-device',
  });
  // legacy が active になり、既定候補も候補として残る（src版と同じ）
  assert.equal(registry.servers.length, 2);
  const server = activeServer(registry);
  assert.equal(server.url, 'https://home.example.com');
  assert.equal(server.token, 'legacy-token');
  assert.equal(server.deviceId, 'legacy-device');
  // 登録簿が既にある場合は legacy で上書きしない
  const existing = addServer(normalizeServerRegistry(null),
    { name: 'A', url: 'https://a.example.com' });
  const kept = normalizeServerRegistry(existing, {
    serverUrl: 'https://home.example.com', token: 'legacy-token', deviceId: 'x',
  });
  assert.equal(activeServer(kept).url, 'https://a.example.com');
  assert.equal(activeServer(kept).token, '');
  // JSON文字列（localStorageの生値）も読める
  const fromJson = normalizeServerRegistry(JSON.stringify(registry));
  assert.equal(activeServer(fromJson).token, 'legacy-token');
});

test('登録・切替・削除', () => {
  let registry = normalizeServerRegistry(null);
  registry = addServer(registry, { name: '自宅', url: 'https://home.example.com' });
  const homeId = registry.activeServerId;
  assert.equal(registry.servers.length, 2);
  assert.equal(activeServer(registry).id, homeId); // 追加したサーバーが選択される
  // 同じURLの追加は重複を作らず選択だけする
  registry = addServer(registry, { name: '自宅（改名）', url: 'https://home.example.com/' });
  assert.equal(registry.servers.length, 2);
  assert.equal(activeServer(registry).name, '自宅（改名）');
  // 切替
  const defaultId = registry.servers.find((s) => s.url === DEFAULT_SERVER_URL).id;
  registry = selectServer(registry, defaultId);
  assert.equal(activeServer(registry).url, DEFAULT_SERVER_URL);
  // 未知のIDへの切替は Error
  assert.throws(() => selectServer(registry, 'no-such-id'), /見つかりません/);
  // 選択中を削除すると残りの先頭へ切り替わる
  registry = removeServer(registry, defaultId);
  assert.equal(registry.servers.length, 1);
  assert.equal(activeServer(registry).id, homeId);
  // 最後の1件を削除すると既定サーバーに戻る（空にはならない）
  registry = removeServer(registry, homeId);
  assert.equal(registry.servers.length, 1);
  assert.equal(activeServer(registry).url, DEFAULT_SERVER_URL);
  // 不正URLの追加はエラー
  assert.throws(() => addServer(registry, { url: 'ftp://example.com' }), /http\/https のみ/);
});

test('トークン分離: サーバーごとに保持し、切替・ログアウトで混ざらない', () => {
  let registry = normalizeServerRegistry(null);
  registry = addServer(registry, { name: 'A', url: 'https://a.example.com' });
  const aId = registry.activeServerId;
  registry = setServerSession(registry, aId, {
    token: 'token-a', deviceId: 'device-a', username: 'alice',
  });
  registry = addServer(registry, { name: 'B', url: 'https://b.example.com' });
  const bId = registry.activeServerId;
  // Bへ切り替えた直後はBのトークン（未ログイン）であり、Aのものではない
  assert.equal(activeServer(registry).token, '');
  assert.equal(activeServer(registry).deviceId, '');
  registry = setServerSession(registry, bId, { token: 'token-b', username: 'bob' });
  assert.equal(activeServer(registry).token, 'token-b');
  // Aへ戻すとAのログイン状態がそのまま残っている
  registry = selectServer(registry, aId);
  assert.equal(activeServer(registry).token, 'token-a');
  assert.equal(activeServer(registry).deviceId, 'device-a');
  assert.equal(activeServer(registry).username, 'alice');
  // ログアウト（選択中のtokenだけ消去）しても他サーバーは保持される
  registry = setServerSession(registry, registry.activeServerId, { token: '' });
  assert.equal(activeServer(registry).token, '');
  assert.equal(activeServer(registry).deviceId, 'device-a'); // deviceIdは明示しない限り保持
  registry = selectServer(registry, bId);
  assert.equal(activeServer(registry).token, 'token-b');
  registry = setServerSession(registry, bId, { deviceId: 'device-b' });
  assert.equal(activeServer(registry).deviceId, 'device-b');
});

test('updateServer: URL変更で旧トークンを消し、名前だけなら保持する', () => {
  let registry = normalizeServerRegistry(null, {
    serverUrl: 'https://old.example.com', token: 'old-token', deviceId: 'old-device',
  });
  const id = registry.activeServerId;
  registry = updateServer(registry, id, { name: '新しい名前', url: 'https://old.example.com' });
  assert.equal(activeServer(registry).name, '新しい名前');
  assert.equal(activeServer(registry).token, 'old-token');
  registry = updateServer(registry, id, { url: 'https://new.example.com' });
  assert.equal(activeServer(registry).url, 'https://new.example.com');
  assert.equal(activeServer(registry).token, '');
  assert.equal(activeServer(registry).deviceId, '');
  assert.equal(activeServer(registry).username, '');
  // 他サーバーと重複するURL・不正URLはエラー
  registry = addServer(registry, { url: 'https://other.example.com' });
  const otherId = registry.activeServerId;
  assert.throws(
    () => updateServer(registry, otherId, { url: 'https://new.example.com' }),
    /既に登録/,
  );
  assert.throws(() => updateServer(registry, otherId, { url: ':::' }), /不正/);
});

test('純粋関数: 入力の登録簿を変更しない', () => {
  const base = normalizeServerRegistry(null, {
    serverUrl: 'https://a.example.com', token: 'token-a', deviceId: 'device-a',
  });
  const snapshot = JSON.stringify(base);
  addServer(base, { url: 'https://b.example.com' });
  updateServer(base, base.activeServerId, { url: 'https://c.example.com' });
  removeServer(base, base.activeServerId);
  assert.throws(() => selectServer(base, 'no-such-id'), /見つかりません/);
  setServerSession(base, base.activeServerId, { token: '' });
  assert.equal(JSON.stringify(base), snapshot);
});

test('配線: Web接続セクションがサーバー選択方式になっている', () => {
  const html = readRepo('web/app.html');
  for (const id of [
    'serverSelect', 'serverName', 'serverUrl', 'serverAddBtn', 'serverSaveBtn',
    'serverRemoveBtn', 'serverTestBtn', 'serverStatus',
    'publicSettingsStatus', 'forcedLlmStatus',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `app.html に #${id} がある`);
  }
  assert.ok(html.includes('href="about.html"'), '製作者情報リンクがある');
  assert.ok(html.includes('製作者情報'));
  assert.ok(html.includes('<script type="module" src="servers.js"></script>'));
  assert.ok(html.includes('<script type="module" src="app.js"></script>'));

  const js = readRepo('web/app.js');
  assert.ok(js.includes("from './servers.js'"), 'app.js が servers.js を使う');
  assert.ok(js.includes("'kinomi.servers'"), '登録簿を kinomi.servers に保存する');
  assert.ok(js.includes('kinomi.serverUrl'), '旧キーのlegacy引き継ぎがある');
  assert.ok(js.includes('/healthz'), '接続テストは /healthz を使う');
  assert.ok(js.includes('/api/public/settings'), '公開設定を取得する');
  assert.ok(js.includes('/api/me/llm-settings?secret=0'), '強制LLMは secret=0 で取得する');
  assert.ok(js.includes('未ログイン使用が許可されています'));
  assert.ok(js.includes('ログインが必要です'));
  // apiKeyの値を表示に使わない（強制状態表示は hasApiKey だけ）
  assert.ok(!js.includes('data.apiKey'), '強制LLMのapiKeyを表示しない');
});

test('配線: Web adminに2トグル・LLM強制・新規アカウント追加がある', () => {
  const html = readRepo('web/app.html');
  for (const id of [
    'adminAllowSignup', 'adminAllowGuestUse',
    'adminAllowSignupState', 'adminAllowGuestUseState',
    'adminLlmForceEnabled', 'adminLlmBaseUrl', 'adminLlmModel', 'adminLlmApiKey',
    'adminLlmApiKeyState', 'adminLlmSaveBtn',
    'adminNewUsername', 'adminNewPassword', 'adminNewRole',
    'adminCreateUserBtn', 'adminCreateUserStatus',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `app.html に #${id} がある`);
  }
  assert.ok(html.includes('新規アカウント追加の許可（allowSignup）'));
  assert.ok(html.includes('未ログイン使用の許可（allowGuestUse）'));
  assert.ok(html.includes('apiKeyは認証済み全ユーザーへ配布されます。外部有料APIのキーはその前提で'));
  assert.ok(html.includes('allowSignup）がOFFでも、管理者はここから'));
  // adminセクション自体は既存どおり hidden（normalには見せない）
  assert.ok(html.includes('<section id="adminSection" hidden>'));

  const js = readRepo('web/app.js');
  assert.ok(js.includes('allowGuestUse'), 'allowGuestUse の load/read/save 配線がある');
  assert.ok(js.includes('llmForceEnabled'), 'LLM強制の配線がある');
  assert.ok(js.includes('hasLlmApiKey'), 'apiKey設定済み表示の配線がある');
  assert.ok(js.includes("api('POST', '/api/admin/users'"), '新規アカウント追加APIを呼ぶ');
  assert.ok(js.includes('userCreateFormToPayload'), 'admin.js の変換を使う');
  assert.ok(js.includes("$('adminNewPassword').value = ''"), '初期パスワードを送信後に消す');
  assert.ok(js.includes("$('adminLlmApiKey').value = ''"), 'LLM apiKeyを送信後に消す');
});

test('配線: Electronにサーバー選択・ログイン・デバイス登録・強制表示がある', () => {
  const html = readRepo('electron/index.html');
  for (const id of [
    'serverSelect', 'serverName', 'serverUrl', 'serverAdd', 'serverSave',
    'serverRemove', 'serverTest', 'serverStatus', 'guestUseStatus',
    'serverUsername', 'serverPassword', 'serverLogin', 'serverLogout',
    'serverRegisterDevice', 'serverLoginStatus', 'forcedLlmStatus', 'aboutLink',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `electron/index.html に #${id} がある`);
  }
  assert.ok(html.includes('href="../web/about.html"'), '製作者情報リンクがある');
  assert.ok(html.includes('製作者情報'));

  const preload = readRepo('electron/preload.cjs');
  for (const channel of [
    'servers:list', 'servers:add', 'servers:update', 'servers:remove',
    'servers:select', 'servers:test', 'servers:login', 'servers:logout',
    'servers:register-device', 'about:open',
  ]) {
    assert.ok(preload.includes(channel), `preload に ${channel} がある`);
  }

  const main = readRepo('electron/main.js');
  assert.ok(main.includes("from '../src/servers.js'"), 'main が src/servers.js を使う');
  assert.ok(main.includes("from '../src/forced-llm.js'"), 'main が src/forced-llm.js を使う');
  assert.ok(main.includes('resolveEffectiveLlm'), '強制LLM解決を使う');
  assert.ok(main.includes('readForcedLlmCache') && main.includes('writeForcedLlmCache'));
  assert.ok(main.includes('forcedLlmStatus'), 'config:get に forcedLlmStatus を付ける');
  assert.ok(main.includes('hasToken'), 'servers の token を除去して hasToken に変換する');
  assert.ok(main.includes('/api/public/settings'), '未ログイン使用可否を取得する');
  assert.ok(main.includes('/healthz'), '接続テストは /healthz を使う');
  // config:save は servers をrenderer入力で上書きしない
  assert.ok(main.includes('servers: _ignoredServers'));
  assert.ok(main.includes('rest.servers = loadServerRegistry()'));
  // タスク開始と圧縮の両方で解決済みLLMを使う
  assert.ok(main.includes('llm: effectiveLlm'));
  assert.ok(main.includes('llm: resolved.llm'));

  const renderer = readRepo('electron/renderer.js');
  assert.ok(renderer.includes('admin設定により固定'), '強制中の固定表示がある');
  assert.ok(renderer.includes('readOnly = forced'), '強制中はLLM欄が読み取り専用');
  assert.ok(renderer.includes('onForcedLlmNotice'), 'noticeをログ表示する');
  assert.ok(renderer.includes('openAbout'), '製作者情報を外部ブラウザで開く');
});
