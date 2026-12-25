import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.js';

let server;
let base;
let dataDir;
let adminToken;
let adminId;
let normalToken;
let normalId;

async function api(method, pathname, { token, body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-admin-test-'));
  server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('最初のユーザーはadmin、2人目はnormal。login/meでroleが分かる', async () => {
  const first = await api('POST', '/api/signup', {
    body: { username: 'owner', password: 'password-123' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.user.role, 'admin');
  adminToken = first.json.token;
  adminId = first.json.user.id;

  const second = await api('POST', '/api/signup', {
    body: { username: 'member', password: 'password-123' },
  });
  assert.equal(second.status, 201);
  assert.equal(second.json.user.role, 'normal');
  normalToken = second.json.token;
  normalId = second.json.user.id;

  const login = await api('POST', '/api/login', {
    body: { username: 'owner', password: 'password-123' },
  });
  assert.equal(login.json.user.role, 'admin');

  const me = await api('GET', '/api/me', { token: normalToken });
  assert.equal(me.json.user.role, 'normal');
});

test('設定APIは未認証401、normalは403', async () => {
  assert.equal((await api('GET', '/api/admin/settings')).status, 401);
  assert.equal((await api('GET', '/api/admin/settings', { token: normalToken })).status, 403);
  assert.equal((await api('PUT', '/api/admin/settings', {
    token: normalToken, body: { allowSignup: false },
  })).status, 403);
  assert.equal((await api('GET', '/api/admin/users', { token: normalToken })).status, 403);
});

test('adminは設定を変更でき、シークレットはGETで漏れない', async () => {
  const before1 = await api('GET', '/api/admin/settings', { token: adminToken });
  assert.equal(before1.status, 200);
  assert.equal(before1.json.settings.allowSignup, true);
  assert.equal(before1.json.settings.hasGoogleClientSecret, false);
  assert.equal('googleClientSecret' in before1.json.settings, false);

  const put = await api('PUT', '/api/admin/settings', {
    token: adminToken,
    body: {
      googleClientId: 'client-id-123',
      googleClientSecret: 'super-secret-value',
      knowhowMaxItemBytes: 100,
    },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.settings.googleClientId, 'client-id-123');
  assert.equal(put.json.settings.hasGoogleClientSecret, true);
  assert.equal(JSON.stringify(put.json).includes('super-secret-value'), false);

  // 空文字は変更なし
  const keep = await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { googleClientSecret: '' },
  });
  assert.equal(keep.json.settings.hasGoogleClientSecret, true);

  // nullで削除
  const del = await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { googleClientSecret: null },
  });
  assert.equal(del.json.settings.hasGoogleClientSecret, false);

  const bad = await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { knowhowMaxItemBytes: -1 },
  });
  assert.equal(bad.status, 400);
});

test('knowhow上限変更が実際に効く', async () => {
  // 上のテストで knowhowMaxItemBytes=100 に変更済み
  const big = await api('POST', '/api/knowhow', {
    token: adminToken,
    body: { title: 't', body: 'x'.repeat(200), tags: [] },
  });
  assert.equal(big.status, 413);

  await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { knowhowMaxItemBytes: 32768 },
  });
  const ok = await api('POST', '/api/knowhow', {
    token: adminToken,
    body: { title: 't', body: 'x'.repeat(200), tags: [] },
  });
  assert.equal(ok.status, 201);
});

test('allowSignupをfalseにしたら新規登録403、戻すと登録できる', async () => {
  await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { allowSignup: false },
  });
  const denied = await api('POST', '/api/signup', {
    body: { username: 'late', password: 'password-123' },
  });
  assert.equal(denied.status, 403);

  await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { allowSignup: true },
  });
  const allowed = await api('POST', '/api/signup', {
    body: { username: 'late', password: 'password-123' },
  });
  assert.equal(allowed.status, 201);
  assert.equal(allowed.json.user.role, 'normal');
});

