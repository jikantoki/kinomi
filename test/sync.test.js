import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncClient, stripSecrets, SYNC_KINDS } from '../src/sync.js';
import { createRemoteClient } from '../src/remote.js';

// サーバー側 /api/me/sync/:kind のモック（前提API準拠）。
function mockServer(initial = {}) {
  const records = new Map(Object.entries(initial));
  const calls = [];
  return {
    records,
    calls,
    async getSync(kind) {
      calls.push(['get', kind]);
      const rec = records.get(kind);
      return rec ? structuredClone(rec) : { data: null, updatedAt: null, version: 0 };
    },
    async putSync(kind, data, version, updatedAt) {
      calls.push(['put', kind, structuredClone(data), version]);
      const rec = records.get(kind);
      if (rec && version !== undefined && version !== null && version !== rec.version) {
        const err = new Error('409: conflict');
        err.status = 409;
        err.body = structuredClone(rec);
        throw err;
      }
      const next = {
        data: structuredClone(data),
        updatedAt: updatedAt || new Date().toISOString(),
        version: (rec?.version || 0) + 1,
      };
      records.set(kind, next);
      return structuredClone(next);
    },
  };
}

function memoryStore(initial = null, updatedAt = null) {
  return {
    data: initial,
    meta: null,
    read() { return { data: this.data, updatedAt }; },
    write(data) { this.data = data; },
    getMeta() { return this.meta; },
    setMeta(meta) { this.meta = meta; },
  };
}

test('pull: サーバーの新しいデータをローカルへ取り込む', async () => {
  const server = mockServer({
    reminders: { data: [{ id: '1', title: '免許更新' }], updatedAt: '2026-12-25T10:00:00Z', version: 3 },
  });
  const store = memoryStore([], '2026-12-25T09:00:00Z');
  const client = createSyncClient({ remote: server, stores: { reminders: store } });
  const result = await client.pull('reminders');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'adopted-server');
  assert.deepEqual(store.data, [{ id: '1', title: '免許更新' }]);
  assert.equal(client.status('reminders').version, 3);
  assert.equal(store.meta.version, 3);
});

test('pull: サーバーが空でローカルにあれば初回pushする', async () => {
  const server = mockServer();
  const store = memoryStore([{ id: 'a' }], '2026-12-25T09:00:00Z');
  const client = createSyncClient({ remote: server, stores: { schedules: store } });
  const result = await client.pull('schedules');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'pushed');
  assert.deepEqual(server.records.get('schedules').data, [{ id: 'a' }]);
});

test('push: 変更を送りversionが進む。デバウンスも効く', async () => {
  const server = mockServer({
    memory: { data: [], updatedAt: '2026-12-25T09:00:00Z', version: 1 },
  });
  const store = memoryStore([{ id: 'm1', text: '決定' }], '2026-12-25T10:00:00Z');
  const client = createSyncClient({ remote: server, stores: { memory: store }, debounceMs: 5 });
  await client.pull('memory'); // ローカルの方が新しいのでpushされる
  assert.deepEqual(server.records.get('memory').data, [{ id: 'm1', text: '決定' }]);

  store.data = [{ id: 'm1', text: '決定' }, { id: 'm2', text: '追加' }];
  client.notifyChanged('memory', { updatedAt: '2026-12-25T11:00:00Z' });
  client.notifyChanged('memory', { updatedAt: '2026-12-25T11:00:01Z' });
  const putsBefore = server.calls.filter((c) => c[0] === 'put').length;
  await client.flush('memory');
  const putsAfter = server.calls.filter((c) => c[0] === 'put').length;
  assert.equal(putsAfter - putsBefore, 1); // デバウンスで1回にまとまる
  assert.equal(server.records.get('memory').data.length, 2);
  assert.equal(client.status('memory').dirty, false);
});

test('競合: 409でサーバーの方が新しければサーバーを採用し明示する', async () => {
  const server = mockServer({
    reminders: { data: [{ id: 's' }], updatedAt: '2026-12-25T12:00:00Z', version: 5 },
  });
  const store = memoryStore([{ id: 'local' }], '2026-12-25T10:00:00Z');
  store.meta = { version: 4, updatedAt: '2026-12-25T10:00:00Z', dirty: true };
  const client = createSyncClient({ remote: server, stores: { reminders: store } });
  const result = await client.push('reminders');
  assert.equal(result.ok, true);
  assert.equal(result.conflict, true);
  assert.equal(result.winner, 'server');
  assert.deepEqual(store.data, [{ id: 's' }]);
});

