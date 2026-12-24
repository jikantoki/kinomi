import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAdmin,
  canShowAdmin,
  roleLabel,
  isValidRole,
  settingsToForm,
  formToSettingsPayload,
  GOOGLE_SETUP_STEPS,
  wizardProgress,
  sortUsers,
} from '../web/admin.js';

test('admin判定: adminだけ表示、normal/未ログインは非表示', () => {
  assert.equal(isAdmin({ role: 'admin' }), true);
  assert.equal(isAdmin({ role: 'normal' }), false);
  assert.equal(isAdmin(null), false);
  assert.equal(isAdmin(undefined), false);
  assert.equal(isAdmin({}), false);
  assert.equal(canShowAdmin({ username: 'a', role: 'admin' }), true);
  assert.equal(canShowAdmin({ username: 'b', role: 'normal' }), false);
  assert.equal(roleLabel('admin'), '管理者 (admin)');
  assert.equal(roleLabel('normal'), '通常 (normal)');
  assert.equal(isValidRole('admin'), true);
  assert.equal(isValidRole('normal'), true);
  assert.equal(isValidRole('root'), false);
});

test('settingsToForm: シークレットは再表示せず保存済みフラグだけ返す', () => {
  const form = settingsToForm({
    allowSignup: true,
    knowhowMaxItemBytes: 32768,
    knowhowMaxTotalBytes: 10485760,
    relayRetentionDays: 7,
    relayMaxPerAccount: 1000,
    googleClientId: 'abc.apps.googleusercontent.com',
    hasGoogleClientSecret: true,
  });
  assert.equal(form.allowSignup, true);
  assert.equal(form.knowhowMaxItemBytes, '32768');
  assert.equal(form.relayRetentionDays, '7');
  assert.equal(form.googleClientId, 'abc.apps.googleusercontent.com');
  assert.equal(form.googleClientSecret, '');
  assert.equal(form.hasGoogleClientSecret, true);
  assert.deepEqual(settingsToForm({}).googleClientId, '');
  assert.equal(settingsToForm({}).hasGoogleClientSecret, false);
});

test('formToSettingsPayload: 数値変換と検証', () => {
  const payload = formToSettingsPayload({
    allowSignup: false,
    knowhowMaxItemBytes: '65536',
    knowhowMaxTotalBytes: '20971520',
    relayRetentionDays: '14',
    relayMaxPerAccount: '500',
    googleClientId: '  xyz.apps.googleusercontent.com  ',
    googleClientSecret: '',
  });
  assert.deepEqual(payload, {
    allowSignup: false,
    googleClientId: 'xyz.apps.googleusercontent.com',
    knowhowMaxItemBytes: 65536,
    knowhowMaxTotalBytes: 20971520,
    relayRetentionDays: 14,
    relayMaxPerAccount: 500,
  });
  assert.throws(
    () => formToSettingsPayload({ relayRetentionDays: '0' }),
    /リレー保持日数/,
  );
  assert.throws(
    () => formToSettingsPayload({ knowhowMaxItemBytes: 'abc' }),
    /ノウハウ1件の上限/,
  );
  assert.throws(
    () => formToSettingsPayload({ relayMaxPerAccount: '1.5' }),
    /整数/,
  );
});

test('formToSettingsPayload: シークレットは入力時のみ送る', () => {
  const without = formToSettingsPayload({ googleClientId: 'id', googleClientSecret: '' });
  assert.equal('googleClientSecret' in without, false);
  const blank = formToSettingsPayload({ googleClientId: 'id', googleClientSecret: '   ' });
  assert.equal('googleClientSecret' in blank, false);
  const withSecret = formToSettingsPayload({ googleClientId: 'id', googleClientSecret: '  s3cret  ' });
  assert.equal(withSecret.googleClientSecret, 's3cret');
});

test('ウィザード: ステップ定義と進捗', () => {
  assert.equal(GOOGLE_SETUP_STEPS.length, 5);
  assert.deepEqual(
    GOOGLE_SETUP_STEPS.map((s) => s.id),
    ['project', 'apis', 'consent', 'client', 'save'],
  );
  // API有効化ステップには両APIへの直リンクがある
  const apis = GOOGLE_SETUP_STEPS.find((s) => s.id === 'apis');
  assert.equal(apis.links.length, 2);
  assert.ok(apis.links.every((l) => l.url.startsWith('https://console.cloud.google.com/')));
  // 同意画面ステップに7日失効の注意がある
  const consent = GOOGLE_SETUP_STEPS.find((s) => s.id === 'consent');
  assert.match(consent.body, /7日/);

  assert.deepEqual(wizardProgress([]), {
    done: 0, total: 5, percent: 0, nextStepId: 'project', complete: false,
  });
  const mid = wizardProgress(['project', 'apis']);
  assert.equal(mid.done, 2);
  assert.equal(mid.percent, 40);
  assert.equal(mid.nextStepId, 'consent');
  const all = wizardProgress(GOOGLE_SETUP_STEPS.map((s) => s.id));
  assert.equal(all.complete, true);
  assert.equal(all.percent, 100);
  assert.equal(all.nextStepId, null);
});

test('sortUsers: adminが先、同ロールは名前順', () => {
  const sorted = sortUsers([
    { id: '1', username: 'bob', role: 'normal' },
    { id: '2', username: 'alice', role: 'admin' },
    { id: '3', username: 'carol', role: 'normal' },
  ]);
  assert.deepEqual(sorted.map((u) => u.username), ['alice', 'bob', 'carol']);
});
