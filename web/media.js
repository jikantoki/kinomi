// Kinomi メディア（画像添付 / リモート画面確認）の純粋ロジック。
//
// ここには検証・base64変換・スクリーンショット応答の照合だけを置き、
// DOM操作とAPI呼び出しは app.js 側で行う。NodeテストからはESM importできる。
// ブラウザでは window.KinomiMedia としても公開する。
//
// 注意（重要）: サーバーの中継ペイロード上限は既定64KB
// （server/server.js の RELAY_MAX_PAYLOAD_BYTES）。
// base64化した画像やPNGスクリーンショットは、よほど小さいものでない限り
// この上限を超えて 413 payload_too_large になる。
// 実用にするにはサーバー側で RELAY_MAX_PAYLOAD_BYTES を引き上げること
// （例: RELAY_MAX_PAYLOAD_BYTES=10485760 で10MB）。
// クライアント側では送信前にサイズを見積もり、上限超過を明示エラーにする。

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 添付画像1枚の上限（5MB）
export const RELAY_PAYLOAD_LIMIT_BYTES = 64 * 1024; // サーバー既定の中継ペイロード上限
export const SCREENSHOT_TIMEOUT_MS = 30_000;
export const SCREENSHOT_AUTO_INTERVAL_MS = 10_000;

export const ACCEPTED_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

// ---- サイズ・検証 ----

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 添付候補ファイル1件の検証。
 * file: { name, type, size }（ブラウザの File でも可）
 * 戻り値: { ok, errors: string[] }
 */
export function validateImageFile(file, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const errors = [];
  if (!file) {
    return { ok: false, errors: ['ファイルがありません'] };
  }
  const name = file.name || '(名前なし)';
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
    errors.push(
      `「${name}」は対応していない形式です（${file.type || '不明'}）。` +
      `対応形式: ${ACCEPTED_IMAGE_TYPES.join(', ')}`);
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    errors.push(`「${name}」のサイズが不正です`);
  } else if (file.size > maxBytes) {
    errors.push(
      `「${name}」は ${formatBytes(file.size)} で、上限 ${formatBytes(maxBytes)} を超えています`);
  }
  return { ok: errors.length === 0, errors };
}

/** 複数ファイルの検証。okなものとエラー一覧を分けて返す。 */
export function validateImageFiles(files, options = {}) {
  const accepted = [];
  const errors = [];
  for (const file of files || []) {
    const result = validateImageFile(file, options);
    if (result.ok) accepted.push(file);
    else errors.push(...result.errors);
  }
  return { accepted, errors };
}

// ---- base64 変換補助 ----

/** ArrayBuffer / Uint8Array を base64 文字列にする（ブラウザ・Node両対応）。 */
export function arrayBufferToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  // btoa は大きな文字列で落ちるので分割する
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** base64 本体から data URL を作る。既に data: 付きならそのまま返す。 */
export function base64ToDataUrl(base64, mimeType = 'image/png') {
  const text = String(base64 || '');
  if (text.startsWith('data:')) return text;
  return `data:${mimeType};base64,${text}`;
}

/** data URL から { mimeType, base64 } を取り出す。data URLでなければ null。 */
export function dataUrlToBase64(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!match) return null;
  return {
    mimeType: match[1] || 'application/octet-stream',
    base64: match[3] || '',
  };
}

/** base64 文字列のおおよそのバイト数（パディング考慮）。 */
export function estimateBase64Bytes(base64) {
  const text = String(base64 || '').replace(/\s/g, '');
  if (!text) return 0;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

// ---- relay ペイロード ----

/** relay に送るペイロードのJSONバイト数（サーバー側の判定と同方式）。 */
export function relayPayloadSizeBytes(payload) {
  const json = JSON.stringify(payload ?? null);
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(json).length;
  }
  return json.length;
}

/**
 * ペイロードがサーバーの中継上限に収まるか事前に判定する。
 * 超える場合は、対処法（サーバー側の上限引き上げ）を含む文面を返す。
 */
export function checkRelayPayload(payload, { limitBytes = RELAY_PAYLOAD_LIMIT_BYTES } = {}) {
  const size = relayPayloadSizeBytes(payload);
  const ok = size <= limitBytes;
  return {
    ok,
    size,
    limitBytes,
    message: ok
      ? ''
      : `送信データが ${formatBytes(size)} で、サーバーの中継ペイロード上限 ` +
        `${formatBytes(limitBytes)} を超えています。画像を小さくするか、` +
        `サーバー側で RELAY_MAX_PAYLOAD_BYTES を引き上げてください` +
        `（例: RELAY_MAX_PAYLOAD_BYTES=10485760）。`,
  };
}

