import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_IMAGE_BYTES,
  RELAY_PAYLOAD_LIMIT_BYTES,
  formatBytes,
  validateImageFile,
  validateImageFiles,
  arrayBufferToBase64,
  base64ToDataUrl,
  dataUrlToBase64,
  estimateBase64Bytes,
  relayPayloadSizeBytes,
  checkRelayPayload,
  buildTaskPayload,
  buildScreenshotRequest,
  ScreenshotTracker,
} from '../web/media.js';

test('画像検証: 形式と5MB上限', () => {
  assert.equal(validateImageFile({ name: 'a.png', type: 'image/png', size: 1024 }).ok, true);
  assert.equal(validateImageFile({ name: 'a.jpg', type: 'image/jpeg', size: MAX_IMAGE_BYTES }).ok, true);

  const tooBig = validateImageFile({ name: 'big.png', type: 'image/png', size: MAX_IMAGE_BYTES + 1 });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.errors[0], /上限/);

  const badType = validateImageFile({ name: 'a.txt', type: 'text/plain', size: 10 });
  assert.equal(badType.ok, false);
  assert.match(badType.errors[0], /対応していない形式/);

  assert.equal(validateImageFile(null).ok, false);
  assert.equal(validateImageFile({ name: 'a.png', type: 'image/png', size: 0 }).ok, false);
});

test('画像検証: 複数ファイルは通ったものとエラーを分ける', () => {
  const { accepted, errors } = validateImageFiles([
    { name: 'ok.png', type: 'image/png', size: 100 },
    { name: 'ng.exe', type: 'application/octet-stream', size: 100 },
    { name: 'big.jpg', type: 'image/jpeg', size: MAX_IMAGE_BYTES + 1 },
  ]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].name, 'ok.png');
  assert.equal(errors.length, 2);
});

test('base64変換補助', () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // PNG先頭
  const base64 = arrayBufferToBase64(bytes.buffer);
  assert.equal(base64, 'iVBORw==');
  assert.equal(arrayBufferToBase64(bytes), 'iVBORw==');

  assert.equal(base64ToDataUrl(base64), 'data:image/png;base64,iVBORw==');
  assert.equal(base64ToDataUrl(base64, 'image/jpeg'), 'data:image/jpeg;base64,iVBORw==');
  assert.equal(base64ToDataUrl('data:image/png;base64,xxx'), 'data:image/png;base64,xxx');

  assert.deepEqual(dataUrlToBase64('data:image/jpeg;base64,/9j/'), {
    mimeType: 'image/jpeg',
    base64: '/9j/',
  });
  assert.equal(dataUrlToBase64('https://example.com/a.png'), null);

  assert.equal(estimateBase64Bytes('iVBORw=='), 4);
  assert.equal(estimateBase64Bytes(''), 0);
});

test('relayペイロード上限チェック（既定64KB）', () => {
  const small = buildTaskPayload('指示だけ');
  assert.deepEqual(small, { instruction: '指示だけ' });
  assert.equal(checkRelayPayload(small).ok, true);

  // 100KB相当のbase64画像は既定上限を超える
  const bigImage = { name: 'a.png', mimeType: 'image/png', base64: 'A'.repeat(100 * 1024) };
  const payload = buildTaskPayload('見て', [bigImage]);
  assert.equal(payload.images.length, 1);
  assert.equal(payload.images[0].name, 'a.png');

  const check = checkRelayPayload(payload);
  assert.equal(check.ok, false);
  assert.equal(check.limitBytes, RELAY_PAYLOAD_LIMIT_BYTES);
  assert.ok(check.size > RELAY_PAYLOAD_LIMIT_BYTES);
  assert.match(check.message, /RELAY_MAX_PAYLOAD_BYTES/);

  // 上限を引き上げれば通る
  assert.equal(checkRelayPayload(payload, { limitBytes: 10 * 1024 * 1024 }).ok, true);
  assert.ok(relayPayloadSizeBytes(payload) > 100 * 1024);
});

test('スクリーンショット要求ボディ', () => {
  assert.deepEqual(
    buildScreenshotRequest({ targetDeviceId: 'dev-win', fromDeviceId: 'dev-phone', requestId: 'r1' }),
    {
      toDeviceId: 'dev-win',
      type: 'screenshot-request',
      fromDeviceId: 'dev-phone',
      payload: { requestId: 'r1', replyToDeviceId: 'dev-phone' },
    });
});

test('スクリーンショット応答の照合', () => {
  let n = 0;
  const tracker = new ScreenshotTracker({ timeoutMs: 30_000, idGen: () => `req-${++n}` });
  const id1 = tracker.register('dev-win', 1000);
  const id2 = tracker.register('dev-win', 2000);
  assert.equal(tracker.pendingCount, 2);

  // 関係ないメッセージは一致しない
  assert.equal(tracker.matchResponse({ type: 'task', payload: {} }).matched, false);
  assert.equal(
    tracker.matchResponse({ type: 'screenshot', payload: { requestId: 'unknown', pngBase64: 'x' } }).matched,
    false);
  assert.equal(tracker.pendingCount, 2);

  const hit = tracker.matchResponse({
    type: 'screenshot',
    payload: { requestId: id2, pngBase64: 'iVBORw==', width: 1920, height: 1080 },
  });
  assert.equal(hit.matched, true);
  assert.equal(hit.requestId, id2);
  assert.equal(hit.pngBase64, 'iVBORw==');
  assert.equal(hit.width, 1920);
  assert.equal(tracker.pendingCount, 1);

  // 同じ応答の二重受信は一致しない
  assert.equal(
    tracker.matchResponse({ type: 'screenshot', payload: { requestId: id2, pngBase64: 'x' } }).matched,
    false);

  // requestIdなし応答は待機1件のときだけその応答とみなす
  const fallback = tracker.matchResponse({ type: 'screenshot', payload: { pngBase64: 'abc' } });
  assert.equal(fallback.matched, true);
  assert.equal(fallback.requestId, id1);
  assert.equal(tracker.pendingCount, 0);
});

test('スクリーンショット要求のタイムアウト', () => {
  let n = 0;
  const tracker = new ScreenshotTracker({ timeoutMs: 30_000, idGen: () => `req-${++n}` });
  const id1 = tracker.register('dev-win', 0);
  tracker.register('dev-win', 20_000);

  assert.deepEqual(tracker.expire(29_999), []);
  assert.deepEqual(tracker.expire(30_000), [id1]);
  assert.equal(tracker.pendingCount, 1);

  tracker.clear();
  assert.equal(tracker.pendingCount, 0);
});

test('formatBytes', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});
