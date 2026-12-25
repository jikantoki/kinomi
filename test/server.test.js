import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.js';

let server;
let base;
let dataDir;
let sessionToken;
let windowsDevice;
let windowsToken;
let androidDevice;
let androidToken;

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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-server-test-'));
  server = createServer({
    dataDir,
    allowSignup: true,
    knowhowMaxTotalBytes: 30_000,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('healthz と認証必須エンドポイントの保護', async () => {
  const health = await api('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const me = await api('GET', '/api/me');
  assert.equal(me.status, 401);

  const bad = await api('GET', '/api/me', { token: 'invalid-token' });
  assert.equal(bad.status, 401);
});

test('signup → login → me', async () => {
  const signup = await api('POST', '/api/signup', {
    body: { username: 'enoki', password: 'password-123' },
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.json.user.username, 'enoki');
  assert.ok(signup.json.token);

  const dup = await api('POST', '/api/signup', {
    body: { username: 'enoki', password: 'password-456' },
  });
  assert.equal(dup.status, 409);

  const wrong = await api('POST', '/api/login', {
    body: { username: 'enoki', password: 'wrong-password' },
  });
  assert.equal(wrong.status, 401);

  const login = await api('POST', '/api/login', {
    body: { username: 'enoki', password: 'password-123' },
  });
  assert.equal(login.status, 200);
  sessionToken = login.json.token;

  const me = await api('GET', '/api/me', { token: sessionToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.username, 'enoki');
  assert.equal(me.json.via, 'session');

  // パスワード平文・トークン平文がDBに残っていない
  const raw = ['kinomi.db','kinomi.db-wal','db.json'].map((f)=>{try{return fs.readFileSync(path.join(dataDir,f),'latin1')}catch{return ''}}).join('');
  assert.ok(!raw.includes('password-123'));
  assert.ok(!raw.includes(sessionToken));
});

test('デバイス登録・一覧', async () => {
  const win = await api('POST', '/api/devices', {
    token: sessionToken,
    body: { name: 'ENOMAIN', role: 'execution' },
  });
  assert.equal(win.status, 201);
  windowsDevice = win.json.device;
  windowsToken = win.json.deviceToken;
  assert.ok(windowsToken);

  const android = await api('POST', '/api/devices', {
    token: sessionToken,
    body: { name: 'vivo V27', role: 'operator' },
  });
  assert.equal(android.status, 201);
  androidDevice = android.json.device;
  androidToken = android.json.deviceToken;

  const list = await api('GET', '/api/devices', { token: sessionToken });
  assert.equal(list.json.devices.length, 2);

  // デバイストークンでは新規デバイス登録できない
  const forbidden = await api('POST', '/api/devices', {
    token: androidToken,
    body: { name: 'evil', role: 'execution' },
  });
  assert.equal(forbidden.status, 403);

  const raw = ['kinomi.db','kinomi.db-wal','db.json'].map((f)=>{try{return fs.readFileSync(path.join(dataDir,f),'latin1')}catch{return ''}}).join('');
  assert.ok(!raw.includes(windowsToken));
});

test('relay送受信（task指示・既読化）', async () => {
  const sent = await api('POST', '/api/relay', {
    token: androidToken,
    body: {
      toDeviceId: windowsDevice.id,
      type: 'task',
      payload: { instruction: 'テストを実行して' },
    },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.message.fromDeviceId, androidDevice.id);

  // 宛先デバイスのトークンで取得
  const inbox = await api('GET', `/api/relay?deviceId=${windowsDevice.id}`, {
    token: windowsToken,
  });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.json.messages.length, 1);
  assert.equal(inbox.json.messages[0].payload.instruction, 'テストを実行して');

  // 他デバイス宛は取得できない
  const other = await api('GET', `/api/relay?deviceId=${windowsDevice.id}`, {
    token: androidToken,
  });
  assert.equal(other.status, 403);

  // markRead で既読化すると未読に出ない
  const marked = await api('GET', `/api/relay?deviceId=${windowsDevice.id}&markRead=true`, {
    token: windowsToken,
  });
  assert.equal(marked.json.messages.length, 1);
  const afterRead = await api('GET', `/api/relay?deviceId=${windowsDevice.id}`, {
    token: windowsToken,
  });
  assert.equal(afterRead.json.messages.length, 0);
});

test('notify で全端末へ配信', async () => {
  const res = await api('POST', '/api/notify', {
    token: windowsToken,
    body: { type: 'approval.request', payload: { command: 'git push' } },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.delivered, 2);

  const inbox = await api('GET', `/api/relay?deviceId=${androidDevice.id}`, {
    token: androidToken,
  });
  assert.equal(inbox.json.messages.length, 1);
  assert.equal(inbox.json.messages[0].type, 'approval.request');
});

test('knowhow CRUD・重複排除・上限', async () => {
  const created = await api('POST', '/api/knowhow', {
    token: sessionToken,
    body: { title: 'shutokoの注意', body: 'push前に最新を取り込む', tags: ['shutoko'] },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.deduplicated, false);
  const id = created.json.knowhow.id;

  const dup = await api('POST', '/api/knowhow', {
    token: sessionToken,
    body: { title: 'shutokoの注意', body: 'push前に最新を取り込む', tags: ['shutoko'] },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.deduplicated, true);
  assert.equal(dup.json.knowhow.id, id);

  const list = await api('GET', '/api/knowhow?tag=shutoko', { token: sessionToken });
  assert.equal(list.json.knowhow.length, 1);

  // 1件32KB上限
  const tooLarge = await api('POST', '/api/knowhow', {
    token: sessionToken,
    body: { title: 'big', body: 'x'.repeat(33_000) },
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json.code, 'knowhow_too_large');

  // アカウント合計上限 (テストでは30,000 bytes)
  const filler = await api('POST', '/api/knowhow', {
    token: sessionToken,
    body: { title: 'filler', body: 'y'.repeat(20_000) },
  });
  assert.equal(filler.status, 201);
  const overQuota = await api('POST', '/api/knowhow', {
    token: sessionToken,
    body: { title: 'filler2', body: 'z'.repeat(20_000) },
  });
  assert.equal(overQuota.status, 413);
  assert.equal(overQuota.json.code, 'knowhow_quota_exceeded');

  const deleted = await api('DELETE', `/api/knowhow/${filler.json.knowhow.id}`, {
    token: sessionToken,
  });
  assert.equal(deleted.status, 200);
});

test('usage で使用量内訳が返る', async () => {
  const res = await api('GET', '/api/usage', { token: sessionToken });
  assert.equal(res.status, 200);
  assert.equal(res.json.usage.devices.count, 2);
  assert.equal(res.json.usage.knowhow.count, 1);
  assert.ok(res.json.usage.knowhow.bytes > 0);
  assert.equal(res.json.usage.knowhow.maxItemBytes, 32 * 1024);
  assert.equal(res.json.usage.relay.retentionDays, 7);
  assert.ok(res.json.usage.databaseFileBytes > 0);
});

test('デバイス失効後はトークンが使えない', async () => {
  const res = await api('DELETE', `/api/devices/${androidDevice.id}`, {
    token: sessionToken,
  });
  assert.equal(res.status, 200);

  const me = await api('GET', '/api/me', { token: androidToken });
  assert.equal(me.status, 401);

  const list = await api('GET', '/api/devices', { token: sessionToken });
  assert.equal(list.json.devices.length, 1);
});