test('ユーザー一覧とロール変更、最後のadmin降格は拒否', async () => {
  const list = await api('GET', '/api/admin/users', { token: adminToken });
  assert.equal(list.status, 200);
  assert.ok(list.json.users.length >= 3);
  assert.equal(list.json.users.find((u) => u.id === adminId).role, 'admin');

  // 最後のadminは降格できない
  const demote = await api('PUT', `/api/admin/users/${adminId}/role`, {
    token: adminToken, body: { role: 'normal' },
  });
  assert.equal(demote.status, 409);

  // normalをadminに昇格すれば、元のadminも降格できる
  const promote = await api('PUT', `/api/admin/users/${normalId}/role`, {
    token: adminToken, body: { role: 'admin' },
  });
  assert.equal(promote.status, 200);
  assert.equal(promote.json.user.role, 'admin');

  const demote2 = await api('PUT', `/api/admin/users/${adminId}/role`, {
    token: adminToken, body: { role: 'normal' },
  });
  assert.equal(demote2.status, 200);

  // 降格後は設定APIに入れない
  assert.equal((await api('GET', '/api/admin/settings', { token: adminToken })).status, 403);

  const badRole = await api('PUT', `/api/admin/users/${normalId}/role`, {
    token: normalToken, body: { role: 'superuser' },
  });
  assert.equal(badRole.status, 400);

  const notFound = await api('PUT', '/api/admin/users/nope/role', {
    token: normalToken, body: { role: 'admin' },
  });
  assert.equal(notFound.status, 404);
});

test('ADMIN_USERNAME指定ユーザーは登録時にadminになる', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-admin-env-'));
  const srv = createServer({ dataDir: dir, allowSignup: true, adminUsername: 'boss' });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const b = `http://127.0.0.1:${srv.address().port}`;
  try {
    const signup = async (username) => {
      const res = await fetch(`${b}/api/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'password-123' }),
      });
      return res.json();
    };
    const first = await signup('someone');
    assert.equal(first.user.role, 'admin'); // 最初のユーザー
    const boss = await signup('boss');
    assert.equal(boss.user.role, 'admin'); // ADMIN_USERNAME指定
    const other = await signup('other');
    assert.equal(other.user.role, 'normal');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- admin強制LLM / ゲスト使用 / adminによるアカウント作成 (v0.29) ----
// 既存テストのロール変更に依存しないよう、自己完結のサーバーで検証する。

async function withFreshServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-llm-test-'));
  const srv = createServer({ dataDir: dir, allowSignup: true });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const req = async (method, pathname, { token, body } = {}) => {
    const res = await fetch(`${b}${pathname}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  try {
    const admin = await req('POST', '/api/signup', {
      body: { username: 'llm-admin', password: 'password-123' },
    });
    const normal = await req('POST', '/api/signup', {
      body: { username: 'llm-member', password: 'password-123' },
    });
    const device = await req('POST', '/api/devices', {
      token: normal.json.token, body: { name: 'phone', role: 'operator' },
    });
    await fn({
      req,
      adminToken: admin.json.token,
      normalToken: normal.json.token,
      deviceToken: device.json.deviceToken,
    });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('強制LLM設定: adminのみ設定可、APIキーはadmin GETに返らない、空文字維持・null削除、不正値400', async () => {
  await withFreshServer(async ({ req, adminToken, normalToken }) => {
    // 未認証401、normalは403
    assert.equal((await req('GET', '/api/admin/settings')).status, 401);
    assert.equal((await req('PUT', '/api/admin/settings', {
      body: { llmForceEnabled: true },
    })).status, 401);
    assert.equal((await req('GET', '/api/admin/settings', { token: normalToken })).status, 403);
    assert.equal((await req('PUT', '/api/admin/settings', {
      token: normalToken, body: { llmForceEnabled: true },
    })).status, 403);

    // 既定値
    const initial = await req('GET', '/api/admin/settings', { token: adminToken });
    assert.equal(initial.json.settings.llmForceEnabled, false);
    assert.equal(initial.json.settings.llmBaseUrl, '');
    assert.equal(initial.json.settings.llmModel, '');
    assert.equal(initial.json.settings.hasLlmApiKey, false);
    assert.equal(initial.json.settings.allowGuestUse, false);
    assert.equal('llmApiKey' in initial.json.settings, false);

    // 設定 (末尾スラッシュは正規化される)
    const put = await req('PUT', '/api/admin/settings', {
      token: adminToken,
      body: {
        llmForceEnabled: true,
        llmBaseUrl: 'https://llm.example.com/v1///',
        llmModel: '  model-x  ',
        llmApiKey: 'dummy-llm-secret',
      },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.settings.llmForceEnabled, true);
    assert.equal(put.json.settings.llmBaseUrl, 'https://llm.example.com/v1');
    assert.equal(put.json.settings.llmModel, 'model-x');
    assert.equal(put.json.settings.hasLlmApiKey, true);
    assert.equal('llmApiKey' in put.json.settings, false);
    assert.equal(JSON.stringify(put.json).includes('dummy-llm-secret'), false);

    const got = await req('GET', '/api/admin/settings', { token: adminToken });
    assert.equal(got.json.settings.hasLlmApiKey, true);
    assert.equal(JSON.stringify(got.json).includes('dummy-llm-secret'), false);

    // 空文字は変更なし
    const keep = await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmApiKey: '' },
    });
    assert.equal(keep.json.settings.hasLlmApiKey, true);

    // 不正URL・型不正は400で、同じリクエストの他項目も反映されない
    for (const body of [
      { llmBaseUrl: 'ftp://llm.example.com' },
      { llmBaseUrl: 'not-a-url' },
      { llmBaseUrl: 123 },
      { llmForceEnabled: 'yes' },
      { allowGuestUse: 'yes' },
      { llmModel: 123 },
      { llmModel: 'x'.repeat(201) },
      { llmApiKey: 123 },
      { llmModel: 'should-not-apply', llmBaseUrl: '::bad::' },
    ]) {
      const bad = await req('PUT', '/api/admin/settings', { token: adminToken, body });
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    const afterBad = await req('GET', '/api/admin/settings', { token: adminToken });
    assert.equal(afterBad.json.settings.llmModel, 'model-x');
    assert.equal(afterBad.json.settings.llmBaseUrl, 'https://llm.example.com/v1');

    // 空のベースURLは許容される
    const cleared = await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmBaseUrl: '' },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.settings.llmBaseUrl, '');

    // nullでAPIキー削除
    const del = await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmApiKey: null },
    });
    assert.equal(del.json.settings.hasLlmApiKey, false);
  });
});

