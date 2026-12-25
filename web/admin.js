// Kinomi サーバー設定（管理画面）の純粋ロジック。
//
// admin ロールのユーザーだけがサーバー設定画面に入れる。
// ここには表示判定・フォーム⇄設定変換・Google連携ウィザードのステップ定義だけを置き、
// DOM 操作と API 呼び出しは app.js 側で行う。Node テストからは ESM import できる。
// ブラウザでは window.KinomiAdmin としても公開する。

export const ROLES = ['admin', 'normal'];

export function isAdmin(user) {
  return Boolean(user) && user.role === 'admin';
}

// サーバー設定セクションを表示してよいか。normal / 未ログインには存在自体を見せない。
export function canShowAdmin(user) {
  return isAdmin(user);
}

export function roleLabel(role) {
  return role === 'admin' ? '管理者 (admin)' : '通常 (normal)';
}

export function isValidRole(role) {
  return ROLES.includes(role);
}

// 数値設定の定義（フォーム項目と検証を一元化する）
export const NUMERIC_SETTINGS = [
  { key: 'knowhowMaxItemBytes', label: 'ノウハウ1件の上限（バイト）', min: 1 },
  { key: 'knowhowMaxTotalBytes', label: 'ノウハウ合計の上限（バイト）', min: 1 },
  { key: 'relayRetentionDays', label: 'リレー保持日数', min: 1 },
  { key: 'relayMaxPerAccount', label: 'リレー1アカウントあたり上限（件）', min: 1 },
];

// サーバーから受け取った settings をフォーム表示用の値に変換する。
// シークレットは再表示しない（保存済みかどうかだけを返す）。
export function settingsToForm(settings = {}) {
  const form = {
    allowSignup: Boolean(settings.allowSignup),
    allowGuestUse: Boolean(settings.allowGuestUse),
    // admin強制LLM設定。APIキーは再表示しない (保存済みフラグだけ)
    llmForceEnabled: Boolean(settings.llmForceEnabled),
    llmBaseUrl: String(settings.llmBaseUrl || ''),
    llmModel: String(settings.llmModel || ''),
    llmApiKey: '',
    hasLlmApiKey: Boolean(settings.hasLlmApiKey),
    googleClientId: String(settings.googleClientId || ''),
    googleClientSecret: '',
    hasGoogleClientSecret: Boolean(settings.hasGoogleClientSecret),
    vapidPublicKey: String(settings.vapidPublicKey || ''),
    vapidPrivateKey: '',
    hasVapidPrivateKey: Boolean(settings.hasVapidPrivateKey),
    vapidSubject: String(settings.vapidSubject || ''),
    vapidConfigured: Boolean(settings.vapidConfigured),
  };
  for (const { key } of NUMERIC_SETTINGS) {
    const n = Number(settings[key]);
    form[key] = Number.isFinite(n) ? String(n) : '';
  }
  return form;
}

// LLMベースURLの検証・正規化。空文字は許容し、http/https URLのみ受け付ける。
// 末尾スラッシュは除いて返す。不正なら Error。
export function normalizeLlmBaseUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('LLMのベースURLは http:// または https:// で始まるURLで入力してください');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('LLMのベースURLは http:// または https:// で始まるURLで入力してください');
  }
  return trimmed.replace(/\/+$/, '');
}

// フォーム値を PUT /api/admin/settings のペイロードに変換する。
// - 数値は正の整数に検証する（不正なら Error）
// - googleClientSecret は入力されたときだけ送る（空欄なら既存の保存値を維持）
export function formToSettingsPayload(form = {}) {
  const payload = {
    allowSignup: Boolean(form.allowSignup),
    googleClientId: String(form.googleClientId || '').trim(),
  };
  for (const { key, label, min } of NUMERIC_SETTINGS) {
    const raw = form[key];
    if (raw === '' || raw === null || raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      throw new Error(`${label}は${min}以上の整数で入力してください`);
    }
    payload[key] = n;
  }
  const secret = String(form.googleClientSecret || '').trim();
  if (secret) payload.googleClientSecret = secret;
  // VAPID: 公開鍵・連絡先は常時送る。秘密鍵は入力時のみ (空欄なら既存値を維持)
  if (form.vapidPublicKey !== undefined) {
    payload.vapidPublicKey = String(form.vapidPublicKey || '').trim();
  }
  if (form.vapidSubject !== undefined) {
    payload.vapidSubject = String(form.vapidSubject || '').trim();
  }
  const vapidSecret = String(form.vapidPrivateKey || '').trim();
  if (vapidSecret) payload.vapidPrivateKey = vapidSecret;
  // 未ログイン使用の許可 (フォームに項目があるときだけ送る)
  if (form.allowGuestUse !== undefined) {
    payload.allowGuestUse = Boolean(form.allowGuestUse);
  }
  // admin強制LLM設定。APIキーは入力時のみ送る (空欄なら既存値を維持)
  if (form.llmForceEnabled !== undefined) {
    payload.llmForceEnabled = Boolean(form.llmForceEnabled);
  }
  if (form.llmBaseUrl !== undefined) {
    payload.llmBaseUrl = normalizeLlmBaseUrl(form.llmBaseUrl);
  }
  if (form.llmModel !== undefined) {
    const model = String(form.llmModel || '').trim();
    if (model.length > 200) {
      throw new Error('LLMモデル名は200文字以内で入力してください');
    }
    payload.llmModel = model;
  }
  const llmSecret = String(form.llmApiKey || '').trim();
  if (llmSecret) payload.llmApiKey = llmSecret;
  return payload;
}