/** タスク送信ペイロード。images は [{name, mimeType, base64}]。 */
export function buildTaskPayload(instruction, images = []) {
  const payload = { instruction };
  if (images && images.length) {
    payload.images = images.map((img) => ({
      name: img.name || 'image',
      mimeType: img.mimeType || img.type || 'image/png',
      base64: img.base64,
    }));
  }
  return payload;
}

/** スクリーンショット要求の relay ボディ。 */
export function buildScreenshotRequest({ targetDeviceId, fromDeviceId, requestId } = {}) {
  return {
    toDeviceId: targetDeviceId,
    type: 'screenshot-request',
    fromDeviceId: fromDeviceId || undefined,
    payload: {
      requestId,
      replyToDeviceId: fromDeviceId || undefined,
    },
  };
}

// ---- スクリーンショット応答の照合 ----

let fallbackIdCounter = 0;
function defaultRequestId() {
  fallbackIdCounter += 1;
  return `shot-${Date.now()}-${fallbackIdCounter}`;
}

/**
 * 送信したスクリーンショット要求と、relayで届く応答
 * （type='screenshot', payload={requestId, pngBase64}）を照合する。
 * タイムアウト判定もここで行う（タイマー自体は呼び出し側）。
 */
export class ScreenshotTracker {
  constructor({ timeoutMs = SCREENSHOT_TIMEOUT_MS, idGen = defaultRequestId } = {}) {
    this.timeoutMs = timeoutMs;
    this.idGen = idGen;
    this.pending = new Map(); // requestId -> { requestedAt, targetDeviceId }
  }

  /** 要求を登録して requestId を返す。 */
  register(targetDeviceId, now = Date.now()) {
    const requestId = this.idGen();
    this.pending.set(requestId, { requestedAt: now, targetDeviceId });
    return requestId;
  }

  get pendingCount() {
    return this.pending.size;
  }

  has(requestId) {
    return this.pending.has(requestId);
  }

  cancel(requestId) {
    return this.pending.delete(requestId);
  }

  clear() {
    this.pending.clear();
  }

  /**
   * relayメッセージが待機中の要求への応答か判定する。
   * 一致したら待機を解除して { matched:true, requestId, pngBase64, ... } を返し、
   * そうでなければ { matched:false } を返す。
   * requestId が無い応答は、待機が1件だけのときに限りその応答とみなす
   * （実行デバイス側が requestId を返さない実装でも表示できるように）。
   */
  matchResponse(message) {
    if (!message || message.type !== 'screenshot') return { matched: false };
    const payload = message.payload || message.data || {};
    const pngBase64 = payload.pngBase64 || payload.base64 || payload.imageBase64 || '';
    let requestId = payload.requestId || payload.id || '';
    if (!requestId && this.pending.size === 1) {
      [requestId] = this.pending.keys();
    }
    if (!requestId || !this.pending.has(requestId)) return { matched: false };
    const entry = this.pending.get(requestId);
    this.pending.delete(requestId);
    return {
      matched: true,
      requestId,
      targetDeviceId: entry.targetDeviceId,
      pngBase64,
      mimeType: payload.mimeType || 'image/png',
      width: payload.width,
      height: payload.height,
      capturedAt: payload.capturedAt,
      error: payload.error || '',
    };
  }

  /** タイムアウトした要求ID一覧を返し、待機から外す。 */
  expire(now = Date.now()) {
    const expired = [];
    for (const [requestId, entry] of this.pending) {
      if (now - entry.requestedAt >= this.timeoutMs) {
        expired.push(requestId);
        this.pending.delete(requestId);
      }
    }
    return expired;
  }
}

if (typeof window !== 'undefined') {
  window.KinomiMedia = {
    MAX_IMAGE_BYTES, RELAY_PAYLOAD_LIMIT_BYTES,
    SCREENSHOT_TIMEOUT_MS, SCREENSHOT_AUTO_INTERVAL_MS, ACCEPTED_IMAGE_TYPES,
    formatBytes, validateImageFile, validateImageFiles,
    arrayBufferToBase64, base64ToDataUrl, dataUrlToBase64, estimateBase64Bytes,
    relayPayloadSizeBytes, checkRelayPayload,
    buildTaskPayload, buildScreenshotRequest, ScreenshotTracker,
  };
}
