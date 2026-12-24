import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireWebhooks, decideWebhook, renderTemplate, redactHeaders } from '../src/webhook.js';
import { createReminderStore, parseReminderText } from '../src/reminders.js';

// ---------- webhook ----------

test('テンプレート置換', () => {
  assert.equal(renderTemplate('{{event}}: {{summary}}', { event: 'done', summary: '完了' }), 'done: 完了');
  assert.equal(renderTemplate('{{missing}}x', {}), 'x');
  assert.equal(renderTemplate('{{task.id}}', { task: { id: 'abc' } }), 'abc');
});

test('decideWebhook: deny最優先、未設定はprompt', () => {
  const hook = { name: 'mattermost', url: 'https://example.com/hook' };
  assert.equal(decideWebhook(hook, undefined).decision, 'prompt');
  assert.equal(decideWebhook(hook, { webhooks: { default: 'allow' } }).decision, 'allow');
  assert.equal(decideWebhook(hook, { webhooks: { default: 'allow', byName: { mattermost: 'deny' } } }).decision, 'deny');
  assert.equal(decideWebhook(hook, { webhooks: { default: 'allow', byHost: { 'example.com': 'prompt' } } }).decision, 'prompt');
  assert.equal(decideWebhook({ ...hook, permission: 'allow' }, { webhooks: { default: 'prompt' } }).decision, 'prompt');
});

test('fireWebhooks: 対象イベントのみ発火し本文を置換', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };
  const hooks = [
    { name: 'a', url: 'https://example.com/a', method: 'POST', headers: { Authorization: 'Bearer secret123' }, bodyTemplate: '{"text":"{{event}} {{summary}}"}', events: ['task.completed'], enabled: true },
    { name: 'b', url: 'https://example.com/b', events: ['task.failed'], enabled: true },
    { name: 'c', url: 'https://example.com/c', events: ['*'], enabled: false },
  ];
  const results = await fireWebhooks(hooks, 'task.completed', { summary: 'やった' }, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.body, '{"text":"task.completed やった"}');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret123');
  assert.deepEqual(results.map((r) => [r.name, r.ok, !!r.skipped]), [['a', true, false], ['b', false, true], ['c', false, true]]);
  assert.ok(!JSON.stringify(results).includes('secret123'));
});

test('fireWebhooks: 失敗しても例外を投げずリトライ上限で止まる', async () => {
  let count = 0;
  const fetchImpl = async () => { count++; throw new Error('connect ECONNREFUSED secret123'); };
  const hooks = [{ name: 'x', url: 'https://example.com/x', headers: { 'X-Api-Key': 'secret123' }, events: [] }];
  const results = await fireWebhooks(hooks, 'task.failed', {}, { fetchImpl, maxRetries: 2, retryDelayMs: 0 });
  assert.equal(count, 3);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].attempts, 3);
  assert.ok(!results[0].error.includes('secret123'));
});

test('fireWebhooks: 5xxはリトライ、4xxは即失敗', async () => {
  let n = 0;
  const flaky = async () => (++n < 3 ? { ok: false, status: 500 } : { ok: true, status: 200 });
  const r1 = await fireWebhooks([{ name: 'f', url: 'https://e.com', events: [] }], 'e', {}, { fetchImpl: flaky, retryDelayMs: 0 });
  assert.equal(r1[0].ok, true);
  assert.equal(r1[0].attempts, 3);

  let m = 0;
  const bad = async () => { m++; return { ok: false, status: 400 }; };
  const r2 = await fireWebhooks([{ name: 'f', url: 'https://e.com', events: [] }], 'e', {}, { fetchImpl: bad, retryDelayMs: 0 });
  assert.equal(r2[0].ok, false);
  assert.equal(m, 1);
});

