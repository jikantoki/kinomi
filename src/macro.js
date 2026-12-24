// マクロ: 定型手順の保存・再生。決定的な再生はローカルで行い、
// GUI/toolステップの実体は呼び出し側（ハーネス本体）が注入する。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

export const MACRO_STEP_TYPES = ['command', 'tool', 'wait', 'gui'];

function toDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`日時が不正です: ${value}`);
  return d;
}

function validateSchedule(schedule, errors) {
  if (schedule === undefined || schedule === null) return;
  if (typeof schedule !== 'object') {
    errors.push('scheduleはオブジェクトである必要があります');
    return;
  }
  if (schedule.type === 'daily') {
    const m = String(schedule.time || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
      errors.push('schedule.timeはHH:MM形式である必要があります');
    }
  } else if (schedule.type === 'interval') {
    if (!(Number(schedule.minutes) > 0)) {
      errors.push('schedule.minutesは正の数である必要があります');
    }
  } else {
    errors.push(`schedule.typeが不正です: ${schedule.type}`);
  }
}

// マクロ定義の検証。{ ok, errors } を返す（例外は投げない）。
export function validateMacro(macro) {
  const errors = [];
  if (!macro || typeof macro !== 'object') {
    return { ok: false, errors: ['マクロ定義がオブジェクトではありません'] };
  }
  if (!String(macro.name || '').trim()) errors.push('nameが必要です');

  const params = macro.params ?? [];
  if (!Array.isArray(params)) {
    errors.push('paramsは配列である必要があります');
  } else {
    const seen = new Set();
    params.forEach((p, i) => {
      const name = String(p?.name || '').trim();
      if (!name) errors.push(`params[${i}].nameが必要です`);
      else if (seen.has(name)) errors.push(`paramsの名前が重複しています: ${name}`);
      else seen.add(name);
    });
  }

  const steps = macro.steps ?? [];
  if (!Array.isArray(steps) || steps.length === 0) {
    errors.push('stepsが1件以上必要です');
  } else {
    steps.forEach((step, i) => {
      if (!step || typeof step !== 'object') {
        errors.push(`steps[${i}]がオブジェクトではありません`);
        return;
      }
      if (!MACRO_STEP_TYPES.includes(step.type)) {
        errors.push(`steps[${i}].typeが不正です: ${step.type}`);
        return;
      }
      if (step.type === 'command' && !String(step.command || '').trim()) {
        errors.push(`steps[${i}].commandが必要です`);
      }
      if (step.type === 'tool' && !String(step.name || step.tool || '').trim()) {
        errors.push(`steps[${i}].nameが必要です`);
      }
      if (step.type === 'gui' && !String(step.action || '').trim()) {
        errors.push(`steps[${i}].actionが必要です`);
      }
      if (step.type === 'wait') {
        const ms = step.ms ?? (step.seconds !== undefined ? Number(step.seconds) * 1000 : undefined);
        if (!(Number(ms) >= 0)) errors.push(`steps[${i}].ms（またはseconds）が必要です`);
      }
    });
  }

  validateSchedule(macro.schedule, errors);
  return { ok: errors.length === 0, errors };
}

function assertValid(macro) {
  const { ok, errors } = validateMacro(macro);
  if (!ok) throw new Error(`マクロ定義が不正です: ${errors.join(' / ')}`);
}

function normalizeMacro(input, existing = {}) {
  const now = new Date().toISOString();
  return {
    ...existing,
    id: existing.id || input.id || crypto.randomUUID(),
    name: String(input.name ?? existing.name ?? '').trim(),
    description: String(input.description ?? existing.description ?? ''),
    params: (input.params ?? existing.params ?? []).map((p) => ({
      name: String(p.name).trim(),
      ...(p.default !== undefined ? { default: p.default } : {}),
      ...(p.description ? { description: String(p.description) } : {}),
    })),
    steps: structuredClone(input.steps ?? existing.steps ?? []),
    schedule: input.schedule !== undefined
      ? (input.schedule ? structuredClone(input.schedule) : null)
      : (existing.schedule ?? null),
    lastRunAt: input.lastRunAt !== undefined ? input.lastRunAt : (existing.lastRunAt ?? null),
    createdAt: existing.createdAt || input.createdAt || now,
    updatedAt: now,
  };
}

// JSONファイル保存のマクロストア（原子的書き込み）。
export function createMacroStore(file) {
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
  function findIndex(items, idOrName) {
    let i = items.findIndex((m) => m.id === idOrName);
    if (i < 0) i = items.findIndex((m) => m.name === idOrName);
    return i;
  }

  return {
    list() {
      return load().sort((a, b) => String(a.name).localeCompare(String(b.name), 'ja'));
    },
    get(idOrName) {
      const items = load();
      const i = findIndex(items, idOrName);
      return i >= 0 ? items[i] : null;
    },
    add(input) {
      const macro = normalizeMacro(input || {});
      assertValid(macro);
      const items = load();
      if (items.some((m) => m.name === macro.name)) {
        throw new Error(`同名のマクロが既にあります: ${macro.name}`);
      }
      items.push(macro);
      save(items);
      return macro;
    },
    update(idOrName, patch) {
      const items = load();
      const i = findIndex(items, idOrName);
      if (i < 0) return null;
      const macro = normalizeMacro(patch || {}, items[i]);
      assertValid(macro);
      if (items.some((m, j) => j !== i && m.name === macro.name)) {
        throw new Error(`同名のマクロが既にあります: ${macro.name}`);
      }
      items[i] = macro;
      save(items);
      return macro;
    },
    remove(idOrName) {
      const items = load();
      const i = findIndex(items, idOrName);
      if (i < 0) return false;
      items.splice(i, 1);
      save(items);
      return true;
    },
    markRun(idOrName, now = new Date()) {
      const items = load();
      const i = findIndex(items, idOrName);
      if (i < 0) return null;
      items[i] = { ...items[i], lastRunAt: toDate(now).toISOString() };
      save(items);
      return items[i];
    },
  };
}

