// タスクキュー: JSONファイル保存、優先度順の直列実行、夜間ウィンドウ判定。
// 夜間無人実行(v0.5)用。実行系は execute 注入式で、失敗タスクは記録して次へ進む。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function toDate(value, label = '日時') {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`${label}が不正です: ${value}`);
  return d;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// execute の戻り値をJSON保存できる形にする。保存できないものは文字列化する。
function jsonSafe(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

// 実行順: 優先度の高い順、同優先度は投入順(FIFO)。
function byExecutionOrder(a, b) {
  return (b.priority - a.priority)
    || (new Date(a.createdAt) - new Date(b.createdAt));
}

export function createTaskQueue(file) {
  if (!file) throw new Error('キューファイルのパスが必要です');
  let running = false;

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error(`キューファイルが不正です: ${file}`);
    return data;
  }

  function save(items) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }

  function update(id, patch) {
    const items = load();
    const item = items.find((t) => t.id === id);
    if (!item) return null;
    Object.assign(item, patch, { updatedAt: new Date().toISOString() });
    save(items);
    return clone(item);
  }

  const queue = {
    enqueue({ instruction, workspace = '', priority = 0, notBefore = null } = {}) {
      if (!instruction?.trim()) throw new Error('instructionが必要です');
      if (!Number.isFinite(Number(priority))) throw new Error(`priorityが不正です: ${priority}`);
      const now = new Date().toISOString();
      const item = {
        id: crypto.randomUUID(),
        instruction: instruction.trim(),
        workspace: workspace || '',
        priority: Number(priority),
        notBefore: notBefore ? toDate(notBefore, 'notBefore').toISOString() : null,
        status: 'queued',
        attempts: 0,
        result: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
      };
      const items = load();
      items.push(item);
      save(items);
      return clone(item);
    },

    // 実行順(優先度→投入順)で返す。status指定で絞り込み可。
    list({ status } = {}) {
      return load()
        .filter((t) => !status || t.status === status)
        .sort(byExecutionOrder)
        .map(clone);
    },

    get(id) {
      const item = load().find((t) => t.id === id);
      return item ? clone(item) : null;
    },

    // 待機中のみキャンセル可。実行中・完了済みは false。
    cancel(id) {
      const items = load();
      const item = items.find((t) => t.id === id);
      if (!item || item.status !== 'queued') return false;
      item.status = 'cancelled';
      item.finishedAt = new Date().toISOString();
      item.updatedAt = item.finishedAt;
      save(items);
      return true;
    },

    // プロセス再起動時の復旧: running のまま残ったタスクを queued に戻す。
    recover() {
      const items = load();
      let recovered = 0;
      for (const item of items) {
        if (item.status === 'running') {
          item.status = 'queued';
          item.startedAt = null;
          item.updatedAt = new Date().toISOString();
          recovered += 1;
        }
      }
      if (recovered) save(items);
      return recovered;
    },

    /**
     * 直列実行。execute(task) を注入する。
     * - 優先度順、notBefore が未来のものはスキップして次へ
     * - 失敗しても全体は止めず、記録して次のタスクへ
     * - maxTasks 件まで / until(日時) を過ぎたら新規開始しない
     * - shouldStop() が true を返したら新規開始しない(実行中は最後まで)
     * 戻り値: { completed, failed, stoppedReason, results }
     */
    async runQueue({ execute, maxTasks = Infinity, until = null, onEvent, shouldStop, now = () => new Date() } = {}) {
      if (typeof execute !== 'function') throw new Error('execute関数が必要です');
      if (running) throw new Error('キューは既に実行中です');
      const deadline = until ? toDate(until, 'until').getTime() : null;
      const emit = (event) => {
        try { onEvent?.(event); } catch { /* 通知側の例外で止めない */ }
      };
      running = true;
      const summary = { completed: 0, failed: 0, stoppedReason: 'empty', results: [] };
      try {
        emit({ type: 'queue.started' });
        for (;;) {
          if (summary.completed + summary.failed >= maxTasks) {
            summary.stoppedReason = 'maxTasks';
            break;
          }
          if (deadline !== null && toDate(now()).getTime() >= deadline) {
            summary.stoppedReason = 'until';
            break;
          }
          if (shouldStop && await shouldStop()) {
            summary.stoppedReason = 'shouldStop';
            break;
          }
          const t = toDate(now()).getTime();
          const next = load()
            .filter((item) => item.status === 'queued')
            .filter((item) => !item.notBefore || new Date(item.notBefore).getTime() <= t)
            .sort(byExecutionOrder)[0];
          if (!next) {
            summary.stoppedReason = 'empty';
            break;
          }

          const started = update(next.id, {
            status: 'running',
            attempts: (next.attempts || 0) + 1,
            startedAt: new Date().toISOString(),
            error: null,
          });
          emit({ type: 'task.started', task: started });
          try {
            const result = await execute(clone(started));
            const done = update(next.id, {
              status: 'completed',
              result: jsonSafe(result),
              finishedAt: new Date().toISOString(),
            });
            summary.completed += 1;
            summary.results.push({ id: next.id, status: 'completed' });
            emit({ type: 'task.completed', task: done });
          } catch (err) {
            const message = err?.message || String(err);
            const failed = update(next.id, {
              status: 'failed',
              error: message,
              finishedAt: new Date().toISOString(),
            });
            summary.failed += 1;
            summary.results.push({ id: next.id, status: 'failed', error: message });
            emit({ type: 'task.failed', task: failed, error: message });
          }
        }
      } finally {
        running = false;
        emit({ type: 'queue.finished', summary: clone(summary) });
      }
      return summary;
    },
  };

  return queue;
}

// スタンドアロン版: runQueue(queue, opts) または runQueue({ queue, ...opts })
export function runQueue(queueOrOptions, maybeOptions) {
  if (queueOrOptions && typeof queueOrOptions.runQueue === 'function') {
    return queueOrOptions.runQueue(maybeOptions || {});
  }
  const { queue, ...options } = queueOrOptions || {};
  if (!queue || typeof queue.runQueue !== 'function') {
    throw new Error('runQueueにはキュー(createTaskQueueの戻り値)が必要です');
  }
  return queue.runQueue(options);
}

// ---- 夜間ウィンドウ ----

function parseTimeOfDay(value, label) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!m) throw new Error(`${label}はHH:MM形式で指定してください: ${value}`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`${label}が不正です: ${value}`);
  return h * 60 + min;
}

function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
}

// start <= now < end。start > end の場合は日跨ぎ(例 23:00〜07:00)。
// start === end は24時間ウィンドウとして扱う。
export function isWithinWindow(now = new Date(), { start = '23:00', end = '07:00' } = {}) {
  const s = parseTimeOfDay(start, 'start');
  const e = parseTimeOfDay(end, 'end');
  if (s === e) return true;
  const t = minutesOfDay(toDate(now));
  return s < e ? (t >= s && t < e) : (t >= s || t < e);
}

// ウィンドウ終了までの残り分(切り上げ)。ウィンドウ外なら0。
export function minutesUntilWindowEnd(now = new Date(), { start = '23:00', end = '07:00' } = {}) {
  const date = toDate(now);
  if (!isWithinWindow(date, { start, end })) return 0;
  const e = parseTimeOfDay(end, 'end');
  let remain = e - minutesOfDay(date);
  if (remain <= 0) remain += 24 * 60;
  return Math.ceil(remain);
}

export const windowRemainingMinutes = minutesUntilWindowEnd;
