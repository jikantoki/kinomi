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
