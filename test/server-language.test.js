import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.js';

let server;
let base;
let dataDir;
let userAToken;
let userBToken;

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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-language-test-'));
  server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const a = await api('POST', '/api/signup', {
    body: { username: 'lang-a', password: 'password-123' },
  });
  userAToken = a.json.token;
  const b = await api('POST', '/api/signup', {
    body: { username: 'lang-b', password: 'password-123' },
  });
  userBToken = b.json.token;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('既定値はja、未認証は401', async () => {
  const res = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(res.status, 200);
  assert.equal(res.json.language, 'ja');

  const unauth = await api('GET', '/api/me/language');
  assert.equal(unauth.status, 401);
});

test('保存・取得でき、全選択肢が使える', async () => {
  for (const language of ['en', 'zh', 'ko', 'auto', 'ja']) {
    const put = await api('PUT', '/api/me/language', {
      token: userAToken, body: { language },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.language, language);
    const get = await api('GET', '/api/me/language', { token: userAToken });
    assert.equal(get.json.language, language);
  }
});

test('検証エラーは400で、保存値は変わらない', async () => {
  await api('PUT', '/api/me/language', { token: userAToken, body: { language: 'en' } });
  for (const body of [{ language: 'fr' }, { language: '' }, { language: 123 }, {}, null]) {
    const res = await api('PUT', '/api/me/language', { token: userAToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const get = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(get.json.language, 'en');
});

test('ユーザー分離: 他ユーザーの設定に影響しない', async () => {
  await api('PUT', '/api/me/language', { token: userAToken, body: { language: 'ko' } });
  const b = await api('GET', '/api/me/language', { token: userBToken });
  assert.equal(b.json.language, 'ja');

  await api('PUT', '/api/me/language', { token: userBToken, body: { language: 'zh' } });
  const a = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(a.json.language, 'ko');
});
