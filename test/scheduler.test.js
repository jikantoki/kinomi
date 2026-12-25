import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCron, nextCronTime, cronMatches, nextRunFor,
  createSchedulerStore, normalizeChannels,
} from '../src/scheduler.js';
import { notify, notifyReminder, resolveChannels } from '../src/notify.js';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-sched-'));
  return path.join(dir, 'schedules.json');
}

// ローカル時刻で組み立てる（cronはローカル時刻基準）。
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);

test('cron: */n・範囲・リストの次回計算', () => {
  assert.equal(nextCronTime('*/15 * * * *', at(2026, 12, 25, 9, 7)).getTime(), at(2026, 12, 25, 9, 15).getTime());
  assert.equal(nextCronTime('0 9-17 * * *', at(2026, 12, 25, 17, 0)).getTime(), at(2026, 12, 26, 9, 0).getTime());
  assert.equal(nextCronTime('0,30 9 * * *', at(2026, 12, 25, 9, 0)).getTime(), at(2026, 12, 25, 9, 30).getTime());
  assert.equal(nextCronTime('0 9 * * 1-5', at(2026, 12, 25, 10, 0)).getDay(), 1); // 金曜の次は月曜
  assert.equal(nextCronTime('0 9 * * 0', at(2026, 12, 25, 10, 0)).getDay(), 0);
  assert.equal(nextCronTime('0 9 * * 7', at(2026, 12, 25, 10, 0)).getDay(), 0); // 7も日曜
});

test('cron: 月末・うるう年・存在しない日', () => {
  // 毎月31日: 2月には無いので3月31日
  assert.equal(nextCronTime('0 0 31 * *', at(2026, 1, 31, 0, 0)).getTime(), at(2026, 3, 31).getTime());
  // 2月29日: 次のうるう年
  assert.equal(nextCronTime('0 0 29 2 *', at(2026, 3, 1)).getTime(), at(2028, 2, 29).getTime());
  // 2月30日は存在しない
  assert.equal(nextCronTime('0 0 30 2 *', at(2026, 1, 1)), null);
  // 年跨ぎ
  assert.equal(nextCronTime('0 0 1 1 *', at(2026, 12, 31, 23, 59)).getTime(), at(2027, 1, 1).getTime());
});

test('cron: 日と曜日の両指定はOR', () => {
  // 毎月1日 または 月曜
  const next = nextCronTime('0 9 1 * 1', at(2026, 12, 25, 10, 0)); // 2026-12-25は金曜
  assert.equal(next.getTime(), at(2026, 12, 28, 9, 0).getTime()); // 次の月曜が先
  assert.equal(cronMatches('0 9 1 * 1', at(2027, 1, 1, 9, 0)), true); // 1日（金曜）でも一致
  assert.equal(cronMatches('0 9 * * *', at(2026, 12, 25, 9, 0)), true);
  assert.equal(cronMatches('0 9 * * *', at(2026, 12, 25, 9, 1)), false);
});

test('cron: 不正な式はエラー', () => {
  assert.throws(() => parseCron('0 9 * *'), /5項目/);
  assert.throws(() => parseCron('60 * * * *'), /範囲外/);
  assert.throws(() => parseCron('*/0 * * * *'), /ステップ/);
  assert.throws(() => parseCron('a b c d e'), /不正/);
});

test('nextRunFor: once/daily/weekly', () => {
  const base = at(2026, 12, 25, 10, 0); // 金曜
  assert.equal(nextRunFor({ type: 'daily', time: '09:00' }, base).getTime(), at(2026, 12, 26, 9, 0).getTime());
  assert.equal(nextRunFor({ type: 'daily', time: '11:30' }, base).getTime(), at(2026, 12, 25, 11, 30).getTime());
  assert.equal(nextRunFor({ type: 'weekly', time: '09:00', days: [1] }, base).getTime(), at(2026, 12, 28, 9, 0).getTime());
  assert.equal(nextRunFor({ type: 'once', at: at(2026, 12, 26, 9).toISOString() }, base).getTime(), at(2026, 12, 26, 9).getTime());
  assert.equal(nextRunFor({ type: 'once', at: at(2026, 12, 24, 9).toISOString() }, base), null);
  assert.throws(() => nextRunFor({ type: 'weekly', time: '09:00', days: [7] }, base), /days/);
});

test('store: 登録・永続化・due判定・実行記録で次回へ進む', async () => {
  const file = tmpFile();
  const store = createSchedulerStore(file);
  const item = store.add({
    name: '朝タスク',
    target: { kind: 'task', instruction: '日報を作って' },
    schedule: { type: 'daily', time: '09:00' },
    now: at(2026, 12, 25, 8, 0),
  });
  assert.equal(new Date(item.nextRunAt).getTime(), at(2026, 12, 25, 9, 0).getTime());

  // 別インスタンスでも読める（永続化）
  const reopened = createSchedulerStore(file);
  assert.equal(reopened.list().length, 1);
  assert.equal(reopened.dueSchedules(at(2026, 12, 25, 8, 59)).length, 0);

  const due = reopened.dueSchedules(at(2026, 12, 25, 9, 0, ));
  assert.equal(due.length, 1);
  assert.equal(due[0].missed, false);

  const ran = [];
  const results = await reopened.processDue({
    now: at(2026, 12, 25, 9, 0),
    execute: async (s) => { ran.push(s.target.instruction); },
  });
  assert.deepEqual(ran, ['日報を作って']);
  assert.equal(results[0].status, 'completed');
  const after = reopened.get(item.id);
  assert.equal(after.runCount, 1);
  assert.equal(after.lastStatus, 'completed');
  assert.equal(new Date(after.nextRunAt).getTime(), at(2026, 12, 26, 9, 0).getTime());
  assert.equal(after.history.length, 1);
});

