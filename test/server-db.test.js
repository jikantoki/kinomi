import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.js';
import { createStore, stripSecretKeys } from '../server/db.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-db-test-'));
}

async function start(dataDir, options = {}) {
  const server = createServer({ dataDir, allowSignup: true, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function stop(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function api(base, method, pathname, { token, body } = {}) {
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

async function signup(base, username) {
  const res = await api(base, 'POST', '/api/signup', {
    body: { username, password: 'password-123' },
  });
  assert.equal(res.status, 201);
  return res.json.token;
}

test('SQLite保存: 再起動後もアカウントと同期データが残る', async () => {
  const dataDir = tmpDir();
  try {
    let { server, base } = await start(dataDir);
    assert.equal(server.kinomiStore.backend, 'sqlite');
    const token = await signup(base, 'enoki');
    const put = await api(base, 'PUT', '/api/me/sync/reminders', {
      token,
      body: { items: [{ id: 'r1', title: '免許更新' }], version: 0 },
    });
    assert.equal(put.status, 201);
    assert.equal(put.json.version, 1);
    assert.deepEqual(put.json.items, [{ id: 'r1', title: '免許更新' }]);
    await stop(server);

    assert.ok(fs.existsSync(path.join(dataDir, 'kinomi.db')));
    assert.ok(!fs.existsSync(path.join(dataDir, 'db.json')));

    ({ server, base } = await start(dataDir));
    const me = await api(base, 'GET', '/api/me', { token });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, 'enoki');
    const got = await api(base, 'GET', '/api/me/sync/reminders', { token });
    assert.equal(got.status, 200);
    assert.equal(got.json.version, 1);
    assert.deepEqual(got.json.data, [{ id: 'r1', title: '免許更新' }]);
    const usage = await api(base, 'GET', '/api/usage', { token });
    assert.equal(usage.json.usage.databaseBackend, 'sqlite');
    assert.ok(usage.json.usage.databaseFileBytes > 0);
    await stop(server);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('既存db.jsonは初回起動時にSQLiteへ移行され db.json.migrated に残る', async () => {
  const dataDir = tmpDir();
  try {
    // 旧形式 (JSON保存) でデータを作る
    let { server, base } = await start(dataDir, { dbBackend: 'json' });
    assert.equal(server.kinomiStore.backend, 'json');
    const token = await signup(base, 'legacy');
    await api(base, 'PUT', '/api/me/sync/schedules', {
      token, body: { data: [{ id: 's1', cron: '0 9 * * *' }] },
    });
    await stop(server);
    assert.ok(fs.existsSync(path.join(dataDir, 'db.json')));

    ({ server, base } = await start(dataDir));
    assert.equal(server.kinomiStore.backend, 'sqlite');
    assert.equal(server.kinomiStore.migratedFromJson, true);
    assert.ok(!fs.existsSync(path.join(dataDir, 'db.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'db.json.migrated')));
    assert.ok(fs.existsSync(path.join(dataDir, 'kinomi.db')));

    const login = await api(base, 'POST', '/api/login', {
      body: { username: 'legacy', password: 'password-123' },
    });
    assert.equal(login.status, 200);
    const got = await api(base, 'GET', '/api/me/sync/schedules', {
      token: login.json.token,
    });
    assert.deepEqual(got.json.data, [{ id: 's1', cron: '0 9 * * *' }]);
    await stop(server);

    // 再起動しても移行を繰り返さない
    ({ server, base } = await start(dataDir));
    assert.equal(server.kinomiStore.migratedFromJson, false);
    const again = await api(base, 'GET', '/api/me/sync/schedules', { token });
    assert.equal(again.json.version, 1);
    await stop(server);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('同期API: CRUD・競合409・秘密除去・ユーザー分離・サイズ上限', async () => {
  const dataDir = tmpDir();
  const { server, base } = await start(dataDir, { syncMaxBytes: 1024 });
  try {
    const tokenA = await signup(base, 'alice');
    const tokenB = await signup(base, 'bob');

    // 未保存kindは空 + version 0
    const empty = await api(base, 'GET', '/api/me/sync/memory', { token: tokenA });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.data, []);
    assert.equal(empty.json.version, 0);
    assert.equal(empty.json.updatedAt, null);

    // 不正kind・認証なし
    assert.equal((await api(base, 'GET', '/api/me/sync/unknown', { token: tokenA })).status, 400);
    assert.equal((await api(base, 'GET', '/api/me/sync/memory')).status, 401);

    // settings: 秘密キーは再帰的に除去され、秘密でないtoken系は残る
    const put = await api(base, 'PUT', '/api/me/sync/settings', {
      token: tokenA,
      body: {
        data: {
          language: 'ja',
          weeklyTokenLimit: 1000,
          llm: { baseUrl: 'http://localhost:11434/v1', apiKey: 'sk-secret-value' },
          google: { clientSecret: 'google-secret' },
          mail: { user: 'a@example.com', password: 'mail-password' },
          token: 'session-token-value',
        },
        version: 0,
      },
    });
    assert.equal(put.status, 201);
    assert.equal(put.json.version, 1);
    assert.deepEqual(put.json.data, {
      language: 'ja',
      weeklyTokenLimit: 1000,
      llm: { baseUrl: 'http://localhost:11434/v1' },
      google: {},
      mail: { user: 'a@example.com' },
    });
    assert.ok(put.json.strippedSecretKeys.includes('llm.apiKey'));
    assert.ok(put.json.strippedSecretKeys.includes('token'));

    // 秘密値がDBファイルにも残っていない
    const rawDb = fs.readFileSync(path.join(dataDir, 'kinomi.db'), 'latin1');
    assert.ok(!rawDb.includes('sk-secret-value'));
    assert.ok(!rawDb.includes('mail-password'));

    // ユーザー分離: bobからは空に見える
    const other = await api(base, 'GET', '/api/me/sync/settings', { token: tokenB });
    assert.deepEqual(other.json.data, {});
    assert.equal(other.json.version, 0);

    // 古いversionでの更新は409で現在値を返す
    const conflict = await api(base, 'PUT', '/api/me/sync/settings', {
      token: tokenA,
      body: { data: { language: 'en' }, version: 0 },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'sync_conflict');
    assert.equal(conflict.json.current.version, 1);
    assert.equal(conflict.json.current.data.language, 'ja');

    // 正しいversionなら更新できる
    const ok = await api(base, 'PUT', '/api/me/sync/settings', {
      token: tokenA,
      body: { data: { language: 'en' }, version: 1 },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.version, 2);
    assert.ok(ok.json.updatedAt >= put.json.updatedAt);

    // versionなし・古いupdatedAtでも競合する
    const stale = await api(base, 'PUT', '/api/me/sync/settings', {
      token: tokenA,
      body: { data: { language: 'ko' }, updatedAt: ok.json.updatedAt - 1000 },
    });
    assert.equal(stale.status, 409);

    // サイズ上限 (このサーバーは1KB)
    const tooLarge = await api(base, 'PUT', '/api/me/sync/memory', {
      token: tokenA,
      body: { data: [{ text: 'x'.repeat(2000) }] },
    });
    assert.equal(tooLarge.status, 413);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('node:sqliteが使えない場合はJSONへフォールバックしログに明示する', () => {
  const dataDir = tmpDir();
  try {
    const logs = [];
    const logger = {
      log: (msg) => logs.push(msg),
      warn: (msg) => logs.push(msg),
    };
    const store = createStore(dataDir, {
      logger,
      sqliteLoader: () => { throw new Error('No such built-in module: node:sqlite'); },
    });
    assert.equal(store.backend, 'json');
    assert.ok(logs.some((l) => l.includes('フォールバック')));
    store.db.users.push({ id: 'u1', username: 'fallback-user', role: 'admin' });
    store.db.syncData.push({
      userId: 'u1', kind: 'reminders', data: [], version: 1, updatedAt: 1,
    });
    store.save();
    store.close();

    const reopened = createStore(dataDir, { backend: 'json', logger });
    assert.equal(reopened.db.users[0].username, 'fallback-user');
    assert.equal(reopened.db.syncData[0].kind, 'reminders');
    reopened.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stripSecretKeys: 秘密系だけを落とし weeklyTokenLimit 等は残す', () => {
  const { value, removed } = stripSecretKeys({
    apiKey: 'a',
    accessToken: 'b',
    nested: [{ password: 'c', keep: 1 }],
    weeklyTokenLimit: 5,
    maxTokens: 10,
    vapidPrivateKey: 'd',
  });
  assert.deepEqual(value, {
    nested: [{ keep: 1 }],
    weeklyTokenLimit: 5,
    maxTokens: 10,
  });
  assert.deepEqual(removed.sort(),
    ['accessToken', 'apiKey', 'nested[0].password', 'vapidPrivateKey']);
});
