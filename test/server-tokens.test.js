import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, tokenWeekInfo } from '../server/server.js';
import {
  tokenUsageSummary, tokenLimitFormToPayload, sortUsersByTokenUsage,
} from '../web/admin.js';

let server;
let base;
let dataDir;
let adminToken;
let adminId;
let userToken;
let userId;
let deviceToken;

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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-tokens-test-'));
  server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const a = await api('POST', '/api/signup', {
    body: { username: 'token-admin', password: 'password-123' },
  });
  adminToken = a.json.token;
  adminId = a.json.user.id;
  assert.equal(a.json.user.role, 'admin');
  const b = await api('POST', '/api/signup', {
    body: { username: 'token-user', password: 'password-123' },
  });
  userToken = b.json.token;
  userId = b.json.user.id;
  const dev = await api('POST', '/api/devices', {
    token: userToken, body: { name: 'exec', role: 'execution' },
  });
  deviceToken = dev.json.deviceToken;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('週キー: 月曜00:00 UTC開始のISO週', () => {
  // 2026-12-25 は金曜。その週の月曜は 2026-12-21、ISO週は W52
  const fri = tokenWeekInfo(new Date('2026-12-25T09:00:00Z'));
  assert.equal(fri.week, '2026-W52');
  assert.equal(new Date(fri.weekStart).toISOString(), '2026-12-21T00:00:00.000Z');
  // 日曜は同じ週、翌月曜で切り替わる
  assert.equal(tokenWeekInfo(new Date('2026-12-27T23:59:59Z')).week, '2026-W52');
  assert.equal(tokenWeekInfo(new Date('2026-12-28T00:00:00Z')).week, '2026-W53');
  // 年始: 2027-01-01(金) は 2026-W53、2027-01-04(月) から 2027-W01
  assert.equal(tokenWeekInfo(new Date('2027-01-01T00:00:00Z')).week, '2026-W53');
  assert.equal(tokenWeekInfo(new Date('2027-01-04T00:00:00Z')).week, '2027-W01');
});

