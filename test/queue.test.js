import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTaskQueue,
  runQueue,
  isWithinWindow,
  minutesUntilWindowEnd,
} from '../src/queue.js';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-queue-'));
  return path.join(dir, 'queue.json');
}

test('enqueue/list/cancelと原子的書き込み', () => {
  const file = tmpFile();
  const queue = createTaskQueue(file);
  const a = queue.enqueue({ instruction: '低優先', workspace: '/tmp/a', priority: 1 });
  const b = queue.enqueue({ instruction: '高優先', priority: 10 });
  const c = queue.enqueue({ instruction: '通常' });
  assert.ok(a.id && a.createdAt);
  assert.equal(a.status, 'queued');
  assert.equal(a.workspace, '/tmp/a');
  // 優先度順、同優先度は投入順
  assert.deepEqual(queue.list().map((t) => t.id), [b.id, a.id, c.id]);
  assert.deepEqual(queue.list({ status: 'queued' }).length, 3);
  assert.equal(queue.get(b.id).instruction, '高優先');
  assert.throws(() => queue.enqueue({ instruction: '  ' }), /instruction/);
  assert.throws(() => queue.enqueue({ instruction: 'x', notBefore: 'bogus' }), /notBefore/);

  assert.equal(queue.cancel(a.id), true);
  assert.equal(queue.get(a.id).status, 'cancelled');
  assert.equal(queue.cancel(a.id), false); // 済んだものは不可
  assert.equal(queue.cancel('no-such-id'), false);
  // 別インスタンスでも読める(永続化されている)
  assert.equal(createTaskQueue(file).list().length, 3);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['queue.json']);
});

test('runQueue: 優先度順に直列実行し、結果を保存する', async () => {
  const queue = createTaskQueue(tmpFile());
  queue.enqueue({ instruction: '後', priority: 0 });
  queue.enqueue({ instruction: '先', priority: 5 });
  const order = [];
  const events = [];
  const summary = await queue.runQueue({
    execute: async (task) => { order.push(task.instruction); return { done: task.instruction }; },
    onEvent: (e) => events.push(e.type),
  });
  assert.deepEqual(order, ['先', '後']);
  assert.equal(summary.completed, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.stoppedReason, 'empty');
  const done = queue.list({ status: 'completed' });
  assert.equal(done.length, 2);
  assert.deepEqual(done.find((t) => t.instruction === '先').result, { done: '先' });
  assert.equal(done[0].attempts, 1);
  assert.ok(done[0].startedAt && done[0].finishedAt);
  assert.deepEqual(events, [
    'queue.started', 'task.started', 'task.completed',
    'task.started', 'task.completed', 'queue.finished',
  ]);
});

test('runQueue: 失敗タスクは記録して次へ進む', async () => {
  const queue = createTaskQueue(tmpFile());
  const bad = queue.enqueue({ instruction: '失敗する', priority: 10 });
  const good = queue.enqueue({ instruction: '成功する', priority: 0 });
  const summary = await runQueue(queue, {
    execute: async (task) => {
      if (task.id === bad.id) throw new Error('boom');
      return 'ok';
    },
  });
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(queue.get(bad.id).status, 'failed');
  assert.equal(queue.get(bad.id).error, 'boom');
  assert.equal(queue.get(good.id).status, 'completed');
  assert.equal(queue.get(good.id).result, 'ok');
});

test('runQueue: notBefore未来分はスキップする', async () => {
  const queue = createTaskQueue(tmpFile());
  const future = queue.enqueue({
    instruction: '未来', priority: 100, notBefore: new Date(Date.now() + 3600_000),
  });
  queue.enqueue({ instruction: '今すぐ', priority: 0 });
  const ran = [];
  const summary = await queue.runQueue({
    execute: async (task) => { ran.push(task.instruction); },
  });
  assert.deepEqual(ran, ['今すぐ']);
  assert.equal(summary.stoppedReason, 'empty');
  assert.equal(queue.get(future.id).status, 'queued'); // 残る
});

