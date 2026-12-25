// スケジューリング: cron式（簡易サブセット）/一回限り/毎日/毎週の登録とdue判定。
// 実行対象は task（指示文）/ macro（名前）/ reminder（通知）。
// 実行自体は execute 注入式で、ここは「いつ・何を・ミスしたらどうするか」だけを持つ。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SCHEDULE_TARGET_KINDS = ['task', 'macro', 'reminder'];
export const NOTIFY_CHANNEL_NAMES = ['push', 'email', 'webhook', 'alarm'];
export const MISSED_POLICIES = ['skip', 'run-once'];
// due時刻からこの時間以内なら「ミス」ではなく通常の遅延として実行する。
export const DEFAULT_MISSED_GRACE_MS = 60_000;

function toDate(value, label = '日時') {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`${label}が不正です: ${value}`);
  return d;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function normalizeChannels(channels) {
  if (channels == null) return null;
  const list = Array.isArray(channels) ? channels : String(channels).split(',');
  const out = [];
  for (const c of list) {
    const name = String(c).trim().toLowerCase();
    if (!name) continue;
    if (!NOTIFY_CHANNEL_NAMES.includes(name)) {
      throw new Error(`通知チャネルが不正です: ${c}（${NOTIFY_CHANNEL_NAMES.join('/')}）`);
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

// ---- cron式（分 時 日 月 曜日） ----
// 対応: * / */n / 数値 / 範囲 a-b / 範囲ステップ a-b/n / リスト a,b,c。曜日は0-7（0と7が日曜）。
const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
];

function parseCronField(text, field) {
  const values = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`cron式の${field.name}が不正です: ${text}`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`cron式の${field.name}のステップが不正です: ${text}`);
    let lo;
    let hi;
    if (m[1] === '*') {
      lo = field.min;
      hi = field.max;
    } else if (m[1].includes('-')) {
      [lo, hi] = m[1].split('-').map(Number);
    } else {
      lo = Number(m[1]);
      hi = m[2] ? field.max : lo; // "2/5" は 2 から最大値まで、の慣習
    }
    if (lo < field.min || hi > field.max || lo > hi) {
      throw new Error(`cron式の${field.name}が範囲外です: ${text}（${field.min}-${field.max}）`);
    }
    for (let v = lo; v <= hi; v += step) {
      values.add(field.name === 'dayOfWeek' && v === 7 ? 0 : v);
    }
  }
  return values;
}

