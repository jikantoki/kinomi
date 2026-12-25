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
  PUSH_SETUP_STEPS,
  pushWizardProgress,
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


test('settingsToForm: VAPID秘密鍵は再表示せず保存済みフラグだけ返す', () => {
  const form = settingsToForm({
    vapidPublicKey: 'pubkey',
    hasVapidPrivateKey: true,
    vapidSubject: 'mailto:a@example.com',
    vapidConfigured: true,
  });
  assert.equal(form.vapidPublicKey, 'pubkey');
  assert.equal(form.vapidPrivateKey, '');
  assert.equal(form.hasVapidPrivateKey, true);
  assert.equal(form.vapidSubject, 'mailto:a@example.com');
  assert.equal(form.vapidConfigured, true);
});

test('formToSettingsPayload: VAPID秘密鍵は入力時のみ送る', () => {
  const without = formToSettingsPayload({
    vapidPublicKey: 'pub', vapidPrivateKey: '', vapidSubject: 'mailto:a@example.com',
  });
  assert.equal(without.vapidPublicKey, 'pub');
  assert.equal(without.vapidSubject, 'mailto:a@example.com');
  assert.ok(!('vapidPrivateKey' in without));
  const withSecret = formToSettingsPayload({
    vapidPublicKey: 'pub', vapidPrivateKey: '  priv  ', vapidSubject: '',
  });
  assert.equal(withSecret.vapidPrivateKey, 'priv');
});

test('プッシュ通知セットアップ導線の進捗', () => {
  assert.deepEqual(PUSH_SETUP_STEPS.map((s) => s.id),
    ['generate', 'subject', 'save', 'test']);
  const none = pushWizardProgress({}, {});
  assert.equal(none.done, 0);
  assert.equal(none.nextStepId, 'generate');

  const generated = pushWizardProgress(
    { vapidConfigured: true, vapidSubject: 'mailto:kinomi@localhost' }, {});
  assert.deepEqual(generated.doneIds, ['generate', 'save']);
  assert.equal(generated.nextStepId, 'subject');

  const ready = pushWizardProgress(
    { vapidConfigured: true, vapidSubject: 'mailto:a@example.com' },
    { subscribed: true, testSent: false });
  assert.equal(ready.nextStepId, 'test');
  assert.equal(ready.complete, false);

  const done = pushWizardProgress(
    { vapidConfigured: true, vapidSubject: 'mailto:a@example.com' },
    { subscribed: true, testSent: true });
  assert.equal(done.complete, true);
  assert.equal(done.percent, 100);
});

// ---- admin強制LLM / ゲスト使用 / アカウント作成フォーム (v0.29) ----

test('settingsToForm: 強制LLM・ゲスト使用、APIキーは再表示しない', () => {
  const form = settingsToForm({
    allowGuestUse: true,
    llmForceEnabled: true,
    llmBaseUrl: 'https://llm.example.com/v1',
    llmModel: 'model-x',
    llmApiKey: 'should-not-echo',
    hasLlmApiKey: true,
  });
  assert.equal(form.allowGuestUse, true);
  assert.equal(form.llmForceEnabled, true);
  assert.equal(form.llmBaseUrl, 'https://llm.example.com/v1');
  assert.equal(form.llmModel, 'model-x');
  assert.equal(form.llmApiKey, '');
  assert.equal(form.hasLlmApiKey, true);

  const empty = settingsToForm({});
  assert.equal(empty.allowGuestUse, false);
  assert.equal(empty.llmForceEnabled, false);
  assert.equal(empty.llmBaseUrl, '');
  assert.equal(empty.llmModel, '');
  assert.equal(empty.llmApiKey, '');
  assert.equal(empty.hasLlmApiKey, false);
});

test('formToSettingsPayload: 強制LLM・ゲスト使用、APIキーは入力時のみ、URL検証', () => {
  const payload = formToSettingsPayload({
    allowGuestUse: true,
    llmForceEnabled: true,
    llmBaseUrl: '  https://llm.example.com/v1///  ',
    llmModel: '  model-x  ',
    llmApiKey: '',
  });
  assert.equal(payload.allowGuestUse, true);
  assert.equal(payload.llmForceEnabled, true);
  assert.equal(payload.llmBaseUrl, 'https://llm.example.com/v1');
  assert.equal(payload.llmModel, 'model-x');
  assert.equal('llmApiKey' in payload, false);

  const withKey = formToSettingsPayload({
    llmForceEnabled: false,
    llmBaseUrl: '',
    llmModel: '',
    llmApiKey: '  dummy-key  ',
  });
  assert.equal(withKey.llmForceEnabled, false);
  assert.equal(withKey.llmBaseUrl, ''); // 空は許容
  assert.equal(withKey.llmApiKey, 'dummy-key');

  assert.throws(
    () => formToSettingsPayload({ llmBaseUrl: 'ftp://llm.example.com' }),
    /ベースURL/,
  );
  assert.throws(
    () => formToSettingsPayload({ llmBaseUrl: 'not-a-url' }),
    /ベースURL/,
  );
  assert.throws(
    () => formToSettingsPayload({ llmModel: 'x'.repeat(201) }),
    /200文字/,
  );
});

test('userCreateFormToPayload: 検証つき変換', async () => {
  const { userCreateFormToPayload } = await import('../web/admin.js');
  assert.deepEqual(
    userCreateFormToPayload({ username: '  new-user  ', password: 'password-456' }),
    { username: 'new-user', password: 'password-456', role: 'normal' },
  );
  assert.deepEqual(
    userCreateFormToPayload({ username: 'boss', password: 'password-456', role: 'admin' }),
    { username: 'boss', password: 'password-456', role: 'admin' },
  );
  assert.throws(() => userCreateFormToPayload({ username: ' ', password: 'password-456' }), /ユーザー名/);
  assert.throws(() => userCreateFormToPayload({ username: 'a', password: 'short' }), /8文字/);
  assert.throws(() => userCreateFormToPayload({ username: 'a' }), /8文字/);
  assert.throws(
    () => userCreateFormToPayload({ username: 'a', password: 'password-456', role: 'root' }),
    /ロール/,
  );
});
