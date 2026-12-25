// 通知の振り分け: push / email / webhook / alarm。
// 1チャネルが失敗しても他は送る。結果一覧を返し、例外は投げない。
// push（サーバー経由）は別担当のため deps.push として注入する。
import { fireWebhooks } from './webhook.js';
import { sendMail } from './mailer.js';
import { ringAlarm } from './alarm.js';
import { normalizeChannels, NOTIFY_CHANNEL_NAMES } from './scheduler.js';

export const NOTIFY_CHANNELS = NOTIFY_CHANNEL_NAMES;
export { normalizeChannels };

export const DEFAULT_NOTIFY_SETTINGS = { push: true, email: false, webhook: true, alarm: true };

// channels指定があればそれを、無ければ config.notify の既定を使う。
export function resolveChannels(channels, config = {}) {
  const specified = normalizeChannels(channels);
  if (specified) return specified;
  const settings = { ...DEFAULT_NOTIFY_SETTINGS, ...(config.notify || {}) };
  return NOTIFY_CHANNELS.filter((c) => settings[c]);
}

async function sendPush({ title, body, event }, config, deps) {
  if (typeof deps.push !== 'function') {
    return { channel: 'push', ok: false, skipped: true, reason: 'プッシュ送信先が未接続（サーバー経由の注入待ち）' };
  }
  const result = await deps.push({ title, body, event });
  if (result && result.ok === false) {
    return { channel: 'push', ok: false, error: String(result.error || result.reason || 'プッシュ送信失敗') };
  }
  return { channel: 'push', ok: true, detail: result ?? null };
}

async function sendEmail({ title, body }, config, deps) {
  const mail = config.mail || {};
  if (!mail.enabled) {
    return { channel: 'email', ok: false, skipped: true, reason: 'メール通知が無効（config.mail.enabled）' };
  }
  const send = deps.sendMailImpl || sendMail;
  const result = await send(mail, { subject: title, text: body });
  return { channel: 'email', ok: true, detail: result };
}

async function sendWebhook({ title, body, event }, config, deps) {
  const hooks = config.webhooks || [];
  if (!hooks.length) {
    return { channel: 'webhook', ok: false, skipped: true, reason: 'webhook未登録' };
  }
  const fire = deps.fireWebhooksImpl || fireWebhooks;
  const results = await fire(hooks, event || 'notify', {
    title,
    body,
    summary: body ? `${title}\n${body}` : title,
  }, {
    settings: config.webhookPermissions,
    fetchImpl: deps.fetchImpl,
    requestApproval: deps.requestApproval,
  });
  const sent = results.filter((r) => r.ok);
  if (sent.length) return { channel: 'webhook', ok: true, detail: results };
  const first = results.find((r) => !r.skipped) || results[0];
  return {
    channel: 'webhook',
    ok: false,
    skipped: results.every((r) => r.skipped),
    reason: first?.reason,
    error: first?.error,
    detail: results,
  };
}

async function sendAlarm(_payload, config, deps) {
  const alarm = config.alarm || {};
  if (alarm.enabled === false) {
    return { channel: 'alarm', ok: false, skipped: true, reason: 'アラームが無効（config.alarm.enabled）' };
  }
  const ring = deps.ringAlarmImpl || ringAlarm;
  const result = await ring({
    seconds: alarm.seconds ?? 15,
    maxVolume: alarm.maxVolume !== false,
  });
  if (result && result.ok === false) {
    return { channel: 'alarm', ok: false, error: String(result.error || 'アラーム失敗'), detail: result };
  }
  return { channel: 'alarm', ok: true, detail: result };
}

const SENDERS = { push: sendPush, email: sendEmail, webhook: sendWebhook, alarm: sendAlarm };

/**
 * notify({ title, body, channels, event }, config, deps)
 * deps: { push, sendMailImpl, fireWebhooksImpl, ringAlarmImpl, fetchImpl, requestApproval }
 * 戻り値: [{ channel, ok, skipped?, reason?, error?, detail? }]（チャネル順）
 */
export async function notify({ title, body = '', channels, event = 'notify' } = {}, config = {}, deps = {}) {
  if (!title?.trim()) throw new Error('通知タイトルが必要です');
  const targets = resolveChannels(channels, config);
  const payload = { title: title.trim(), body: String(body ?? ''), event };
  return Promise.all(targets.map(async (channel) => {
    try {
      return await SENDERS[channel](payload, config, deps);
    } catch (err) {
      return { channel, ok: false, error: String(err?.message || err).slice(0, 500) };
    }
  }));
}

// リマインド用: reminder.channels（無ければ config.notify 既定）で通知する。
export async function notifyReminder(reminder, config = {}, deps = {}) {
  if (!reminder?.title) throw new Error('reminder.titleが必要です');
  return notify({
    title: `リマインド: ${reminder.title}`,
    body: reminder.body || `期限: ${reminder.dueAt ? new Date(reminder.dueAt).toLocaleString('ja-JP') : '-'}`,
    channels: reminder.channels,
    event: 'reminder.due',
  }, config, deps);
}
