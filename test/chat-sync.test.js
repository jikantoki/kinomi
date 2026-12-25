import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/server.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-chat-sync-'));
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

test('chats同期: 保存・取得・ユーザー分離・競合409', async () => {
  const dataDir = tmpDir();
  const { server, base } = await start(dataDir);
  try {
    const tokenA = await signup(base, 'alice');
    const tokenB = await signup(base, 'bob');

    const empty = await api(base, 'GET', '/api/me/sync/chats', { token: tokenA });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.data, []);
    assert.equal(empty.json.version, 0);

    const history = [
      { role: 'user', content: 'こんにちは！' },
      { role: 'assistant', content: 'こんにちは。何をしますか？' },
    ];
    const put = await api(base, 'PUT', '/api/me/sync/chats', {
      token: tokenA, body: { data: history, version: 0 },
    });
    assert.equal(put.status, 201);
    assert.equal(put.json.version, 1);
    assert.deepEqual(put.json.data, history);

    // 別デバイス相当: 同じアカウントで取得すると同じ履歴
    const got = await api(base, 'GET', '/api/me/sync/chats', { token: tokenA });
    assert.deepEqual(got.json.data, history);
    assert.deepEqual(got.json.items, history);

    // 別ユーザーには見えない
    const other = await api(base, 'GET', '/api/me/sync/chats', { token: tokenB });
    assert.deepEqual(other.json.data, []);

    // 古いversionでの更新は409で現在値を返す
    const conflict = await api(base, 'PUT', '/api/me/sync/chats', {
      token: tokenA,
      body: { data: [{ role: 'user', content: '上書き' }], version: 0 },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'sync_conflict');
    assert.deepEqual(conflict.json.current.data, history);

    // 配列でないdataは400、不正な要素は除去される
    const bad = await api(base, 'PUT', '/api/me/sync/chats', {
      token: tokenA, body: { data: { nope: true }, version: 1 },
    });
    assert.equal(bad.status, 400);
    const cleaned = await api(base, 'PUT', '/api/me/sync/chats', {
      token: tokenA,
      body: {
        data: [
          { role: 'user', content: 'ok', extra: 'drop' },
          { role: 'system', content: 'drop' },
          { role: 'assistant' },
          'drop',
        ],
        version: 1,
      },
    });
    assert.equal(cleaned.status, 200);
    assert.deepEqual(cleaned.json.data, [{ role: 'user', content: 'ok' }]);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('chats同期: 最新200件と1MB上限で古いものから間引く', async () => {
  const dataDir = tmpDir();
  const { server, base } = await start(dataDir, { syncMaxBytes: 16384 });
  try {
    const token = await signup(base, 'carol');
    const many = Array.from({ length: 250 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `msg-${i}`,
    }));
    const put = await api(base, 'PUT', '/api/me/sync/chats', {
      token, body: { data: many, version: 0 },
    });
    assert.equal(put.status, 201);
    assert.equal(put.json.data.length, 200);
    assert.equal(put.json.data[0].content, 'msg-50');
    assert.equal(put.json.data.at(-1).content, 'msg-249');
    assert.equal(put.json.pruned, 50);

    // 1件が大きい履歴は413ではなく古い順に間引いて上限内に収める
    const big = Array.from({ length: 20 }, (_, i) => ({
      role: 'user', content: `${i}:` + 'あ'.repeat(500),
    }));
    const putBig = await api(base, 'PUT', '/api/me/sync/chats', {
      token, body: { data: big, version: put.json.version },
    });
    assert.equal(putBig.status, 200);
    assert.ok(putBig.json.pruned > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(putBig.json.data)) <= 16384);
    assert.equal(putBig.json.data.at(-1).content, big.at(-1).content);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Web UI配線: ログイン時pull・変更時push・ログアウトで消去', () => {
  const js = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  // ログイン時（refreshNotifySection経由）にpullする
  assert.match(js, /await pullChatSync\(\)/);
  assert.match(js, /api\('GET', '\/api\/me\/sync\/chats'\)/);
  assert.match(js, /api\('PUT', '\/api\/me\/sync\/chats'/);
  // 送信・回答確定（saveChatHistory）からデバウンスpushへつながる
  assert.match(js, /function saveChatHistory[\s\S]*?notifyChatChanged\(\)/);
  assert.match(js, /function notifyChatChanged\(\) \{[\s\S]*?setTimeout/);
  // サーバー取得分の反映ではpushし返さない
  assert.match(js, /applyingChatSync = true/);
  // ログアウトとサーバー切替でローカル履歴を消す
  assert.match(js, /function logout\(\) \{[\s\S]*?clearChatSyncLocal\(\)/);
  assert.match(js, /function resetServerScopedState\(\) \{[\s\S]*?clearChatSyncLocal\(\)/);
  assert.match(js, /localStorage\.removeItem\('kinomi\.chatHistory'\)/);
  assert.match(js, /localStorage\.removeItem\('kinomi\.chatSyncMeta'\)/);
  // 競合は新しい方を採用する
  assert.match(js, /チャット履歴の競合: ローカルの新しい方を採用/);
  assert.match(js, /チャット履歴の競合: サーバーの新しい方を採用/);
});