// 新規アカウント作成フォーム -> POST /api/admin/users ペイロード。
// username必須、パスワードは8文字以上 (自己登録と同じ基準)、
// roleは admin / normal のみ (未指定は normal)。不正なら Error。
export function userCreateFormToPayload(form = {}) {
  const username = String(form.username || '').trim();
  if (!username) throw new Error('ユーザー名を入力してください');
  const password = String(form.password || '');
  if (password.length < 8) {
    throw new Error('パスワードは8文字以上で入力してください');
  }
  const role = form.role === undefined || form.role === null || form.role === ''
    ? 'normal' : form.role;
  if (!isValidRole(role)) {
    throw new Error('ロールは admin か normal を選んでください');
  }
  return { username, password, role };
}

// ---- プッシュ通知セットアップ ウィザード (v0.18) ----

export const PUSH_SETUP_STEPS = [
  {
    id: 'generate',
    title: 'VAPID鍵を生成する',
    body: '「鍵を生成」ボタンを押すと、サーバー側で鍵ペアを作って保存します。外部サービスの登録は不要です。既存の鍵がある状態で再生成すると、既存の購読は再購読が必要になります。',
  },
  {
    id: 'subject',
    title: '連絡先メールを入力する',
    body: 'プッシュサービスが問題時に連絡するための宛先です。mailto:自分のメールアドレス の形式で入力します。',
  },
  {
    id: 'save',
    title: '保存する',
    body: '公開鍵・連絡先（手入力する場合は秘密鍵も）を「プッシュ設定を保存」で保存します。秘密鍵は保存後、画面に再表示されません。',
  },
  {
    id: 'test',
    title: '自分の端末で通知を許可してテスト送信する',
    body: '通知設定セクションでこの端末の通知を許可（購読）してから、「テスト送信」を押します。通知が届けば完了です。未設定・未購読の場合は理由が表示されます。',
  },
];

// サーバー設定と端末状態からプッシュ導線の進捗を計算する。
// state: { subscribed, testSent }
export function pushWizardProgress(settings = {}, state = {}) {
  const doneIds = [];
  if (settings.vapidConfigured || (settings.vapidPublicKey && settings.hasVapidPrivateKey)) {
    doneIds.push('generate', 'save');
  }
  if (settings.vapidSubject && settings.vapidSubject !== 'mailto:kinomi@localhost') {
    doneIds.push('subject');
  }
  if (state.subscribed && state.testSent) doneIds.push('test');
  const done = new Set(doneIds);
  const total = PUSH_SETUP_STEPS.length;
  const doneCount = PUSH_SETUP_STEPS.filter((s) => done.has(s.id)).length;
  const next = PUSH_SETUP_STEPS.find((s) => !done.has(s.id)) || null;
  return {
    doneIds: PUSH_SETUP_STEPS.filter((s) => done.has(s.id)).map((s) => s.id),
    done: doneCount,
    total,
    percent: total ? Math.round((doneCount / total) * 100) : 100,
    nextStepId: next ? next.id : null,
    complete: doneCount === total,
  };
}

// ---- Google連携セットアップ ウィザード ----
// docs/google-setup.md の手順を、画面上で1つずつ進められる形にしたもの。

