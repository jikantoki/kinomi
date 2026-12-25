import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.js';

let server;
let base;
let port;
let dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-static-test-'));
  server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// fetch は URL のドットセグメントを正規化してしまうため、
// トラバーサル確認は生パスで送る
function rawGet(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET' },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('/ は紹介ページを配信し、canonical は公開URLの絶対URL', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const body = await res.text();
  assert.match(body, /自宅で動くAIエージェント/);
  assert.match(body, /<link rel="canonical" href="https:\/\/kinomi\.enoki\.xyz\/">/);
  assert.match(body, /<meta property="og:url" content="https:\/\/kinomi\.enoki\.xyz\/">/);
  assert.match(body, /"url": "https:\/\/kinomi\.enoki\.xyz\/"/);
});

test('/app.html と静的アセット (js/css) を配信する', async () => {
  const app = await fetch(`${base}/app.html`);
  assert.equal(app.status, 200);
  assert.match(app.headers.get('content-type'), /text\/html/);
  assert.equal(app.headers.get('cache-control'), 'no-cache');
  await app.text();

  const css = await fetch(`${base}/landing.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  assert.match(css.headers.get('cache-control'), /max-age=\d+/);
  await css.text();

  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  await js.text();
});

test('/robots.txt と /sitemap.xml は絶対URL', async () => {
  const robots = await fetch(`${base}/robots.txt`);
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /text\/plain/);
  assert.match(await robots.text(), /Sitemap: https:\/\/kinomi\.enoki\.xyz\/sitemap\.xml/);

  const sitemap = await fetch(`${base}/sitemap.xml`);
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /xml/);
  const body = await sitemap.text();
  assert.match(body, /<loc>https:\/\/kinomi\.enoki\.xyz\/<\/loc>/);
  assert.match(body, /<loc>https:\/\/kinomi\.enoki\.xyz\/app\.html<\/loc>/);
});

test('HEAD と ETag (304) が効く', async () => {
  const head = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const etag = head.headers.get('etag');
  assert.ok(etag);

  const cached = await fetch(`${base}/`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  await cached.text();
});

test('存在しないページは404', async () => {
  const res = await fetch(`${base}/no-such-page.html`);
  assert.equal(res.status, 404);
  await res.text();
});

test('パストラバーサルで web/ の外は読めない', async () => {
  const attempts = [
    '/../server/server.js',
    '/..%2fserver%2fserver.js',
    '/%2e%2e%2fserver%2fserver.js',
    '/..%2f..%2fetc%2fpasswd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/....//....//etc/passwd',
  ];
  for (const rawPath of attempts) {
    const res = await rawGet(rawPath);
    assert.notEqual(res.status, 200, `${rawPath} が配信されてしまった`);
    assert.ok([400, 403, 404].includes(res.status), `${rawPath} -> ${res.status}`);
    assert.doesNotMatch(res.body, /createServer|root:/);
  }
});

test('APIとhealthzは静的配信に邪魔されない', async () => {
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const signup = await fetch(`${base}/api/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'static-user', password: 'password-123' }),
  });
  assert.equal(signup.status, 201);
  const { token } = await signup.json();

  const me = await fetch(`${base}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.username, 'static-user');

  // 未知のAPIパスはJSONの404のまま (静的配信に落ちない)
  const unknown = await fetch(`${base}/api/no-such-endpoint`);
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get('content-type'), /application\/json/);
  await unknown.text();

  // 認証必須APIは未認証で401のまま
  const unauth = await fetch(`${base}/api/me`);
  assert.equal(unauth.status, 401);
  await unauth.text();
});

test('SERVE_WEB=false (serveWeb:false) で静的配信だけ無効化できる', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-static-off-'));
  const off = createServer({ dataDir: dir, serveWeb: false });
  await new Promise((resolve) => off.listen(0, '127.0.0.1', resolve));
  try {
    const offBase = `http://127.0.0.1:${off.address().port}`;
    const root = await fetch(`${offBase}/`);
    assert.equal(root.status, 404);
    await root.text();

    const health = await fetch(`${offBase}/healthz`);
    assert.equal(health.status, 200);
    await health.text();
  } finally {
    await new Promise((resolve) => off.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
