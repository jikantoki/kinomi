// Google定期確認ポーラー: Gmail新着とカレンダーの直近予定を定期チェックし、
// 新しいものだけを onEvent で通知する。実API接続（OAuth等）は統合側で、
// ここでは checkGmail / checkCalendar を注入式にして判定・重複抑制・
// バックオフだけを担う。エラーで止まらず、次回も継続する。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_SEEN_IDS = 1000;

function asItems(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.items)) return result.items;
  if (Array.isArray(result?.messages)) return result.messages;
  if (Array.isArray(result?.events)) return result.events;
  return [];
}

function itemId(item) {
  return String(item?.id ?? item?.messageId ?? item?.eventId ?? '');
}

function eventStart(item) {
  const raw = item?.start ?? item?.startAt ?? item?.begin;
  const value = raw?.dateTime ?? raw?.date ?? raw;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function createGoogleWatcher({
  intervalMinutes = 15,
  checkGmail,
  checkCalendar,
  onEvent = () => {},
  stateFile,
  soonMinutes = 30,
  maxBackoffMinutes = 120,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  now = () => new Date(),
} = {}) {
  const baseIntervalMs = Math.max(1, intervalMinutes) * 60_000;
  let timer = null;
  let running = false;
  let failures = 0;

  function loadState() {
    if (!stateFile) return { seenMailIds: [], notifiedEventIds: [], lastCheckAt: null };
    try {
      const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return {
        seenMailIds: Array.isArray(data.seenMailIds) ? data.seenMailIds : [],
        notifiedEventIds: Array.isArray(data.notifiedEventIds) ? data.notifiedEventIds : [],
        lastCheckAt: data.lastCheckAt || null,
      };
    } catch {
      return { seenMailIds: [], notifiedEventIds: [], lastCheckAt: null };
    }
  }

  function saveState(state) {
    if (!stateFile) return;
    state.seenMailIds = state.seenMailIds.slice(-MAX_SEEN_IDS);
    state.notifiedEventIds = state.notifiedEventIds.slice(-MAX_SEEN_IDS);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, stateFile);
  }

  // 状態はメモリにも保持し、stateFileなしでも重複抑制が効くようにする
  let state = loadState();

  function emit(event) {
    try { onEvent(event); } catch { /* 通知先の例外でポーラーを止めない */ }
  }

  async function checkNow() {
    const checkedAt = now();
    const since = state.lastCheckAt;
    const result = { newMails: [], soonEvents: [], errors: [] };

    if (typeof checkGmail === 'function') {
      try {
        const mails = asItems(await checkGmail({ since }));
        const seen = new Set(state.seenMailIds);
        result.newMails = mails.filter((m) => {
          const id = itemId(m);
          return id && !seen.has(id);
        });
        for (const m of mails) {
          const id = itemId(m);
          if (id && !seen.has(id)) { seen.add(id); state.seenMailIds.push(id); }
        }
        if (result.newMails.length) {
          emit({ type: 'gmail.new', items: result.newMails, checkedAt: checkedAt.toISOString() });
        }
      } catch (err) {
        result.errors.push({ source: 'gmail', error: String(err?.message || err) });
        emit({ type: 'error', source: 'gmail', error: String(err?.message || err) });
      }
    }

    if (typeof checkCalendar === 'function') {
      try {
        const events = asItems(await checkCalendar({ since }));
        const notified = new Set(state.notifiedEventIds);
        result.soonEvents = events.filter((e) => {
          const id = itemId(e);
          const start = eventStart(e);
          if (!id || !start || notified.has(id)) return false;
          const diffMin = (start - checkedAt) / 60_000;
          return diffMin >= -1 && diffMin <= soonMinutes;
        });
        for (const e of result.soonEvents) {
          state.notifiedEventIds.push(itemId(e));
        }
        if (result.soonEvents.length) {
          emit({ type: 'calendar.soon', items: result.soonEvents, checkedAt: checkedAt.toISOString() });
        }
      } catch (err) {
        result.errors.push({ source: 'calendar', error: String(err?.message || err) });
        emit({ type: 'error', source: 'calendar', error: String(err?.message || err) });
      }
    }

    state.lastCheckAt = checkedAt.toISOString();
    saveState(state);

    if (result.errors.length) failures += 1;
    else failures = 0;
    result.failures = failures;
    result.nextDelayMs = nextDelayMs();
    return result;
  }

  function nextDelayMs() {
    if (!failures) return baseIntervalMs;
    const backoff = baseIntervalMs * 2 ** failures;
    return Math.min(backoff, maxBackoffMinutes * 60_000);
  }

  function schedule() {
    if (!running) return;
    timer = setTimeoutImpl(async () => {
      await checkNow().catch(() => {});
      schedule();
    }, nextDelayMs());
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    async start({ immediate = true } = {}) {
      if (running) return;
      running = true;
      if (immediate) await checkNow().catch(() => {});
      schedule();
    },
    stop() {
      running = false;
      if (timer) { clearTimeoutImpl(timer); timer = null; }
    },
    checkNow,
    get running() { return running; },
    get failures() { return failures; },
    nextDelayMs,
    state: () => structuredClone(state),
  };
}

// 朝のダイジェスト用Markdown。重要そうな件名はキーワードで拾う決定的判定。
const IMPORTANT_PATTERN = /重要|緊急|至急|請求|支払|期限|締切|障害|エラー|失敗|承認|urgent|important|invoice|payment|deadline|alert/i;

export function summarizeDigest({ mails = [], events = [], date = new Date() } = {}) {
  const d = date instanceof Date ? date : new Date(date);
  const dateLabel = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const unread = mails.filter((m) => m.unread !== false);
  const important = unread.filter((m) => IMPORTANT_PATTERN.test(`${m.subject || ''} ${m.snippet || ''}`));

  const lines = [`# Kinomi ダイジェスト ${dateLabel}`, ''];
  lines.push(`## メール（未読 ${unread.length}件）`);
  if (!unread.length) lines.push('- 未読メールはありません');
  for (const m of unread.slice(0, 10)) {
    const mark = important.includes(m) ? '⚠️ ' : '';
    lines.push(`- ${mark}${m.subject || '(件名なし)'}${m.from ? ` — ${m.from}` : ''}`);
  }
  if (unread.length > 10) lines.push(`- …他 ${unread.length - 10}件`);
  if (important.length) lines.push('', `重要そうなメールが ${important.length}件あります。`);

  lines.push('', `## 今日の予定（${events.length}件）`);
  if (!events.length) lines.push('- 予定はありません');
  const sorted = [...events].sort((a, b) => (eventStart(a) || 0) - (eventStart(b) || 0));
  for (const e of sorted) {
    const start = eventStart(e);
    const time = start
      ? `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`
      : '時刻不明';
    lines.push(`- ${time} ${e.summary || e.title || '(無題)'}${e.location ? ` @ ${e.location}` : ''}`);
  }
  return lines.join('\n');
}