test('fireWebhooks: 権限deny/prompt承認なしはスキップ', async () => {
  let count = 0;
  const fetchImpl = async () => { count++; return { ok: true, status: 200 }; };
  const hooks = [{ name: 'a', url: 'https://example.com/a', events: [] }];
  const denied = await fireWebhooks(hooks, 'e', {}, { fetchImpl, settings: { webhooks: { default: 'deny' } } });
  assert.equal(denied[0].skipped, true);
  const noApproval = await fireWebhooks(hooks, 'e', {}, { fetchImpl, settings: { webhooks: { default: 'prompt' } } });
  assert.equal(noApproval[0].skipped, true);
  const approved = await fireWebhooks(hooks, 'e', {}, {
    fetchImpl,
    settings: { webhooks: { default: 'prompt' } },
    requestApproval: async () => true,
  });
  assert.equal(approved[0].ok, true);
  assert.equal(count, 1);
});

test('redactHeaders', () => {
  assert.deepEqual(
    redactHeaders({ Authorization: 'Bearer x', 'Content-Type': 'application/json', 'X-Token': 'y' }),
    { Authorization: '***', 'Content-Type': 'application/json', 'X-Token': '***' },
  );
});

// ---------- reminders ----------

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-rem-'));
  return { store: createReminderStore(path.join(dir, 'reminders.json')), dir };
}

test('リマインドCRUDとdue判定', () => {
  const { store, dir } = tmpStore();
  try {
    const now = new Date('2026-12-25T08:00:00');
    const a = store.add({ title: '免許更新', dueAt: '2026-12-25T09:00:00' });
    store.add({ title: '過去', dueAt: '2026-12-25T07:00:00' });
    assert.equal(store.list().length, 2);
    assert.deepEqual(store.dueReminders(now).map((r) => r.title), ['過去']);
    store.update(a.id, { title: '免許更新と住所変更' });
    assert.equal(store.get(a.id).title, '免許更新と住所変更');
    assert.equal(store.remove(a.id), true);
    assert.equal(store.list().length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snooze中はdueに出ない', () => {
  const { store, dir } = tmpStore();
  try {
    const item = store.add({ title: '薬', dueAt: '2026-12-25T08:00:00' });
    store.snooze(item.id, 30, new Date('2026-12-25T08:00:00'));
    assert.equal(store.dueReminders(new Date('2026-12-25T08:10:00')).length, 0);
    assert.equal(store.dueReminders(new Date('2026-12-25T08:31:00')).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('繰り返しは完了時に次回生成（過去分は飛ばす）', () => {
  const { store, dir } = tmpStore();
  try {
    const daily = store.add({ title: '日報', dueAt: '2026-12-20T08:00:00', repeat: 'daily' });
    const { completed, next } = store.complete(daily.id, new Date('2026-12-25T09:00:00'));
    assert.equal(completed.done, true);
    assert.equal(new Date(next.dueAt).getDate(), 26);
    assert.equal(next.done, false);

    const weekly = store.add({ title: '定例', dueAt: '2026-12-27T08:00:00', repeat: { days: 5 } });
    const r2 = store.complete(weekly.id, new Date('2026-12-27T09:00:00'));
    assert.equal(new Date(r2.next.dueAt).getDate(), 1); // 2027-01-01

    const once = store.add({ title: '一回だけ', dueAt: '2026-12-25T10:00:00' });
    assert.equal(store.complete(once.id).next, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('parseReminderText', () => {
  const now = new Date('2026-12-25T08:00:00');
  const a = parseReminderText('明日9時に免許更新', now);
  assert.equal(a.title, '免許更新');
  assert.equal(new Date(a.dueAt).getDate(), 26);
  assert.equal(new Date(a.dueAt).getHours(), 9);

  const b = parseReminderText('30分後に薬を飲む', now);
  assert.equal(b.title, '薬を飲む');
  assert.equal(new Date(b.dueAt).getMinutes(), 30);

  const c = parseReminderText('免許更新を明後日14時30分にリマインドして', now);
  assert.equal(c.title, '免許更新');
  assert.equal(new Date(c.dueAt).getDate(), 27);
  assert.equal(new Date(c.dueAt).getHours(), 14);
  assert.equal(new Date(c.dueAt).getMinutes(), 30);

  const d = parseReminderText('2時間後に会議', now);
  assert.equal(new Date(d.dueAt).getHours(), 10);

  assert.equal(parseReminderText('ただのメモ', now), null);
});