export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron式は「分 時 日 月 曜日」の5項目で指定してください: ${expr}`);
  }
  const parsed = { expr: parts.join(' ') };
  CRON_FIELDS.forEach((field, i) => {
    parsed[field.name] = parseCronField(parts[i], field);
    parsed[`${field.name}Restricted`] = parts[i] !== '*';
  });
  return parsed;
}

function cronDayMatches(parsed, date) {
  const domOk = parsed.dayOfMonth.has(date.getDate());
  const dowOk = parsed.dayOfWeek.has(date.getDay());
  // 標準cronの慣習: 日と曜日の両方が指定されていたらOR、片方だけならその条件のみ。
  if (parsed.dayOfMonthRestricted && parsed.dayOfWeekRestricted) return domOk || dowOk;
  if (parsed.dayOfMonthRestricted) return domOk;
  if (parsed.dayOfWeekRestricted) return dowOk;
  return true;
}

export function cronMatches(exprOrParsed, date) {
  const parsed = typeof exprOrParsed === 'string' ? parseCron(exprOrParsed) : exprOrParsed;
  const d = toDate(date);
  return parsed.minute.has(d.getMinutes())
    && parsed.hour.has(d.getHours())
    && parsed.month.has(d.getMonth() + 1)
    && cronDayMatches(parsed, d);
}

// from より後の直近の一致時刻（分単位、秒は0）。5年以内に無ければ null（例: 2月30日）。
export function nextCronTime(exprOrParsed, from = new Date()) {
  const parsed = typeof exprOrParsed === 'string' ? parseCron(exprOrParsed) : exprOrParsed;
  const start = toDate(from);
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate(),
    start.getHours(), start.getMinutes() + 1, 0, 0);
  const limit = new Date(start.getFullYear() + 5, start.getMonth(), start.getDate());
  while (d <= limit) {
    if (!parsed.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
    } else if (!cronDayMatches(parsed, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
    } else if (!parsed.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
    } else if (!parsed.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
    } else {
      return new Date(d);
    }
  }
  return null;
}

// ---- スケジュール仕様 ----
// { type:'cron', expr } | { type:'once', at } | { type:'daily', time:'HH:MM' }
// | { type:'weekly', time:'HH:MM', days:[0-6] }（0=日曜）

function parseTimeOfDay(value, label = '時刻') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) throw new Error(`${label}はHH:MM形式で指定してください: ${value}`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`${label}が不正です: ${value}`);
  return { hour, minute };
}

export function validateScheduleSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('scheduleが必要です');
  switch (spec.type) {
    case 'cron':
      parseCron(spec.expr);
      return { type: 'cron', expr: String(spec.expr).trim().split(/\s+/).join(' ') };
    case 'once':
      return { type: 'once', at: toDate(spec.at, 'at').toISOString() };
    case 'daily': {
      const { hour, minute } = parseTimeOfDay(spec.time);
      return { type: 'daily', time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
    }
    case 'weekly': {
      const { hour, minute } = parseTimeOfDay(spec.time);
      const days = [...new Set((spec.days || []).map(Number))];
      if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
        throw new Error(`weeklyのdaysは0-6（0=日曜）の配列で指定してください: ${JSON.stringify(spec.days)}`);
      }
      return {
        type: 'weekly',
        time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        days: days.sort((a, b) => a - b),
      };
    }
    default:
      throw new Error(`schedule.typeが不正です: ${spec.type}（cron/once/daily/weekly）`);
  }
}

// from より後の次回実行時刻。onceで過去なら null。
export function nextRunFor(spec, from = new Date()) {
  const s = validateScheduleSpec(spec);
  const base = toDate(from);
  if (s.type === 'once') {
    const at = new Date(s.at);
    return at > base ? at : null;
  }
  if (s.type === 'cron') return nextCronTime(s.expr, base);
  const { hour, minute } = parseTimeOfDay(s.time);
  for (let offset = 0; offset <= 7; offset++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, hour, minute, 0, 0);
    if (d <= base) continue;
    if (s.type === 'weekly' && !s.days.includes(d.getDay())) continue;
    return d;
  }
  return null;
}

export function describeSchedule(spec) {
  const s = validateScheduleSpec(spec);
  const dow = ['日', '月', '火', '水', '木', '金', '土'];
  switch (s.type) {
    case 'cron': return `cron ${s.expr}`;
    case 'once': return `一回限り ${new Date(s.at).toLocaleString('ja-JP')}`;
    case 'daily': return `毎日 ${s.time}`;
    case 'weekly': return `毎週 ${s.days.map((d) => dow[d]).join('・')}曜 ${s.time}`;
    default: return JSON.stringify(s);
  }
}

function validateTarget(target) {
  if (!target || !SCHEDULE_TARGET_KINDS.includes(target.kind)) {
    throw new Error(`target.kindが不正です: ${target?.kind}（${SCHEDULE_TARGET_KINDS.join('/')}）`);
  }
  const out = { kind: target.kind };
  if (target.kind === 'task') {
    if (!target.instruction?.trim()) throw new Error('taskにはinstructionが必要です');
    out.instruction = target.instruction.trim();
    if (target.workspace) out.workspace = String(target.workspace);
  } else if (target.kind === 'macro') {
    if (!target.macroName?.trim()) throw new Error('macroにはmacroNameが必要です');
    out.macroName = target.macroName.trim();
    if (target.params) out.params = clone(target.params);
  } else {
    if (!target.title?.trim()) throw new Error('reminderにはtitleが必要です');
    out.title = target.title.trim();
    if (target.body) out.body = String(target.body);
  }
  const channels = normalizeChannels(target.channels);
  if (channels) out.channels = channels;
  return out;
}

// ---- 永続化ストア ----

export function createSchedulerStore(file) {
  if (!file) throw new Error('スケジューラファイルのパスが必要です');

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error(`スケジューラファイルが不正です: ${file}`);
    return data;
  }

  function save(items) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }

  function advance(item, from) {
    if (item.schedule.type === 'once') {
      item.nextRunAt = null;
      item.enabled = false;
      return;
    }
    const next = nextRunFor(item.schedule, from);
    item.nextRunAt = next ? next.toISOString() : null;
    if (!next) item.enabled = false;
  }

  const store = {
    add({ name = '', target, schedule, missed = 'skip', enabled = true, now = new Date() } = {}) {
      const spec = validateScheduleSpec(schedule);
      const tgt = validateTarget(target);
      if (!MISSED_POLICIES.includes(missed)) {
        throw new Error(`missedが不正です: ${missed}（skip/run-once）`);
      }
      const created = toDate(now);
      // onceの過去日時は「ミス」として扱えるよう登録自体は許可する（processDueで処理）。
      const next = spec.type === 'once' ? new Date(spec.at) : nextRunFor(spec, created);
      if (!next) throw new Error('次回実行時刻が存在しません（cron式を確認してください）');
      const item = {
        id: crypto.randomUUID(),
        name: String(name || '').trim(),
        target: tgt,
        schedule: spec,
        missed,
        enabled: enabled !== false,
        nextRunAt: next.toISOString(),
        lastRunAt: null,
        lastStatus: null,
        lastError: null,
        runCount: 0,
        skippedCount: 0,
        history: [],
        createdAt: created.toISOString(),
        updatedAt: created.toISOString(),
      };
      const items = load();
      items.push(item);
      save(items);
      return clone(item);
    },

    list() {
      return load()
        .sort((a, b) => String(a.nextRunAt || '9999').localeCompare(String(b.nextRunAt || '9999')))
        .map(clone);
    },

    get(id) {
      const item = load().find((s) => s.id === id);
      return item ? clone(item) : null;
    },

    remove(id) {
      const items = load();
      const next = items.filter((s) => s.id !== id);
      if (next.length === items.length) return false;
      save(next);
      return true;
    },

    setEnabled(id, enabled, now = new Date()) {
      const items = load();
      const item = items.find((s) => s.id === id);
      if (!item) return null;
      item.enabled = enabled !== false;
      if (item.enabled && !item.nextRunAt && item.schedule.type !== 'once') {
        advance(item, toDate(now));
      }
      item.updatedAt = toDate(now).toISOString();
      save(items);
      return clone(item);
    },

    // 実行時刻が来ているもの。missed=true は grace を過ぎて取りこぼした分。
    dueSchedules(now = new Date(), { graceMs = DEFAULT_MISSED_GRACE_MS } = {}) {
      const t = toDate(now).getTime();
      return load()
        .filter((s) => s.enabled && s.nextRunAt && new Date(s.nextRunAt).getTime() <= t)
        .sort((a, b) => new Date(a.nextRunAt) - new Date(b.nextRunAt))
        .map((s) => ({
          schedule: clone(s),
          scheduledFor: s.nextRunAt,
          missed: t - new Date(s.nextRunAt).getTime() > graceMs,
        }));
    },

    // 実行済みを記録して次回へ進める。status: 'completed'|'failed'|'skipped'
    markRun(id, { now = new Date(), status = 'completed', error = null, scheduledFor = null } = {}) {
      const items = load();
      const item = items.find((s) => s.id === id);
      if (!item) return null;
      const at = toDate(now);
      item.lastRunAt = at.toISOString();
      item.lastStatus = status;
      item.lastError = error ? String(error).slice(0, 500) : null;
      if (status === 'skipped') item.skippedCount = (item.skippedCount || 0) + 1;
      else item.runCount = (item.runCount || 0) + 1;
      item.history = [...(item.history || []), {
        scheduledFor: scheduledFor || item.nextRunAt,
        ranAt: at.toISOString(),
        status,
        ...(error ? { error: String(error).slice(0, 500) } : {}),
      }].slice(-20);
      // 次回は「今」から計算する（取りこぼし分を連打しない）。
      advance(item, at);
      item.updatedAt = at.toISOString();
      save(items);
      return clone(item);
    },

    /**
     * due分を直列に処理する。execute(schedule, {scheduledFor, missed}) を注入する。
     * - missed かつ missed:'skip' は実行せず skipped として記録して次回へ
     * - missed かつ missed:'run-once' は取りこぼし分を1回だけ実行する
     *   （複数回分溜まっていても1回。次回は今から再計算）
     * 戻り値: [{ id, status:'completed'|'failed'|'skipped', scheduledFor, missed, error? }]
     */
    async processDue({ execute, now = new Date(), graceMs = DEFAULT_MISSED_GRACE_MS, onEvent } = {}) {
      if (typeof execute !== 'function') throw new Error('execute関数が必要です');
      const at = toDate(now);
      const results = [];
      for (const due of store.dueSchedules(at, { graceMs })) {
        const { schedule, scheduledFor, missed } = due;
        const emit = (event) => { try { onEvent?.(event); } catch { /* 通知側で止めない */ } };
        if (missed && schedule.missed === 'skip') {
          store.markRun(schedule.id, { now: at, status: 'skipped', scheduledFor });
          results.push({ id: schedule.id, status: 'skipped', scheduledFor, missed });
          emit({ type: 'schedule.skipped', schedule, scheduledFor });
          continue;
        }
        emit({ type: 'schedule.started', schedule, scheduledFor, missed });
        try {
          await execute(clone(schedule), { scheduledFor, missed });
          store.markRun(schedule.id, { now: at, status: 'completed', scheduledFor });
          results.push({ id: schedule.id, status: 'completed', scheduledFor, missed });
          emit({ type: 'schedule.completed', schedule, scheduledFor, missed });
        } catch (err) {
          const message = err?.message || String(err);
          store.markRun(schedule.id, { now: at, status: 'failed', error: message, scheduledFor });
          results.push({ id: schedule.id, status: 'failed', scheduledFor, missed, error: message });
          emit({ type: 'schedule.failed', schedule, scheduledFor, missed, error: message });
        }
      }
      return results;
    },
  };

  return store;
}
