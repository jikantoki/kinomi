import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createServer } from '../server/server.js';
import {
  generateVapidKeys, createVapidJwt, encryptPushPayload,
  sendPushNotification, PushError,
} from '../server/push.js';

let server;
let base;
let dataDir;
let adminToken;
let normalToken;
let pushRequests = [];

// UA側の購読キーを作る (ブラウザのPushSubscription相当)
function makeSubscription(endpoint = 'https://push.example.com/sub/abc') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    ecdh,
    subscription: {
      endpoint,
      keys: {
        p256dh: ecdh.getPublicKey(null, 'uncompressed').toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
      },
    },
  };
}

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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-push-test-'));
  server = createServer({
    dataDir,
    allowSignup: true,
    // VAPID未設定で開始 (admin画面から生成する流れを検証)
    vapidPublicKey: '',
    vapidPrivateKey: '',
    pushFetchImpl: async (url, opts) => {
      pushRequests.push({ url, opts });
      return { status: 201, text: async () => '' };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const admin = await api('POST', '/api/signup', {
    body: { username: 'admin1', password: 'password-123' },
  });
  adminToken = admin.json.token;
  const normal = await api('POST', '/api/signup', {
    body: { username: 'normal1', password: 'password-123' },
  });
  normalToken = normal.json.token;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('VAPID未設定: 公開鍵取得は503、テスト送信は理由付きで失敗', async () => {
  const key = await api('GET', '/api/push/vapid-public-key', { token: adminToken });
  assert.equal(key.status, 503);
  assert.equal(key.json.code, 'vapid_not_configured');

  const unauth = await api('GET', '/api/push/vapid-public-key');
  assert.equal(unauth.status, 401);

  const testSend = await api('POST', '/api/admin/push/test', { token: adminToken, body: {} });
  assert.equal(testSend.status, 503);
  assert.equal(testSend.json.code, 'vapid_not_configured');

  // normalはadmin用APIに入れない
  const forbidden = await api('POST', '/api/admin/push/generate-vapid', { token: normalToken, body: {} });
  assert.equal(forbidden.status, 403);
});

test('購読CRUD・重複除去・ユーザー分離', async () => {
  const { subscription } = makeSubscription();
  const created = await api('POST', '/api/push/subscriptions', {
    token: adminToken, body: subscription,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.deduplicated, false);
  // endpoint全体は返さない
  assert.ok(!JSON.stringify(created.json).includes(subscription.endpoint));

  const again = await api('POST', '/api/push/subscriptions', {
    token: adminToken, body: subscription,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.deduplicated, true);

  const mine = await api('GET', '/api/push/subscriptions', { token: adminToken });
  assert.equal(mine.json.subscriptions.length, 1);
  assert.equal(mine.json.vapidConfigured, false);

  // 他ユーザーには見えず、削除もできない
  const others = await api('GET', '/api/push/subscriptions', { token: normalToken });
  assert.equal(others.json.subscriptions.length, 0);
  const delOther = await api('DELETE',
    `/api/push/subscriptions?endpoint=${encodeURIComponent(subscription.endpoint)}`,
    { token: normalToken });
  assert.equal(delOther.status, 404);

  // 不正な購読は400
  const bad = await api('POST', '/api/push/subscriptions', {
    token: adminToken,
    body: { endpoint: 'http://evil.example.com/x', keys: subscription.keys },
  });
  assert.equal(bad.status, 400);
  const badKeys = await api('POST', '/api/push/subscriptions', {
    token: adminToken,
    body: { endpoint: 'https://push.example.com/y', keys: { p256dh: 'AA', auth: 'AA' } },
  });
  assert.equal(badKeys.status, 400);
});

test('通知設定の保存・検証', async () => {
  const initial = await api('GET', '/api/me/notify-settings', { token: normalToken });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json.settings, {
    push: true, email: false, webhook: true, alarm: true, emailAddress: '',
  });

  const saved = await api('PUT', '/api/me/notify-settings', {
    token: normalToken,
    body: { email: true, emailAddress: 'me@example.com', alarm: false },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.settings.email, true);
  assert.equal(saved.json.settings.alarm, false);
  assert.equal(saved.json.settings.push, true); // 未指定は維持

  // メール有効なのにアドレス無し/不正は400
  const noAddr = await api('PUT', '/api/me/notify-settings', {
    token: adminToken, body: { email: true },
  });
  assert.equal(noAddr.status, 400);
  const badAddr = await api('PUT', '/api/me/notify-settings', {
    token: adminToken, body: { emailAddress: 'not-an-email' },
  });
  assert.equal(badAddr.status, 400);
  const badType = await api('PUT', '/api/me/notify-settings', {
    token: adminToken, body: { push: 'yes' },
  });
  assert.equal(badType.status, 400);

  // ユーザー分離: admin側は初期値のまま
  const adminSettings = await api('GET', '/api/me/notify-settings', { token: adminToken });
  assert.equal(adminSettings.json.settings.email, false);
});

test('admin鍵生成 → 公開鍵取得・設定に秘密鍵が漏れない → テスト送信', async () => {
  const gen = await api('POST', '/api/admin/push/generate-vapid', {
    token: adminToken, body: { subject: 'mailto:admin@example.com' },
  });
  assert.equal(gen.status, 201);
  assert.ok(gen.json.publicKey);
  assert.equal(gen.json.replaced, false);
  assert.equal(gen.json.settings.hasVapidPrivateKey, true);
  assert.equal(gen.json.settings.vapidConfigured, true);
  assert.ok(!('vapidPrivateKey' in gen.json.settings));

  const settings = await api('GET', '/api/admin/settings', { token: adminToken });
  assert.equal(settings.json.settings.vapidPublicKey, gen.json.publicKey);
  assert.equal(settings.json.settings.vapidSubject, 'mailto:admin@example.com');
  assert.ok(!JSON.stringify(settings.json).includes('"vapidPrivateKey":"'));

  const key = await api('GET', '/api/push/vapid-public-key', { token: normalToken });
  assert.equal(key.status, 200);
  assert.equal(key.json.publicKey, gen.json.publicKey);

  // adminは購読済みなのでテスト送信できる (fetchはモック)
  pushRequests = [];
  const sent = await api('POST', '/api/admin/push/test', { token: adminToken, body: {} });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.sent, 1);
  assert.equal(pushRequests.length, 1);
  assert.match(pushRequests[0].opts.headers.authorization, /^vapid t=.+, k=.+/);
  assert.equal(pushRequests[0].opts.headers['content-encoding'], 'aes128gcm');

  // 未購読ユーザー (normal) のadminテストは対象外だが、notify経由では送られない
  const notify = await api('POST', '/api/notify', {
    token: adminToken, body: { type: 'task-completed', payload: { summary: '完了' } },
  });
  assert.equal(notify.status, 201);
  assert.equal(notify.json.push.sent, 1);
});

test('admin設定でVAPID手入力: 秘密鍵は空欄で維持、nullで削除', async () => {
  const keys = generateVapidKeys();
  const put = await api('PUT', '/api/admin/settings', {
    token: adminToken,
    body: {
      vapidPublicKey: keys.publicKey,
      vapidPrivateKey: keys.privateKey,
      vapidSubject: 'mailto:manual@example.com',
    },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.settings.vapidPublicKey, keys.publicKey);
  assert.equal(put.json.settings.hasVapidPrivateKey, true);

  const keep = await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { vapidPrivateKey: '' },
  });
  assert.equal(keep.json.settings.hasVapidPrivateKey, true);

  const cleared = await api('PUT', '/api/admin/settings', {
    token: adminToken, body: { vapidPrivateKey: null, vapidPublicKey: null },
  });
  assert.equal(cleared.json.settings.hasVapidPrivateKey, false);
  assert.equal(cleared.json.settings.vapidConfigured, false);
});

test('push.js: 鍵未設定は明示的に失敗する (成功扱いにしない)', async () => {
  const { subscription } = makeSubscription();
  await assert.rejects(
    sendPushNotification(subscription, 'hi', { vapid: { publicKey: '', privateKey: '' } }),
    (err) => err instanceof PushError && err.code === 'vapid_not_configured',
  );
});

test('push.js: VAPID JWT署名が検証できる', () => {
  const keys = generateVapidKeys();
  const jwt = createVapidJwt({
    audience: 'https://push.example.com',
    vapid: { ...keys, subject: 'mailto:a@example.com' },
  });
  const [h, p, sig] = jwt.split('.');
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(payload.aud, 'https://push.example.com');
  assert.equal(payload.sub, 'mailto:a@example.com');
  assert.ok(payload.exp > Math.floor(Date.now() / 1000));
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const keyObject = crypto.createPublicKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), {
    key: keyObject, dsaEncoding: 'ieee-p1363',
  }, Buffer.from(sig, 'base64url'));
  assert.equal(ok, true);
});

test('push.js: aes128gcm暗号化をUA側で復号できる (RFC 8291)', () => {
  const { ecdh, subscription } = makeSubscription();
  const body = encryptPushPayload(subscription, JSON.stringify({ title: 't', body: 'hello' }));

  // RFC 8188ヘッダ: salt(16) | rs(4) | idlen(1) | keyid
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const sharedSecret = ecdh.computeSecret(asPublic);
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url');
  const uaPublic = Buffer.from(subscription.keys.p256dh, 'base64url');
  const hkdf = (saltBuf, ikm, info, len) => {
    const prk = crypto.createHmac('sha256', saltBuf).update(ikm).digest();
    const out = [];
    let t = Buffer.alloc(0);
    let counter = 1;
    let total = 0;
    while (total < len) {
      t = crypto.createHmac('sha256', prk)
        .update(Buffer.concat([t, info, Buffer.from([counter])])).digest();
      out.push(t); total += t.length; counter += 1;
    }
    return Buffer.concat(out).subarray(0, len);
  };
  const ikm = hkdf(authSecret, sharedSecret,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const expand = (info, len) => {
    const out = [];
    let t = Buffer.alloc(0);
    let counter = 1;
    let total = 0;
    while (total < len) {
      t = crypto.createHmac('sha256', prk)
        .update(Buffer.concat([t, info, Buffer.from([counter])])).digest();
      out.push(t); total += t.length; counter += 1;
    }
    return Buffer.concat(out).subarray(0, len);
  };
  const cek = expand(Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  assert.equal(plain[plain.length - 1], 0x02); // 最終レコード区切り
  assert.deepEqual(
    JSON.parse(plain.subarray(0, plain.length - 1).toString()),
    { title: 't', body: 'hello' },
  );
});