test('store: ミスした実行は skip / run-once で扱いが変わる', async () => {
  const file = tmpFile();
  const store = createSchedulerStore(file);
  const skipItem = store.add({
    target: { kind: 'reminder', title: '薬', channels: ['email'] },
    schedule: { type: 'daily', time: '09:00' },
    missed: 'skip',
    now: at(2026, 12, 25, 8, 0),
  });
  const runItem = store.add({
    target: { kind: 'macro', macroName: '朝の確認' },
    schedule: { type: 'daily', time: '09:00' },
    missed: 'run-once',
    now: at(2026, 12, 25, 8, 0),
  });

  // 3時間遅れで起動した想定
  const late = at(2026, 12, 25, 12, 0);
  const due = store.dueSchedules(late);
  assert.equal(due.length, 2);
  assert.ok(due.every((d) => d.missed));

  const ran = [];
  const results = await store.processDue({
    now: late,
    execute: async (s, { missed }) => { ran.push([s.target.kind, missed]); },
  });
  assert.deepEqual(ran, [['macro', true]]); // skip側は実行されない
  assert.equal(results.find((r) => r.id === skipItem.id).status, 'skipped');
  assert.equal(results.find((r) => r.id === runItem.id).status, 'completed');
  assert.equal(store.get(skipItem.id).skippedCount, 1);
  // どちらも次回は翌日（取りこぼし分を連打しない）
  assert.equal(new Date(store.get(skipItem.id).nextRunAt).getTime(), at(2026, 12, 26, 9, 0).getTime());
  assert.equal(new Date(store.get(runItem.id).nextRunAt).getTime(), at(2026, 12, 26, 9, 0).getTime());
});

test('store: onceは実行後に無効化、失敗も記録して次へ進む', async () => {
  const file = tmpFile();
  const store = createSchedulerStore(file);
  const once = store.add({
    target: { kind: 'task', instruction: '一回だけ' },
    schedule: { type: 'once', at: at(2026, 12, 25, 9, 0).toISOString() },
    now: at(2026, 12, 25, 8, 0),
  });
  const results = await store.processDue({
    now: at(2026, 12, 25, 9, 0),
    execute: async () => { throw new Error('実行失敗'); },
  });
  assert.equal(results[0].status, 'failed');
  const after = store.get(once.id);
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, null);
  assert.equal(after.lastError, '実行失敗');
  assert.equal(store.dueSchedules(at(2026, 12, 26)).length, 0);
  assert.equal(store.remove(once.id), true);
  assert.equal(store.remove(once.id), false);
});

test('store: 不正な登録はエラー', () => {
  const store = createSchedulerStore(tmpFile());
  assert.throws(() => store.add({ target: { kind: 'task' }, schedule: { type: 'daily', time: '09:00' } }), /instruction/);
  assert.throws(() => store.add({
    target: { kind: 'reminder', title: 'x', channels: ['sms'] },
    schedule: { type: 'daily', time: '09:00' },
  }), /チャネル/);
  assert.throws(() => store.add({
    target: { kind: 'task', instruction: 'x' },
    schedule: { type: 'daily', time: '09:00' },
    missed: 'retry',
  }), /missed/);
  assert.deepEqual(normalizeChannels('push, email,push'), ['push', 'email']);
});

test('notify: チャネル振り分けと失敗継続', async () => {
  const config = {
    notify: { push: true, email: false, webhook: true, alarm: true },
    mail: { enabled: true, host: 'smtp.example', from: 'a@example.com', to: 'b@example.com' },
    webhooks: [{ name: 'hook', url: 'https://example.invalid/hook' }],
    alarm: { enabled: true, seconds: 5, maxVolume: false },
  };
  const calls = [];
  const deps = {
    push: async () => { calls.push('push'); throw new Error('push失敗'); },
    sendMailImpl: async () => { calls.push('email'); return { ok: true }; },
    fireWebhooksImpl: async () => { calls.push('webhook'); return [{ name: 'hook', ok: true }]; },
    ringAlarmImpl: async () => { calls.push('alarm'); return { ok: true }; },
  };

  // 既定: emailはOFFなので送らない。pushが失敗しても他は送る。
  const results = await notify({ title: 'テスト', body: '本文' }, config, deps);
  assert.deepEqual(results.map((r) => r.channel), ['push', 'webhook', 'alarm']);
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /push失敗/);
  assert.equal(results[1].ok, true);
  assert.equal(results[2].ok, true);
  assert.deepEqual(calls.sort(), ['alarm', 'push', 'webhook']);

  // 明示指定が既定より優先
  const only = await notify({ title: 'テスト', channels: ['email'] }, config, deps);
  assert.deepEqual(only.map((r) => [r.channel, r.ok]), [['email', true]]);
});

test('notify: 未接続・無効チャネルはスキップ理由を返す', async () => {
  const results = await notify(
    { title: 'テスト', channels: ['push', 'email', 'webhook', 'alarm'] },
    { mail: { enabled: false }, webhooks: [], alarm: { enabled: false } },
    {},
  );
  assert.ok(results.every((r) => !r.ok && r.skipped && r.reason));
  assert.deepEqual(resolveChannels(null, {}), ['push', 'webhook', 'alarm']);
  assert.deepEqual(resolveChannels(['email'], { notify: { email: false } }), ['email']);
});

test('notifyReminder: reminder.channels を使う', async () => {
  const sent = [];
  const results = await notifyReminder(
    { title: '免許更新', dueAt: at(2026, 12, 26, 9).toISOString(), channels: ['push'] },
    {},
    { push: async (p) => { sent.push(p); return { ok: true }; } },
  );
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.match(sent[0].title, /免許更新/);
});