export const GOOGLE_SETUP_STEPS = [
  {
    id: 'project',
    title: 'Google Cloudプロジェクトを作成する',
    body: '連携したいGoogleアカウントでコンソールを開き、上部のプロジェクト選択から「新しいプロジェクト」を作成します（名前は Kinomi など、組織は「組織なし」でよい）。',
    links: [
      { label: 'Google Cloudコンソールを開く', url: 'https://console.cloud.google.com/' },
    ],
  },
  {
    id: 'apis',
    title: 'Gmail API / Calendar API を有効化する',
    body: '作成したプロジェクトで、Gmail API と Google Calendar API の両方を「有効にする」を押します。',
    links: [
      { label: 'Gmail APIを開く', url: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' },
      { label: 'Calendar APIを開く', url: 'https://console.cloud.google.com/apis/library/calendar-json.googleapis.com' },
    ],
  },
  {
    id: 'consent',
    title: 'OAuth同意画面を設定し、本番公開する',
    body: 'User Type は External（外部）。アプリ名と連絡先メールを入れて保存したら、「アプリを公開」で本番環境にします。Testingのままだとリフレッシュトークンが7日で失効するので、ここが一番重要です。審査は不要で、認可時の未確認アプリ警告は「詳細」から進めます（100ユーザー上限は個人利用では無関係）。',
    links: [
      { label: 'OAuth同意画面を開く', url: 'https://console.cloud.google.com/apis/credentials/consent' },
    ],
  },
  {
    id: 'client',
    title: 'デスクトップアプリのクライアントID/シークレットを作成する',
    body: '「認証情報を作成」→「OAuth クライアント ID」→ アプリケーションの種類は「デスクトップ アプリ」。表示されるクライアントIDとクライアントシークレットを控えます。',
    links: [
      { label: '認証情報を開く', url: 'https://console.cloud.google.com/apis/credentials' },
    ],
  },
  {
    id: 'save',
    title: 'ここに貼り付けて保存する',
    body: '下の入力欄にクライアントIDとクライアントシークレットを貼り付けて「Google連携を保存」を押します。シークレットは保存後、画面に再表示されません。',
    links: [],
  },
];

// 完了済みステップIDの集合から進捗を計算する。
export function wizardProgress(doneIds = []) {
  const done = new Set(doneIds);
  const total = GOOGLE_SETUP_STEPS.length;
  const doneCount = GOOGLE_SETUP_STEPS.filter((s) => done.has(s.id)).length;
  const next = GOOGLE_SETUP_STEPS.find((s) => !done.has(s.id)) || null;
  return {
    done: doneCount,
    total,
    percent: total ? Math.round((doneCount / total) * 100) : 100,
    nextStepId: next ? next.id : null,
    complete: doneCount === total,
  };
}

// ユーザー一覧の表示用整形（作成日時の整形は呼び出し側でも可）
export function sortUsers(users = []) {
  return [...users].sort((a, b) => {
    if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
    return String(a.username).localeCompare(String(b.username));
  });
}

// ---- 週次トークン使用量 (v0.21) ----

export function formatTokenCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Math.trunc(v).toLocaleString('ja-JP');
}

// 使用量サマリ表示用。limit/remaining が null なら無制限。
export function tokenUsageSummary(usage = {}) {
  const used = usage.used || {};
  const total = Number(used.totalTokens) || 0;
  const limit = usage.limit === null || usage.limit === undefined
    ? null : Number(usage.limit);
  const remaining = limit === null ? null
    : (usage.remaining === null || usage.remaining === undefined
      ? Math.max(0, limit - total) : Number(usage.remaining));
  const percent = limit === null || limit <= 0
    ? (limit === 0 && total > 0 ? 100 : 0)
    : Math.min(100, Math.round((total / limit) * 100));
  return {
    week: usage.week || '',
    totalTokens: total,
    promptTokens: Number(used.promptTokens) || 0,
    completionTokens: Number(used.completionTokens) || 0,
    requests: Number(used.requests) || 0,
    limit,
    remaining,
    exceeded: Boolean(usage.exceeded) || (limit !== null && total > limit),
    unlimited: limit === null,
    percent,
    label: limit === null
      ? `今週 ${formatTokenCount(total)} トークン使用 / 無制限`
      : `今週 ${formatTokenCount(total)} / ${formatTokenCount(limit)} トークン（残り ${formatTokenCount(remaining)}）`,
  };
}

// 上限編集フォーム -> PUT /api/admin/users/:id/token-limit ペイロード
export function tokenLimitFormToPayload({ unlimited = false, value = '' } = {}) {
  if (unlimited) return { weeklyTokenLimit: null };
  const n = Number(value);
  if (value === '' || value === null || value === undefined
    || !Number.isInteger(n) || n < 0) {
    throw new Error('週次トークン上限は0以上の整数で入力するか、「無制限」にチェックしてください');
  }
  return { weeklyTokenLimit: n };
}

// ユーザー別ランキング (今週使用量の多い順)
export function sortUsersByTokenUsage(users = []) {
  const totalOf = (u) => Number(
    u?.tokenUsage?.used?.totalTokens ?? u?.used?.totalTokens ?? 0) || 0;
  return [...users].sort((a, b) => totalOf(b) - totalOf(a)
    || String(a.username).localeCompare(String(b.username)));
}

if (typeof window !== 'undefined') {
  window.KinomiAdmin = {
    ROLES, isAdmin, canShowAdmin, roleLabel, isValidRole,
    NUMERIC_SETTINGS, settingsToForm, formToSettingsPayload,
    normalizeLlmBaseUrl, userCreateFormToPayload,
    GOOGLE_SETUP_STEPS, wizardProgress, sortUsers,
    PUSH_SETUP_STEPS, pushWizardProgress,
    formatTokenCount, tokenUsageSummary, tokenLimitFormToPayload, sortUsersByTokenUsage,
  };
}
