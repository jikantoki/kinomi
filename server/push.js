// Kinomi Web Push 送信 (v0.18)
// 依存なし (Node標準cryptoのみ)。
// - VAPID (RFC 8292): ES256 JWT署名を実装
// - ペイロード暗号化 (RFC 8291 / RFC 8188 aes128gcm): ECDH P-256 + HKDF + AES-128-GCM を実装
//
// 鍵が未設定の場合は黙って成功扱いにせず、code='vapid_not_configured' の
// PushError を投げる (呼び出し側で「未設定」として明示すること)。
//
// 必要な環境変数:
//   VAPID_PUBLIC_KEY   base64url の非圧縮P-256公開鍵 (65バイト、先頭0x04)
//   VAPID_PRIVATE_KEY  base64url のP-256秘密鍵 (32バイト)
//   VAPID_SUBJECT      mailto: か https: の連絡先 (省略時 mailto:kinomi@localhost)

import crypto from 'node:crypto';

export class PushError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'PushError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function base64UrlDecode(str) {
  return Buffer.from(String(str), 'base64url');
}

// VAPID鍵ペアを生成する (管理者が一度だけ実行して環境変数へ入れる想定)
export function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: base64UrlEncode(ecdh.getPublicKey(null, 'uncompressed')),
    privateKey: base64UrlEncode(ecdh.getPrivateKey()),
  };
}

export function vapidFromEnv(env = process.env) {
  return {
    publicKey: env.VAPID_PUBLIC_KEY || '',
    privateKey: env.VAPID_PRIVATE_KEY || '',
    subject: env.VAPID_SUBJECT || 'mailto:kinomi@localhost',
  };
}

export function isVapidConfigured(vapid) {
  return Boolean(vapid && vapid.publicKey && vapid.privateKey);
}

function parseVapidKeys(vapid) {
  if (!isVapidConfigured(vapid)) {
    throw new PushError(
      'vapid_not_configured',
      'VAPID鍵が未設定です (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY を設定してください)。プッシュ通知は送信されていません',
    );
  }
  const publicKey = base64UrlDecode(vapid.publicKey);
  const privateKey = base64UrlDecode(vapid.privateKey);
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new PushError('vapid_invalid', 'VAPID_PUBLIC_KEY は65バイトの非圧縮P-256公開鍵 (base64url) で指定してください');
  }
  if (privateKey.length !== 32) {
    throw new PushError('vapid_invalid', 'VAPID_PRIVATE_KEY は32バイトのP-256秘密鍵 (base64url) で指定してください');
  }
  return { publicKey, privateKey, subject: vapid.subject || 'mailto:kinomi@localhost' };
}

// VAPID用JWT (ES256) を作る。audience は購読endpointのオリジン。
export function createVapidJwt({ audience, vapid, expiresInSeconds = 12 * 60 * 60, now = Date.now() }) {
  const { publicKey, privateKey, subject } = parseVapidKeys(vapid);
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = {
    aud: audience,
    exp: Math.floor(now / 1000) + expiresInSeconds,
    sub: subject,
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const keyObject = crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: base64UrlEncode(privateKey),
      x: base64UrlEncode(publicKey.subarray(1, 33)),
      y: base64UrlEncode(publicKey.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: keyObject,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

// ---- HKDF (RFC 5869, SHA-256) ----
function hkdfExtract(salt, ikm) {
  return crypto.createHmac('sha256', salt).update(ikm).digest();
}
function hkdfExpand(prk, info, length) {
  const out = [];
  let t = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    t = crypto.createHmac('sha256', prk)
      .update(Buffer.concat([t, info, Buffer.from([counter])]))
      .digest();
    out.push(t);
    total += t.length;
    counter += 1;
  }
  return Buffer.concat(out).subarray(0, length);
}

// RFC 8291 aes128gcm でペイロードを暗号化する。
// subscription.keys: { p256dh: base64url公開鍵, auth: base64url認証シークレット }
export function encryptPushPayload(subscription, payload) {
  const uaPublic = base64UrlDecode(subscription?.keys?.p256dh || '');
  const authSecret = base64UrlDecode(subscription?.keys?.auth || '');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new PushError('invalid_subscription', '購読の keys.p256dh が不正です (65バイト非圧縮P-256公開鍵)');
  }
  if (authSecret.length < 16) {
    throw new PushError('invalid_subscription', '購読の keys.auth が不正です (16バイト以上)');
  }
  const plaintext = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(null, 'uncompressed');
  const sharedSecret = ecdh.computeSecret(uaPublic);

  // RFC 8291 §3.3: IKM導出
  const prkKey = hkdfExtract(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic,
  ]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);

  // RFC 8188: salt + CEK/nonce導出
  const salt = crypto.randomBytes(16);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  // 単一レコード: 平文 + 区切り0x02 (最終レコード)
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, recordSize, Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, ciphertext]);
}

// 購読1件へ送信する。
// 戻り値: { ok, status, gone? } — 404/410 は購読失効 (gone:true、削除推奨)。
// 鍵未設定・購読不正・ネットワーク失敗は PushError を投げる (成功扱いにしない)。
export async function sendPushNotification(subscription, payload, {
  vapid,
  fetchImpl = fetch,
  ttlSeconds = 24 * 60 * 60,
  urgency = 'normal',
} = {}) {
  if (!subscription?.endpoint) {
    throw new PushError('invalid_subscription', '購読endpointがありません');
  }
  let audience;
  try {
    audience = new URL(subscription.endpoint).origin;
  } catch {
    throw new PushError('invalid_subscription', `購読endpointがURLとして不正です: ${subscription.endpoint}`);
  }
  const jwt = createVapidJwt({ audience, vapid }); // 未設定ならここで明示的に失敗
  const body = encryptPushPayload(
    subscription,
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  );
  let res;
  try {
    res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(ttlSeconds),
        urgency,
      },
      body,
    });
  } catch (err) {
    throw new PushError('push_network_error', `プッシュ送信に失敗しました: ${err.message}`, { cause: err });
  }
  if (res.status === 404 || res.status === 410) {
    return { ok: false, status: res.status, gone: true };
  }
  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status };
  }
  const detail = await res.text().catch(() => '');
  return { ok: false, status: res.status, error: detail.slice(0, 200) };
}

// 複数購読へ送信し、結果を購読ごとに返す。1件の失敗で全体を止めないが、
// 失敗は結果に明示する (黙って成功扱いにしない)。
export async function sendPushToSubscriptions(subscriptions, payload, options = {}) {
  const results = [];
  for (const sub of subscriptions) {
    try {
      const r = await sendPushNotification(sub, payload, options);
      results.push({ endpoint: sub.endpoint, ...r });
    } catch (err) {
      results.push({
        endpoint: sub.endpoint,
        ok: false,
        code: err.code || 'push_error',
        error: err.message,
      });
    }
  }
  return results;
}