test('GET /api/me/llm-settings: 未認証401、無効時はforced:false、normal/device取得可、secret=0でキーなし', async () => {
  await withFreshServer(async ({ req, adminToken, normalToken, deviceToken }) => {
    assert.equal((await req('GET', '/api/me/llm-settings')).status, 401);

    // 強制無効の間は接続先を返さない
    for (const token of [normalToken, deviceToken]) {
      const res = await req('GET', '/api/me/llm-settings', { token });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { forced: false });
    }

    await req('PUT', '/api/admin/settings', {
      token: adminToken,
      body: {
        llmForceEnabled: true,
        llmBaseUrl: 'http://localhost:11434/v1/',
        llmModel: 'model-y',
        llmApiKey: 'dummy-llm-secret',
      },
    });

    // normalのセッション・デバイストークンの両方で取得できる
    for (const token of [normalToken, deviceToken]) {
      const res = await req('GET', '/api/me/llm-settings', { token });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, {
        forced: true,
        baseUrl: 'http://localhost:11434/v1',
        model: 'model-y',
        apiKey: 'dummy-llm-secret',
        hasApiKey: true,
      });
    }

    // secret=0 ではAPIキーを含めない
    const noSecret = await req('GET', '/api/me/llm-settings?secret=0', { token: normalToken });
    assert.equal(noSecret.status, 200);
    assert.equal('apiKey' in noSecret.json, false);
    assert.equal(noSecret.json.hasApiKey, true);
    assert.equal(noSecret.json.baseUrl, 'http://localhost:11434/v1');

    // APIキー未設定でも強制自体は返る
    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmApiKey: null },
    });
    const noKey = await req('GET', '/api/me/llm-settings', { token: normalToken });
    assert.equal(noKey.json.forced, true);
    assert.equal(noKey.json.apiKey, '');
    assert.equal(noKey.json.hasApiKey, false);

    // 無効化に戻すと forced:false のみ
    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmForceEnabled: false },
    });
    const off = await req('GET', '/api/me/llm-settings', { token: normalToken });
    assert.deepEqual(off.json, { forced: false });
  });
});

