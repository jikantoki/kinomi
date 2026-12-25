// Kinomi 通知設定・スケジュール表示の純粋ロジック (v0.18)。
// DOM操作とAPI呼び出しは app.js 側。NodeテストからはESM importできる。
// ブラウザでは window.KinomiNotify としても公開する。

export const NOTIFY_CHANNELS = [
  { key: 'push', label: 'プッシュ通知' },
  { key: 'email', label: 'メール通知' },
  { key: 'webhook', label: 'Webhook通知' },
  { key: 'alarm', label: 'アラーム音' },
];

export function defaultNotifySettings() {
  return { push: true, email: false, webhook: true, alarm: true, emailAddress: '' };
}

export function normalizeNotifySettings(input = {}) {
  const base = defaultNotifySettings();
  const out = { ...base };
  for (const { key } of NOTIFY_CHANNELS) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (typeof input.emailAddress === 'string') out.emailAddress = input.emailAddress.trim();
  return out;
}

export function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

// フォーム値 → PUT /api/me/notify-settings ペイロード。検証エラーは Error。
export function formToNotifyPayload(form = {}) {
  const settings = normalizeNotifySettings(form);
  if (settings.emailAddress && !isValidEmail(settings.emailAddress)) {
    throw new Error('メールアドレスの形式が不正です');
  }
  if (settings.email && !settings.emailAddress) {
    throw new Error('メール通知を有効にする場合はメールアドレスが必要です');
  }
  return settings;
}

export function notifySettingsToForm(settings = {}) {
  return normalizeNotifySettings(settings);
}

// VAPID公開鍵 (base64url) → PushManager.subscribe 用 Uint8Array
export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (String(base64String).length % 4)) % 4);
  const base64 = (String(base64String) + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = typeof atob === 'function'
    ? atob(base64)
    : Buffer.from(base64, 'base64').toString('binary');
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

// PushSubscription (ブラウザ) → POST /api/push/subscriptions ペイロード
export function subscriptionToPayload(subscription) {
  if (!subscription?.endpoint) throw new Error('購読endpointがありません');
  const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription;
  const keys = json.keys || {};
  if (!keys.p256dh || !keys.auth) throw new Error('購読キー (p256dh/auth) がありません');
  return { endpoint: json.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export function pushSupportState(env = {}) {
  // env: { hasServiceWorker, hasPushManager, permission, vapidConfigured }
  if (!env.hasServiceWorker || !env.hasPushManager) {
    return { state: 'unsupported', message: 'このブラウザはWeb Pushに対応していません' };
  }
  if (env.permission === 'denied') {
    return { state: 'denied', message: '通知がブロックされています。ブラウザのサイト設定から許可してください' };
  }
  if (env.vapidConfigured === false) {
    return { state: 'unconfigured', message: 'サーバーにVAPID鍵が未設定です（管理者がサーバー設定で鍵を生成してください）' };
  }
  if (env.permission === 'granted') {
    return { state: 'granted', message: '通知は許可されています' };
  }
  return { state: 'default', message: 'まだ通知を許可していません' };
}

// ---- スケジュール / リマインド一覧 (ローカル表示用) ----
// サーバーAPIが用意されるまでの間、ブラウザのlocalStorageに置いた分だけを表示する。
// 項目: { id, title, at (ISO文字列), kind: 'schedule'|'reminder', done }

export function normalizeScheduleItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((i) => i && typeof i.title === 'string' && i.title.trim())
    .map((i) => ({
      id: String(i.id || ''),
      title: i.title.trim(),
      at: typeof i.at === 'string' ? i.at : '',
      kind: i.kind === 'schedule' ? 'schedule' : 'reminder',
      done: Boolean(i.done),
    }))
    .sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      const ta = Date.parse(a.at) || Infinity;
      const tb = Date.parse(b.at) || Infinity;
      return ta - tb;
    });
}

export function scheduleItemLabel(item, now = Date.now()) {
  const kind = item.kind === 'schedule' ? 'スケジュール' : 'リマインド';
  if (!item.at) return `${kind}: ${item.title}`;
  const t = Date.parse(item.at);
  if (!Number.isFinite(t)) return `${kind}: ${item.title}（${item.at}）`;
  const when = new Date(t).toLocaleString('ja-JP');
  const overdue = !item.done && t < now ? '（期限超過）' : '';
  return `${kind}: ${item.title} — ${when}${overdue}`;
}

if (typeof window !== 'undefined') {
  window.KinomiNotify = {
    NOTIFY_CHANNELS, defaultNotifySettings, normalizeNotifySettings, isValidEmail,
    formToNotifyPayload, notifySettingsToForm, urlBase64ToUint8Array,
    subscriptionToPayload, pushSupportState, normalizeScheduleItems, scheduleItemLabel,
  };
}