test('runQueue: maxTasks / until / shouldStop で新規開始を止める', async () => {
  const q1 = createTaskQueue(tmpFile());
  q1.enqueue({ instruction: '1' });
  q1.enqueue({ instruction: '2' });
  q1.enqueue({ instruction: '3' });
  const s1 = await q1.runQueue({ execute: async () => {}, maxTasks: 2 });
  assert.equal(s1.completed, 2);
  assert.equal(s1.stoppedReason, 'maxTasks');
  assert.equal(q1.list({ status: 'queued' }).length, 1);

  const q2 = createTaskQueue(tmpFile());
  q2.enqueue({ instruction: '1' });
  const s2 = await q2.runQueue({
    execute: async () => { throw new Error('実行されてはいけない'); },
    until: new Date(Date.now() - 1000),
  });
  assert.equal(s2.completed + s2.failed, 0);
  assert.equal(s2.stoppedReason, 'until');

  const q3 = createTaskQueue(tmpFile());
  q3.enqueue({ instruction: '1' });
  q3.enqueue({ instruction: '2' });
  let count = 0;
  const s3 = await q3.runQueue({
    execute: async () => { count += 1; },
    shouldStop: () => count >= 1,
  });
  assert.equal(s3.completed, 1);
  assert.equal(s3.stoppedReason, 'shouldStop');
  assert.equal(q3.list({ status: 'queued' }).length, 1);
});

test('recover: runningのまま残ったタスクをqueuedへ戻す', async () => {
  const file = tmpFile();
  const queue = createTaskQueue(file);
  const task = queue.enqueue({ instruction: '中断された' });
  // プロセスが落ちた状態を再現
  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  items[0].status = 'running';
  items[0].attempts = 1;
  items[0].startedAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(items));

  const reopened = createTaskQueue(file);
  assert.equal(reopened.recover(), 1);
  assert.equal(reopened.get(task.id).status, 'queued');
  assert.equal(reopened.get(task.id).attempts, 1); // 試行回数は保持
  assert.equal(reopened.recover(), 0); // 二度目は対象なし

  const summary = await reopened.runQueue({ execute: async () => '再開成功' });
  assert.equal(summary.completed, 1);
  assert.equal(reopened.get(task.id).attempts, 2);
});

test('夜間ウィンドウ判定(日跨ぎ)と残り分', () => {
  const w = { start: '23:00', end: '07:00' };
  assert.equal(isWithinWindow(new Date('2026-12-25T22:59:00'), w), false);
  assert.equal(isWithinWindow(new Date('2026-12-25T23:00:00'), w), true); // 開始含む
  assert.equal(isWithinWindow(new Date('2026-12-26T00:30:00'), w), true);
  assert.equal(isWithinWindow(new Date('2026-12-26T06:59:00'), w), true);
  assert.equal(isWithinWindow(new Date('2026-12-26T07:00:00'), w), false); // 終了含まない
  assert.equal(isWithinWindow(new Date('2026-12-25T12:00:00'), w), false);

  assert.equal(minutesUntilWindowEnd(new Date('2026-12-25T23:00:00'), w), 480);
  assert.equal(minutesUntilWindowEnd(new Date('2026-12-26T06:30:00'), w), 30);
  assert.equal(minutesUntilWindowEnd(new Date('2026-12-26T06:59:30'), w), 1);
  assert.equal(minutesUntilWindowEnd(new Date('2026-12-25T12:00:00'), w), 0); // ウィンドウ外

  // 日跨ぎでないウィンドウ
  const day = { start: '09:00', end: '17:00' };
  assert.equal(isWithinWindow(new Date('2026-12-25T09:00:00'), day), true);
  assert.equal(isWithinWindow(new Date('2026-12-25T17:00:00'), day), false);
  assert.equal(minutesUntilWindowEnd(new Date('2026-12-25T16:00:00'), day), 60);

  // start === end は24時間
  assert.equal(isWithinWindow(new Date('2026-12-25T12:00:00'), { start: '00:00', end: '00:00' }), true);

  assert.throws(() => isWithinWindow(new Date(), { start: '25:00', end: '07:00' }), /start/);
  assert.throws(() => isWithinWindow(new Date(), { start: '23:00', end: '7時' }), /end/);
});