test('allowGuestUse: ONで未認証取得可、OFFで401。同期系APIは未認証のまま拒否', async () => {
  await withFreshServer(async ({ req, adminToken }) => {
    await req('PUT', '/api/admin/settings', {
      token: adminToken,
      body: {
        llmForceEnabled: true,
        llmBaseUrl: 'https://llm.example.com/v1',
        llmModel: 'model-z',
        llmApiKey: 'dummy-llm-secret',
      },
    });

    // ゲスト使用OFF (既定) では未認証401
    assert.equal((await req('GET', '/api/me/llm-settings')).status, 401);

    // 公開設定は未認証で読め、2項目だけを返す (秘密を含まない)
    const pub = await req('GET', '/api/public/settings');
    assert.equal(pub.status, 200);
    assert.deepEqual(pub.json, { allowSignup: true, allowGuestUse: false });
    assert.equal(JSON.stringify(pub.json).includes('dummy-llm-secret'), false);

    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { allowGuestUse: true },
    });
    const pub2 = await req('GET', '/api/public/settings');
    assert.deepEqual(pub2.json, { allowSignup: true, allowGuestUse: true });

    // ゲスト使用ONでは未認証でも強制LLM設定を取得できる
    const guest = await req('GET', '/api/me/llm-settings');
    assert.equal(guest.status, 200);
    assert.equal(guest.json.forced, true);
    assert.equal(guest.json.model, 'model-z');
    assert.equal(guest.json.hasApiKey, true);

    // secret=0 はゲストでも有効
    const guestNoSecret = await req('GET', '/api/me/llm-settings?secret=0');
    assert.equal('apiKey' in guestNoSecret.json, false);

    // 強制無効ならゲストでも forced:false
    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { llmForceEnabled: false },
    });
    const guestOff = await req('GET', '/api/me/llm-settings');
    assert.deepEqual(guestOff.json, { forced: false });

    // ゲスト使用ONでもアカウント系APIは従来どおり認証必須
    for (const pathname of [
      '/api/me',
      '/api/me/sync/settings',
      '/api/library',
      '/api/knowhow',
      '/api/relay',
      '/api/admin/settings',
      '/api/admin/users',
    ]) {
      assert.equal((await req('GET', pathname)).status, 401, pathname);
    }

    // ゲスト使用をOFFに戻すと未認証は再び401
    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { allowGuestUse: false, llmForceEnabled: true },
    });
    assert.equal((await req('GET', '/api/me/llm-settings')).status, 401);
  });
});

test('adminによるアカウント作成: allowSignup=falseでも作成可、ログイン可、normal403・重複409', async () => {
  await withFreshServer(async ({ req, adminToken, normalToken }) => {
    // 未認証401、normalは403
    assert.equal((await req('POST', '/api/admin/users', {
      body: { username: 'created-1', password: 'password-456' },
    })).status, 401);
    assert.equal((await req('POST', '/api/admin/users', {
      token: normalToken, body: { username: 'created-1', password: 'password-456' },
    })).status, 403);

    // 自己登録を止める
    await req('PUT', '/api/admin/settings', {
      token: adminToken, body: { allowSignup: false },
    });
    const denied = await req('POST', '/api/signup', {
      body: { username: 'self-serve', password: 'password-456' },
    });
    assert.equal(denied.status, 403);
    const pub = await req('GET', '/api/public/settings');
    assert.deepEqual(pub.json, { allowSignup: false, allowGuestUse: false });

    // admin作成は自己登録停止中でも成功し、応答にパスワードを含めない
    const created = await req('POST', '/api/admin/users', {
      token: adminToken, body: { username: 'created-1', password: 'password-456' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.user.username, 'created-1');
    assert.equal(created.json.user.role, 'normal'); // 既定はnormal
    assert.equal(JSON.stringify(created.json).includes('password-456'), false);
    assert.equal('password' in created.json.user, false);
    assert.equal('passwordHash' in created.json.user, false);

    // 作成アカウントでログインできる
    const login = await req('POST', '/api/login', {
      body: { username: 'created-1', password: 'password-456' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.role, 'normal');

    // role指定でadminも作成できる
    const createdAdmin = await req('POST', '/api/admin/users', {
      token: adminToken,
      body: { username: 'created-admin', password: 'password-456', role: 'admin' },
    });
    assert.equal(createdAdmin.status, 201);
    assert.equal(createdAdmin.json.user.role, 'admin');

    // 重複は409、入力不正は400
    assert.equal((await req('POST', '/api/admin/users', {
      token: adminToken, body: { username: 'created-1', password: 'password-456' },
    })).status, 409);
    for (const body of [
      { username: '', password: 'password-456' },
      { password: 'password-456' },
      { username: 'created-2', password: 'short' },
      { username: 'created-2' },
      { username: 'created-2', password: 'password-456', role: 'superuser' },
    ]) {
      const bad = await req('POST', '/api/admin/users', { token: adminToken, body });
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
  });
});
