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
let aliceToken;
let bobToken;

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

const skill = (name) => ({
  type: 'skill', name, description: '説明',
  content: { prompt: '丁寧にレビューして', tools: ['read_file'] },
});
const pipeline = (name) => ({
  type: 'pipeline', name,
  content: { steps: [{ instruction: '調査して' }, { macroName: 'build' }, { skillName: 'review' }] },
});
const macro = (name) => ({
  type: 'macro', name,
  content: {
    params: [{ name: 'target', default: 'app' }],
    steps: [{ type: 'command', command: 'npm run build {{target}}' }, { type: 'wait', ms: 100 }],
  },
});

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-library-test-'));
  // 件数上限はテスト用に小さくする（既定200）
  server = createServer({ dataDir, allowSignup: true, libraryMaxPerUser: 5 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const owner = await api('POST', '/api/signup', { body: { username: 'owner', password: 'password-123' } });
  assert.equal(owner.json.user.role, 'admin');
  adminToken = owner.json.token;
  adminId = owner.json.user.id;
  aliceToken = (await api('POST', '/api/signup', { body: { username: 'alice', password: 'password-123' } })).json.token;
  bobToken = (await api('POST', '/api/signup', { body: { username: 'bob', password: 'password-123' } })).json.token;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('CRUD: skill/pipeline/macro の登録・一覧・type絞り込み・更新・削除', async () => {
  const s = await api('POST', '/api/library', { token: aliceToken, body: skill('review') });
  assert.equal(s.status, 201);
  assert.equal(s.json.item.type, 'skill');
  assert.equal(s.json.item.content.prompt, '丁寧にレビューして');
  assert.ok(s.json.item.size > 0);

  assert.equal((await api('POST', '/api/library', { token: aliceToken, body: pipeline('release') })).status, 201);
  const m = await api('POST', '/api/library', { token: aliceToken, body: macro('build') });
  assert.equal(m.status, 201);

  const all = await api('GET', '/api/library', { token: aliceToken });
  assert.equal(all.json.library.length, 3);
  const onlyMacro = await api('GET', '/api/library?type=macro', { token: aliceToken });
  assert.equal(onlyMacro.json.library.length, 1);
  assert.equal(onlyMacro.json.library[0].name, 'build');
  assert.equal((await api('GET', '/api/library?type=nope', { token: aliceToken })).status, 400);

  const updated = await api('PUT', `/api/library/${m.json.item.id}`, {
    token: aliceToken,
    body: { description: '更新後', content: { params: [], steps: [{ type: 'command', command: 'make' }] } },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.item.description, '更新後');
  assert.equal(updated.json.item.name, 'build'); // 未指定項目は維持
  assert.ok(updated.json.item.updatedAt >= m.json.item.updatedAt);

  assert.equal((await api('DELETE', `/api/library/${s.json.item.id}`, { token: aliceToken })).status, 200);
  assert.equal((await api('GET', '/api/library', { token: aliceToken })).json.library.length, 2);
  // 削除済みは404
  assert.equal((await api('DELETE', `/api/library/${s.json.item.id}`, { token: aliceToken })).status, 404);
});

test('ユーザー分離: 他人の項目は見えず、更新も削除もできない（404）', async () => {
  const mine = await api('POST', '/api/library', { token: bobToken, body: skill('bob-skill') });
  assert.equal(mine.status, 201);
  const id = mine.json.item.id;

  const aliceList = await api('GET', '/api/library', { token: aliceToken });
  assert.ok(!aliceList.json.library.some((i) => i.id === id));
  assert.equal((await api('PUT', `/api/library/${id}`, { token: aliceToken, body: { description: 'x' } })).status, 404);
  assert.equal((await api('DELETE', `/api/library/${id}`, { token: aliceToken })).status, 404);
  // 未認証は401
  assert.equal((await api('GET', '/api/library')).status, 401);
  assert.equal((await api('POST', '/api/library', { body: skill('x') })).status, 401);
});

test('同type同名は409、typeが違えば同名可、別ユーザーなら同名可', async () => {
  assert.equal((await api('POST', '/api/library', { token: aliceToken, body: macro('build') })).status, 409);
  assert.equal((await api('POST', '/api/library', { token: aliceToken, body: skill('build') })).status, 201);
  assert.equal((await api('POST', '/api/library', { token: bobToken, body: macro('build') })).status, 201);
  // 更新で既存名に寄せるのも409
  const list = await api('GET', '/api/library?type=skill', { token: aliceToken });
  const target = list.json.library.find((i) => i.name === 'build');
  const renamed = await api('POST', '/api/library', { token: aliceToken, body: skill('another') });
  assert.equal(renamed.status, 201);
  assert.equal((await api('PUT', `/api/library/${renamed.json.item.id}`, {
    token: aliceToken, body: { name: 'build' },
  })).status, 409);
  assert.ok(target);
});

test('検証エラー: type/名前/contentの基本形', async () => {
  const bad = [
    { name: 'x', content: { prompt: 'p' } }, // typeなし
    { type: 'unknown', name: 'x', content: {} },
    { type: 'skill', content: { prompt: 'p' } }, // 名前なし
    { type: 'skill', name: '  ', content: { prompt: 'p' } },
    { type: 'skill', name: 'x' }, // contentなし
    { type: 'skill', name: 'x', content: '文字列' },
    { type: 'skill', name: 'x', content: {} }, // promptなし
    { type: 'skill', name: 'x', content: { prompt: 'p', tools: 'read_file' } },
    { type: 'pipeline', name: 'x', content: {} }, // stepsなし
    { type: 'pipeline', name: 'x', content: { steps: [] } },
    { type: 'pipeline', name: 'x', content: { steps: [{ foo: 1 }] } },
    { type: 'macro', name: 'x', content: { params: [] } }, // stepsなし
    { type: 'macro', name: 'x', content: { steps: [{ type: 'explode' }] } },
    { type: 'macro', name: 'x', content: { params: {}, steps: [{ type: 'wait', ms: 1 }] } },
  ];
  for (const body of bad) {
    const res = await api('POST', '/api/library', { token: bobToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});

test('サイズ上限64KBと件数上限', async () => {
  const big = {
    type: 'skill', name: 'big',
    content: { prompt: 'あ'.repeat(30_000) }, // UTF-8で約90KB
  };
  const res = await api('POST', '/api/library', { token: bobToken, body: big });
  assert.equal(res.status, 413);
  assert.equal(res.json.code, 'library_too_large');

  // aliceを上限5件まで埋めると、追加は413
  const list = await api('GET', '/api/library', { token: aliceToken });
  for (let i = list.json.library.length; i < 5; i += 1) {
    assert.equal((await api('POST', '/api/library', { token: aliceToken, body: skill(`fill-${i}`) })).status, 201);
  }
  assert.equal((await api('GET', '/api/library', { token: aliceToken })).json.library.length, 5);
  const over = await api('POST', '/api/library', { token: aliceToken, body: skill('overflow') });
  assert.equal(over.status, 413);
  assert.equal(over.json.code, 'library_quota_exceeded');
});

test('adminは全ユーザーのライブラリを閲覧・削除できる。normalは不可', async () => {
  const all = await api('GET', '/api/admin/library', { token: adminToken });
  assert.equal(all.status, 200);
  const owners = new Set(all.json.library.map((i) => i.ownerUsername));
  assert.ok(owners.has('alice') && owners.has('bob'));

  const onlyBob = await api('GET', '/api/admin/library?type=macro', { token: adminToken });
  assert.ok(onlyBob.json.library.every((i) => i.type === 'macro'));

  // normalはadmin APIに入れない
  assert.equal((await api('GET', '/api/admin/library', { token: aliceToken })).status, 403);
  const bobItem = all.json.library.find((i) => i.ownerUsername === 'bob');
  assert.equal((await api('DELETE', `/api/admin/library/${bobItem.id}`, { token: aliceToken })).status, 403);

  // adminが他人の項目を削除できる
  assert.equal((await api('DELETE', `/api/admin/library/${bobItem.id}`, { token: adminToken })).status, 200);
  const bobList = await api('GET', '/api/library', { token: bobToken });
  assert.ok(!bobList.json.library.some((i) => i.id === bobItem.id));
  assert.equal((await api('DELETE', `/api/admin/library/${bobItem.id}`, { token: adminToken })).status, 404);
  assert.ok(adminId);
});