// 文字列・配列・オブジェクト内の {{name}} を再帰的に置換する。
// 未解決のプレースホルダはそのまま残し、collectPlaceholdersで検出できる。
export function substituteParams(value, params = {}) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name) => (
      Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined
        ? String(params[name])
        : whole
    ));
  }
  if (Array.isArray(value)) return value.map((v) => substituteParams(v, params));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substituteParams(v, params)]),
    );
  }
  return value;
}

export function collectPlaceholders(value, found = new Set()) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) found.add(m[1]);
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectPlaceholders(v, found));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => collectPlaceholders(v, found));
  }
  return found;
}

// 既定のステップ実行: commandはシェル実行、waitは待機。
// tool/guiはハーネス本体の実行系が必要なため、注入なしでは失敗として返す。
export async function defaultExecuteStep(step, { cwd, timeoutMs = 120_000 } = {}) {
  if (step.type === 'wait') {
    const ms = Number(step.ms ?? Number(step.seconds || 0) * 1000);
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { ok: true, output: `${ms}ms待機しました` };
  }
  if (step.type === 'command') {
    try {
      const { stdout, stderr } = await execAsync(step.command, {
        cwd: step.cwd || cwd,
        timeout: step.timeoutMs ?? timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
      return { ok: true, output: [stdout, stderr].filter(Boolean).join('').trim() };
    } catch (e) {
      const output = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
      return { ok: false, output };
    }
  }
  return {
    ok: false,
    output: `${step.type}ステップの実行にはexecuteStepの注入が必要です`,
  };
}

function normalizeStepResult(raw) {
  if (raw === undefined || raw === null) return { ok: true, output: '' };
  if (typeof raw === 'boolean') return { ok: raw, output: '' };
  if (typeof raw === 'string') return { ok: true, output: raw };
  return {
    ok: raw.ok !== false,
    output: raw.output !== undefined ? String(raw.output) : '',
    ...(raw.data !== undefined ? { data: raw.data } : {}),
  };
}

// マクロを直列実行する。失敗した時点で停止し、そこまでの結果を返す。
export async function runMacro(macro, {
  params = {},
  executeStep,
  onEvent,
  cwd,
  timeoutMs,
} = {}) {
  const startedAt = new Date();
  const emit = (event) => { try { onEvent?.(event); } catch { /* 通知失敗で止めない */ } };
  const finish = (result) => {
    const finishedAt = new Date();
    const full = {
      ...result,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
    emit({ type: full.ok ? 'macro.completed' : 'macro.failed', macro, result: full });
    return full;
  };

  const { ok: valid, errors } = validateMacro(macro);
  if (!valid) {
    return finish({ ok: false, results: [], failedAt: null, error: errors.join(' / ') });
  }

  const resolved = {};
  for (const p of macro.params || []) {
    if (p.default !== undefined) resolved[p.name] = p.default;
  }
  Object.assign(resolved, params);

  const steps = substituteParams(macro.steps, resolved);
  const missing = [...collectPlaceholders(steps)];
  if (missing.length > 0) {
    return finish({
      ok: false,
      results: [],
      failedAt: null,
      error: `パラメータが不足しています: ${missing.join(', ')}`,
    });
  }

  const execute = executeStep || ((step) => defaultExecuteStep(step, { cwd, timeoutMs }));
  const results = [];
  emit({ type: 'macro.started', macro });

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    emit({ type: 'step.started', macro, index: i, step });
    let result;
    try {
      result = normalizeStepResult(
        await execute(step, { macro, params: resolved, index: i }),
      );
    } catch (e) {
      result = { ok: false, output: e?.message || String(e) };
    }
    results.push({ step, ...result });
    emit({
      type: result.ok ? 'step.completed' : 'step.failed',
      macro, index: i, step, result,
    });
    if (!result.ok) {
      return finish({ ok: false, results, failedAt: i, error: result.output });
    }
  }
  return finish({ ok: true, results, failedAt: null });
}

// スケジュール判定。
// daily: 今日の指定時刻を過ぎていて、その時刻以降にまだ実行していない。
// interval: 前回実行（無ければ作成時刻）から指定分数以上経過している。
export function isMacroDue(macro, now = new Date()) {
  const schedule = macro?.schedule;
  if (!schedule) return false;
  const t = toDate(now);

  if (schedule.type === 'daily') {
    const m = String(schedule.time || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return false;
    const due = new Date(
      t.getFullYear(), t.getMonth(), t.getDate(), Number(m[1]), Number(m[2]), 0, 0,
    );
    if (t.getTime() < due.getTime()) return false;
    if (!macro.lastRunAt) return true;
    return new Date(macro.lastRunAt).getTime() < due.getTime();
  }
  if (schedule.type === 'interval') {
    const minutes = Number(schedule.minutes);
    if (!(minutes > 0)) return false;
    const base = macro.lastRunAt || macro.createdAt;
    if (!base) return true;
    return t.getTime() - new Date(base).getTime() >= minutes * 60_000;
  }
  return false;
}
