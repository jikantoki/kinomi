import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoogleWatcher, summarizeDigest } from '../src/google-watch.js';

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-gwatch-'));
  return path.join(dir, 'state.json');
}

test('新着メール検出と重複抑制（stateFile永続化）', async () => {
  const stateFile = tmpState();
  const events = [];
  let mails = [{ id: 'm1', subject: '請求書' }];
  const w = createGoogleWatcher({
    checkGmail: async () => mails,
    onEvent: (e) => events.push(e),
    stateFile,
  });
  await w.checkNow();
  await w.checkNow(); // 同じメールは再通知しない
  assert.equal(events.filter((e) => e.type === 'gmail.new').length, 1);
  assert.equal(events[0].items[0].id, 'm1');

  mails = [{ id: 'm1' }, { id: 'm2', subject: '新着' }];
  await w.checkNow();
  const news = events.filter((e) => e.type === 'gmail.new');
  assert.equal(news.length, 2);
  assert.deepEqual(news[1].items.map((m) => m.id), ['m2']);

  // 別インスタンスでもstateFileから既読を引き継ぐ
  const events2 = [];
  const w2 = createGoogleWatcher({
    checkGmail: async () => mails,
    onEvent: (e) => events2.push(e),
    stateFile,
  });
  await w2.checkNow();
  assert.equal(events2.length, 0);
});

test('直近予定の事前通知（soonMinutes内のみ・重複なし）', async () => {
  const now = new Date('2026-12-25T09:00:00');
  const events = [];
  const cal = [
    { id: 'e1', summary: '定例', start: '2026-12-25T09:20:00' },
    { id: 'e2', summary: '遠い予定', start: '2026-12-25T15:00:00' },
    { id: 'e3', summary: '過ぎた予定', start: '2026-12-25T08:00:00' },
  ];
  const w = createGoogleWatcher({
    checkCalendar: async () => cal,
    onEvent: (e) => events.push(e),
    soonMinutes: 30,
    now: () => now,
  });
  const r1 = await w.checkNow();
  assert.deepEqual(r1.soonEvents.map((e) => e.id), ['e1']);
  const r2 = await w.checkNow();
  assert.equal(r2.soonEvents.length, 0);
  assert.equal(events.filter((e) => e.type === 'calendar.soon').length, 1);
});

test('エラーでも例外を投げず継続し、指数バックオフする', async () => {
  const events = [];
  let fail = true;
  const w = createGoogleWatcher({
    intervalMinutes: 15,
    maxBackoffMinutes: 60,
    checkGmail: async () => { if (fail) throw new Error('API 503'); return [{ id: 'm9' }]; },
    onEvent: (e) => events.push(e),
  });
  const r1 = await w.checkNow();
  assert.equal(r1.errors.length, 1);
  assert.equal(r1.nextDelayMs, 30 * 60_000); // 15 * 2^1
  const r2 = await w.checkNow();
  assert.equal(r2.nextDelayMs, 60 * 60_000); // 15 * 2^2 = 60（上限）
  const r3 = await w.checkNow();
  assert.equal(r3.nextDelayMs, 60 * 60_000); // 上限で頭打ち
  assert.equal(events.filter((e) => e.type === 'error').length, 3);

  fail = false;
  const r4 = await w.checkNow();
  assert.equal(r4.errors.length, 0);
  assert.equal(r4.nextDelayMs, 15 * 60_000); // 成功で通常間隔へ
  assert.equal(r4.newMails.length, 1);
});

test('start/stopとタイマー注入', async () => {
  const scheduled = [];
  let tick = null;
  const w = createGoogleWatcher({
    intervalMinutes: 10,
    checkGmail: async () => [],
    setTimeoutImpl: (fn, ms) => { scheduled.push(ms); tick = fn; return { unref() {} }; },
    clearTimeoutImpl: () => {},
  });
  await w.start();
  assert.equal(w.running, true);
  assert.deepEqual(scheduled, [10 * 60_000]);
  await tick(); // 次回チェックが走り、再スケジュールされる
  assert.equal(scheduled.length, 2);
  w.stop();
  assert.equal(w.running, false);
});

test('summarizeDigest', () => {
  const md = summarizeDigest({
    date: new Date('2026-12-25T08:00:00'),
    mails: [
      { id: '1', subject: '請求書の支払期限', from: 'a@example.com', unread: true },
      { id: '2', subject: 'お知らせ', unread: true },
      { id: '3', subject: '既読', unread: false },
    ],
    events: [
      { id: 'e2', summary: '昼会', start: '2026-12-25T12:00:00' },
      { id: 'e1', summary: '朝会', start: '2026-12-25T09:00:00', location: '会議室' },
    ],
  });
  assert.match(md, /ダイジェスト 2026-12-25/);
  assert.match(md, /未読 2件/);
  assert.match(md, /⚠️ 請求書の支払期限/);
  assert.match(md, /重要そうなメールが 1件/);
  assert.ok(md.indexOf('09:00 朝会') < md.indexOf('12:00 昼会'));
  assert.match(md, /@ 会議室/);

  const empty = summarizeDigest({ mails: [], events: [] });
  assert.match(empty, /未読メールはありません/);
  assert.match(empty, /予定はありません/);
});