test('競合: 409でローカルの方が新しければ再送してローカルが勝つ', async () => {
  const server = mockServer({
    reminders: { data: [{ id: 's' }], updatedAt: '2026-12-25T10:00:00Z', version: 5 },
  });
  const store = memoryStore([{ id: 'local' }], '2026-12-25T12:00:00Z');
  store.meta = { version: 4, updatedAt: '2026-12-25T12:00:00Z', dirty: true };
  const client = createSyncClient({ remote: server, stores: { reminders: store } });
  const result = await client.push('reminders');
  assert.equal(result.ok, true);
  assert.equal(result.conflict, true);
  assert.equal(result.winner, 'local');
  assert.deepEqual(server.records.get('reminders').data, [{ id: 'local' }]);
  assert.deepEqual(store.data, [{ id: 'local' }]);
});

test('settings: 秘密キーは送信前に除去される', async () => {
  assert.deepEqual(
    stripSecrets({ llm: { baseUrl: 'http://x', apiKey: 'sk-xxx' }, github: { token: 'ghp_x', repo: 'a/b' }, mail: { pass: 'p', host: 'h' }, google: { clientSecret: 's', clientId: 'id' }, language: 'ja' }),
    { llm: { baseUrl: 'http://x' }, github: { repo: 'a/b' }, mail: { host: 'h' }, google: { clientId: 'id' }, language: 'ja' },
  );
  const server = mockServer();
  const store = memoryStore({ llm: { apiKey: 'sk-xxx', model: 'm' }, language: 'ja' }, '2026-12-25T10:00:00Z');
  const client = createSyncClient({ remote: server, stores: { settings: store } });
  const result = await client.push('settings');
  assert.equal(result.ok, true);
  assert.deepEqual(server.records.get('settings').data, { llm: { model: 'm' }, language: 'ja' });
  // ローカル側の秘密は消えない
  assert.equal(store.data.llm.apiKey, 'sk-xxx');
});

test('失敗時: ローカル保持＋dirtyのまま、例外にしない', async () => {
  const failing = {
    async getSync() { throw new Error('接続できません'); },
    async putSync() { throw new Error('接続できません'); },
  };
  const store = memoryStore([{ id: 'keep' }], '2026-12-25T10:00:00Z');
  const client = createSyncClient({ remote: failing, stores: { reminders: store } });
  const pulled = await client.pull('reminders');
  assert.equal(pulled.ok, false);
  assert.equal(pulled.keptLocal, true);
  assert.deepEqual(store.data, [{ id: 'keep' }]);
  const pushed = await client.push('reminders');
  assert.equal(pushed.ok, false);
  assert.equal(pushed.keptLocal, true);
  assert.deepEqual(store.data, [{ id: 'keep' }]);
  assert.equal(client.status('reminders').dirty, true);
});

test('remote: getSync/putSync が前提APIを叩き、同期レコードを剥がさない', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([init.method, url, init.body ? JSON.parse(init.body) : undefined]);
    const payload = init.method === 'GET'
      ? { data: [{ id: '1' }], updatedAt: '2026-12-25T10:00:00Z', version: 2 }
      : { data: [{ id: '1' }], updatedAt: '2026-12-25T11:00:00Z', version: 3 };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  const remote = createRemoteClient({ baseUrl: 'https://kinomi.example', token: 't', fetchImpl });
  const got = await remote.getSync('reminders');
  assert.deepEqual(got, { data: [{ id: '1' }], updatedAt: '2026-12-25T10:00:00Z', version: 2 });
  const put = await remote.putSync('reminders', [{ id: '1' }], 2, '2026-12-25T11:00:00Z');
  assert.equal(put.version, 3);
  assert.deepEqual(seen[0].slice(0, 2), ['GET', 'https://kinomi.example/api/me/sync/reminders']);
  assert.deepEqual(seen[1], ['PUT', 'https://kinomi.example/api/me/sync/reminders',
    { data: [{ id: '1' }], version: 2, updatedAt: '2026-12-25T11:00:00Z' }]);
  assert.deepEqual(SYNC_KINDS, ['reminders', 'schedules', 'memory', 'settings', 'chats']);
});