test('既定は無制限。記録・集計できる（デバイストークンでも可）', async () => {
  const beforeUsage = await api('GET', '/api/me/token-usage', { token: userToken });
  assert.equal(beforeUsage.status, 200);
  assert.equal(beforeUsage.json.limit, null);
  assert.equal(beforeUsage.json.remaining, null);
  assert.equal(beforeUsage.json.exceeded, false);
  assert.equal(beforeUsage.json.used.totalTokens, 0);
  assert.match(beforeUsage.json.week, /^\d{4}-W\d{2}$/);

  const r1 = await api('POST', '/api/usage/tokens', {
    token: userToken, body: { promptTokens: 100, completionTokens: 50, model: 'gemma' },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.json.used.totalTokens, 150);
  assert.equal(r1.json.used.requests, 1);
  assert.equal(r1.json.limit, null);
  assert.equal(r1.json.remaining, null);

  const r2 = await api('POST', '/api/usage/tokens', {
    token: deviceToken, body: { promptTokens: 10, completionTokens: 5 },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.json.used.promptTokens, 110);
  assert.equal(r2.json.used.completionTokens, 55);
  assert.equal(r2.json.used.totalTokens, 165);
  assert.equal(r2.json.used.requests, 2);

  const me = await api('GET', '/api/me/token-usage', { token: userToken });
  assert.equal(me.json.used.totalTokens, 165);
  assert.equal(me.json.history.length, 1);
  assert.equal(me.json.history[0].week, me.json.week);
  assert.equal(me.json.history[0].used.totalTokens, 165);
});

test('検証エラーと未認証', async () => {
  assert.equal((await api('POST', '/api/usage/tokens', {
    body: { promptTokens: 1 },
  })).status, 401);
  assert.equal((await api('GET', '/api/me/token-usage')).status, 401);
  for (const body of [
    { promptTokens: -1 }, { completionTokens: 1.5 }, { promptTokens: '10' },
  ]) {
    const res = await api('POST', '/api/usage/tokens', { token: userToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const me = await api('GET', '/api/me/token-usage', { token: userToken });
  assert.equal(me.json.used.totalTokens, 165); // 増えていない
});

test('adminが上限を設定でき、残り・超過が判定される。超過しても記録は拒否されない', async () => {
  const put = await api('PUT', `/api/admin/users/${userId}/token-limit`, {
    token: adminToken, body: { weeklyTokenLimit: 200 },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.limit, 200);
  assert.equal(put.json.remaining, 35);
  assert.equal(put.json.exceeded, false);

  const r = await api('POST', '/api/usage/tokens', {
    token: userToken, body: { promptTokens: 100, completionTokens: 0 },
  });
  assert.equal(r.status, 201); // 超過でも記録される
  assert.equal(r.json.used.totalTokens, 265);
  assert.equal(r.json.remaining, 0);
  assert.equal(r.json.exceeded, true);

  // nullで無制限に戻る
  const clear = await api('PUT', `/api/admin/users/${userId}/token-limit`, {
    token: adminToken, body: { weeklyTokenLimit: null },
  });
  assert.equal(clear.status, 200);
  assert.equal(clear.json.limit, null);
  assert.equal(clear.json.remaining, null);
  assert.equal(clear.json.exceeded, false);

  // 検証エラー
  for (const body of [{ weeklyTokenLimit: -1 }, { weeklyTokenLimit: 1.5 }, {}]) {
    const res = await api('PUT', `/api/admin/users/${userId}/token-limit`, {
      token: adminToken, body,
    });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const notFound = await api('PUT', '/api/admin/users/nope/token-limit', {
    token: adminToken, body: { weeklyTokenLimit: 10 },
  });
  assert.equal(notFound.status, 404);
});

test('normalは上限設定・admin一覧・合計にアクセスできない。ユーザー分離', async () => {
  assert.equal((await api('PUT', `/api/admin/users/${userId}/token-limit`, {
    token: userToken, body: { weeklyTokenLimit: 999999 },
  })).status, 403);
  assert.equal((await api('GET', '/api/admin/users', { token: userToken })).status, 403);
  assert.equal((await api('GET', '/api/admin/token-usage', { token: userToken })).status, 403);
  assert.equal((await api('GET', '/api/admin/token-usage')).status, 401);

  // admin自身の使用量は user の分と混ざらない
  await api('POST', '/api/usage/tokens', {
    token: adminToken, body: { promptTokens: 7, completionTokens: 3 },
  });
  const adminMe = await api('GET', '/api/me/token-usage', { token: adminToken });
  assert.equal(adminMe.json.used.totalTokens, 10);
  const userMe = await api('GET', '/api/me/token-usage', { token: userToken });
  assert.equal(userMe.json.used.totalTokens, 265);
});

test('adminユーザー一覧に今週使用量と上限が含まれる', async () => {
  await api('PUT', `/api/admin/users/${adminId}/token-limit`, {
    token: adminToken, body: { weeklyTokenLimit: 1000 },
  });
  const res = await api('GET', '/api/admin/users', { token: adminToken });
  assert.equal(res.status, 200);
  const admin = res.json.users.find((u) => u.id === adminId);
  const user = res.json.users.find((u) => u.id === userId);
  assert.equal(admin.weeklyTokenLimit, 1000);
  assert.equal(admin.tokenUsage.used.totalTokens, 10);
  assert.equal(admin.tokenUsage.remaining, 990);
  assert.equal(user.weeklyTokenLimit, null);
  assert.equal(user.tokenUsage.used.totalTokens, 265);
  assert.equal(user.tokenUsage.remaining, null);
});

test('admin合計: 今週合計・週別履歴合計・ユーザー別内訳（ランキング順）', async () => {
  const res = await api('GET', '/api/admin/token-usage', { token: adminToken });
  assert.equal(res.status, 200);
  assert.match(res.json.week, /^\d{4}-W\d{2}$/);
  assert.equal(res.json.total.totalTokens, 275);
  assert.equal(res.json.total.promptTokens, 217);
  assert.equal(res.json.total.completionTokens, 58);
  assert.equal(res.json.total.requests, 4);
  assert.equal(res.json.history.length, 1);
  assert.equal(res.json.history[0].week, res.json.week);
  assert.equal(res.json.history[0].used.totalTokens, 275);
  // ユーザー別内訳は使用量の多い順
  assert.equal(res.json.users[0].username, 'token-user');
  assert.equal(res.json.users[0].used.totalTokens, 265);
  assert.equal(res.json.users[0].weeklyTokenLimit, null);
  assert.equal(res.json.users[1].username, 'token-admin');
  assert.equal(res.json.users[1].used.totalTokens, 10);
  assert.equal(res.json.users[1].weeklyTokenLimit, 1000);
  assert.equal(res.json.users[1].remaining, 990);
});

test('Web UI純粋ロジック: 表示・上限フォーム・ランキング', () => {
  const unlimited = tokenUsageSummary({
    week: '2026-W52', used: { totalTokens: 1234, promptTokens: 1000, completionTokens: 234, requests: 3 },
    limit: null, remaining: null, exceeded: false,
  });
  assert.equal(unlimited.unlimited, true);
  assert.match(unlimited.label, /無制限/);

  const limited = tokenUsageSummary({
    used: { totalTokens: 150 }, limit: 200, remaining: 50, exceeded: false,
  });
  assert.equal(limited.percent, 75);
  assert.equal(limited.remaining, 50);

  assert.deepEqual(tokenLimitFormToPayload({ unlimited: true, value: '5' }),
    { weeklyTokenLimit: null });
  assert.deepEqual(tokenLimitFormToPayload({ unlimited: false, value: '5000' }),
    { weeklyTokenLimit: 5000 });
  assert.throws(() => tokenLimitFormToPayload({ unlimited: false, value: '' }));
  assert.throws(() => tokenLimitFormToPayload({ unlimited: false, value: '-1' }));

  const ranked = sortUsersByTokenUsage([
    { username: 'b', used: { totalTokens: 10 } },
    { username: 'a', tokenUsage: { used: { totalTokens: 99 } } },
  ]);
  assert.deepEqual(ranked.map((u) => u.username), ['a', 'b']);
});
