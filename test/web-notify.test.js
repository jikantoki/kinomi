import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultNotifySettings,
  normalizeNotifySettings,
  formToNotifyPayload,
  notifySettingsToForm,
  isValidEmail,
  urlBase64ToUint8Array,
  subscriptionToPayload,
  pushSupportState,
  normalizeScheduleItems,
  scheduleItemLabel,
} from '../web/notify-settings.js';

test('通知設定: 既定値と正規化', () => {
  assert.deepEqual(defaultNotifySettings(), {
    push: true, email: false, webhook: true, alarm: true, emailAddress: '',
  });
  assert.deepEqual(normalizeNotifySettings({ email: true, emailAddress: ' a@b.co ', push: 'x' }), {
    push: true, email: true, webhook: true, alarm: true, emailAddress: 'a@b.co',
  });
  assert.deepEqual(notifySettingsToForm({}), defaultNotifySettings());
});

test('通知設定: フォーム変換と検証', () => {
  const payload = formToNotifyPayload({
    push: false, email: true, emailAddress: 'me@example.com', webhook: true, alarm: false,
  });
  assert.deepEqual(payload, {
    push: false, email: true, emailAddress: 'me@example.com', webhook: true, alarm: false,
  });
  assert.throws(() => formToNotifyPayload({ email: true, emailAddress: '' }), /メールアドレスが必要/);
  assert.throws(() => formToNotifyPayload({ emailAddress: 'bad' }), /形式が不正/);
  assert.equal(isValidEmail('a@b.co'), true);
  assert.equal(isValidEmail('a@b'), false);
});

test('VAPID公開鍵のbase64url変換', () => {
  const bytes = Buffer.from([0x04, 1, 2, 3, 250, 251, 252]);
  const encoded = bytes.toString('base64url');
  assert.deepEqual([...urlBase64ToUint8Array(encoded)], [...bytes]);
});

test('購読ペイロード変換', () => {
  const payload = subscriptionToPayload({
    toJSON: () => ({
      endpoint: 'https://push.example.com/x',
      keys: { p256dh: 'pk', auth: 'ak' },
    }),
    endpoint: 'https://push.example.com/x',
  });
  assert.deepEqual(payload, {
    endpoint: 'https://push.example.com/x',
    keys: { p256dh: 'pk', auth: 'ak' },
  });
  assert.throws(() => subscriptionToPayload({ endpoint: 'https://x' }), /購読キー/);
  assert.throws(() => subscriptionToPayload(null), /endpoint/);
});

test('プッシュ対応状態の判定', () => {
  assert.equal(pushSupportState({}).state, 'unsupported');
  assert.equal(pushSupportState({
    hasServiceWorker: true, hasPushManager: true, permission: 'denied',
  }).state, 'denied');
  const unconfigured = pushSupportState({
    hasServiceWorker: true, hasPushManager: true,
    permission: 'default', vapidConfigured: false,
  });
  assert.equal(unconfigured.state, 'unconfigured');
  assert.match(unconfigured.message, /VAPID鍵が未設定/);
  assert.equal(pushSupportState({
    hasServiceWorker: true, hasPushManager: true,
    permission: 'granted', vapidConfigured: true,
  }).state, 'granted');
});

test('スケジュール/リマインド一覧の正規化と表示', () => {
  const items = normalizeScheduleItems([
    { id: '2', title: '後', at: '2027-01-02T09:00:00+09:00', kind: 'schedule' },
    { id: '1', title: '先', at: '2027-01-01T09:00:00+09:00' },
    { id: '3', title: '済', at: '2026-01-01T09:00:00+09:00', done: true },
    { id: '4', title: '  ' },
    null,
  ]);
  assert.deepEqual(items.map((i) => i.id), ['1', '2', '3']);
  assert.equal(items[0].kind, 'reminder');
  assert.match(scheduleItemLabel(items[1]), /^スケジュール: 後/);
  const overdue = scheduleItemLabel(
    { title: '免許更新', at: '2020-01-01T00:00:00Z', kind: 'reminder', done: false },
    Date.parse('2026-01-01T00:00:00Z'),
  );
  assert.match(overdue, /期限超過/);
});
