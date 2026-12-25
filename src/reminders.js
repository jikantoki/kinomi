// リマインド: JSONファイル保存のCRUD、繰り返し、簡易自然言語パース。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function toDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`日時が不正です: ${value}`);
  return d;
}

export function repeatDays(repeat) {
  if (!repeat || repeat === 'none') return 0;
  if (repeat === 'daily') return 1;
  if (repeat === 'weekly') return 7;
  if (typeof repeat === 'object' && Number(repeat.days) > 0) return Number(repeat.days);
  throw new Error(`repeatが不正です: ${JSON.stringify(repeat)}`);
}

export function createReminderStore(file) {
  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }
  function save(items) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    list() {
      return load().sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
    },
    get(id) {
      return load().find((r) => r.id === id) || null;
    },
    add({ title, dueAt, repeat = 'none', channels }) {
      if (!title?.trim()) throw new Error('titleが必要です');
      repeatDays(repeat); // 検証
      const item = {
        id: crypto.randomUUID(),
        title: title.trim(),
        dueAt: toDate(dueAt).toISOString(),
        repeat,
        channels,
        done: false,
        snoozeUntil: null,
        createdAt: new Date().toISOString(),
      };
      const items = load();
      items.push(item);
      save(items);
      return item;
    },
    update(id, patch) {
      const items = load();
      const item = items.find((r) => r.id === id);
      if (!item) return null;
      if (patch.title !== undefined) item.title = String(patch.title).trim();
      if (patch.dueAt !== undefined) item.dueAt = toDate(patch.dueAt).toISOString();
      if (patch.repeat !== undefined) { repeatDays(patch.repeat); item.repeat = patch.repeat; }
      save(items);
      return item;
    },
    remove(id) {
      const items = load();
      const next = items.filter((r) => r.id !== id);
      if (next.length === items.length) return false;
      save(next);
      return true;
    },
    // 期限が来ていて未完了のもの（snooze中は除く）。古い順。
    dueReminders(now = new Date()) {
      const t = toDate(now).getTime();
      return load()
        .filter((r) => !r.done)
        .filter((r) => new Date(r.snoozeUntil || r.dueAt).getTime() <= t)
        .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
    },
    snooze(id, until, now = new Date()) {
      const items = load();
      const item = items.find((r) => r.id === id);
      if (!item) return null;
      const untilDate = typeof until === 'number'
        ? new Date(toDate(now).getTime() + until * 60_000)
        : toDate(until);
      item.snoozeUntil = untilDate.toISOString();
      save(items);
      return item;
    },
    // 完了。繰り返しなら次回分を生成する（過去分は飛ばして未来の直近回）。
    complete(id, now = new Date()) {
      const items = load();
      const item = items.find((r) => r.id === id);
      if (!item) return null;
      item.done = true;
      item.completedAt = toDate(now).toISOString();
      item.snoozeUntil = null;
      let next = null;
      const days = repeatDays(item.repeat);
      if (days > 0) {
        let due = new Date(item.dueAt);
        const nowMs = toDate(now).getTime();
        do { due = new Date(due.getTime() + days * 86_400_000); } while (due.getTime() <= nowMs);
        next = {
          id: crypto.randomUUID(),
          title: item.title,
          dueAt: due.toISOString(),
          repeat: item.repeat,
          channels: item.channels,
          done: false,
          snoozeUntil: null,
          createdAt: new Date().toISOString(),
        };
        items.push(next);
      }
      save(items);
      return { completed: item, next };
    },
  };
}

// 簡易パース: 「明日9時に免許更新」「30分後に薬」「免許更新を明後日14時30分にリマインドして」
// 対応: 今日/明日/明後日、HH時(MM分)、HH:MM、N分後、N時間後。時刻省略時は9時。
export function parseReminderText(text, now = new Date()) {
  if (!text?.trim()) return null;
  const base = toDate(now);
  let rest = text.trim();
  let due = null;

  const after = rest.match(/(\d+)\s*(分|時間)後/);
  if (after) {
    const n = Number(after[1]);
    due = new Date(base.getTime() + n * (after[2] === '分' ? 60_000 : 3_600_000));
    rest = rest.replace(after[0], ' ');
  } else {
    const dayMatch = rest.match(/(今日|明日|明後日)/);
    const timeMatch = rest.match(/(\d{1,2})[:時](\d{1,2})?分?/);
    if (!dayMatch && !timeMatch) return null;
    const dayOffset = dayMatch ? { '今日': 0, '明日': 1, '明後日': 2 }[dayMatch[1]] : 0;
    const hour = timeMatch ? Number(timeMatch[1]) : 9;
    const minute = timeMatch?.[2] ? Number(timeMatch[2]) : 0;
    if (hour > 23 || minute > 59) return null;
    due = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0);
    // 日付指定なしで過去時刻なら翌日扱い
    if (!dayMatch && due.getTime() <= base.getTime()) {
      due = new Date(due.getTime() + 86_400_000);
    }
    if (dayMatch) rest = rest.replace(dayMatch[0], ' ');
    if (timeMatch) rest = rest.replace(timeMatch[0], ' ');
  }

  const title = rest
    .replace(/リマインド(して|お願い)?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(に|を|は|の|で)\s*/g, '')
    .replace(/(\s*(に|を|は))+$/g, '')
    .trim();
  if (!title) return null;
  return { title, dueAt: due.toISOString() };
}
