import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createMacroStore,
  validateMacro,
  runMacro,
  isMacroDue,
  substituteParams,
} from '../src/macro.js';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-macro-'));
  return path.join(dir, 'macros.json');
}

const sample = () => ({
  name: '朝の準備',
  description: 'テスト用',
  params: [{ name: 'target', default: 'world' }, { name: 'count' }],
  steps: [
    { type: 'command', command: 'echo hello {{target}}' },
    { type: 'tool', name: 'search_text', args: { query: '{{target}}', limit: '{{count}}' } },
    { type: 'wait', ms: 1 },
    { type: 'gui', action: 'screenshot' },
  ],
});

test('マクロCRUDと原子的書き込み', () => {
  const file = tmpFile();
  const store = createMacroStore(file);
  const added = store.add(sample());
  assert.ok(added.id);
  assert.ok(added.createdAt);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(added.id).name, '朝の準備');
  assert.equal(store.get('朝の準備').id, added.id);
  assert.throws(() => store.add(sample()), /同名/);

  const updated = store.update(added.id, { description: '更新後' });
  assert.equal(updated.description, '更新後');
  assert.equal(updated.name, '朝の準備'); // 未指定項目は維持

  const marked = store.markRun(added.id, new Date('2026-12-25T09:00:00'));
  assert.equal(marked.lastRunAt, new Date('2026-12-25T09:00:00').toISOString());

  assert.equal(store.remove(added.id), true);
  assert.equal(store.remove(added.id), false);
  assert.equal(store.list().length, 0);
  // tmpファイルが残っていない
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['macros.json']);
});

test('validateMacro: 名前必須・ステップ型・スケジュール', () => {
  assert.equal(validateMacro(sample()).ok, true);
  assert.equal(validateMacro({ steps: [{ type: 'wait', ms: 1 }] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [{ type: 'bogus' }] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [{ type: 'command' }] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [{ type: 'tool' }] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [{ type: 'gui' }] }).ok, false);
  assert.equal(validateMacro({ name: 'x', steps: [{ type: 'wait' }] }).ok, false);
  assert.equal(validateMacro({
    name: 'x', steps: [{ type: 'wait', seconds: 2 }], schedule: { type: 'daily', time: '25:00' },
  }).ok, false);
  assert.equal(validateMacro({
    name: 'x', steps: [{ type: 'wait', ms: 0 }], schedule: { type: 'interval', minutes: 30 },
  }).ok, true);
  const dup = validateMacro({
    name: 'x', params: [{ name: 'a' }, { name: 'a' }], steps: [{ type: 'wait', ms: 0 }],
  });
  assert.equal(dup.ok, false);
});

test('substituteParams: ネストした構造も置換、未解決は残す', () => {
  const out = substituteParams(
    { a: '{{x}}-{{y}}', b: ['{{x}}'], c: 3 },
    { x: 'A' },
  );
  assert.deepEqual(out, { a: 'A-{{y}}', b: ['A'], c: 3 });
});

test('runMacro: パラメータ置換・直列実行・イベント', async () => {
  const seen = [];
  const events = [];
  const result = await runMacro(sample(), {
    params: { count: 5 },
    executeStep: async (step) => {
      seen.push(step);
      return { ok: true, output: `done:${step.type}` };
    },
    onEvent: (e) => events.push(e.type),
  });
  assert.equal(result.ok, true);
  assert.equal(result.failedAt, null);
  assert.equal(result.results.length, 4);
  assert.equal(seen[0].command, 'echo hello world'); // default適用
  assert.equal(seen[1].args.query, 'world');
  assert.equal(seen[1].args.limit, '5');
  assert.deepEqual(events, [
    'macro.started',
    'step.started', 'step.completed',
    'step.started', 'step.completed',
    'step.started', 'step.completed',
    'step.started', 'step.completed',
    'macro.completed',
  ]);
});

test('runMacro: 失敗で停止し failedAt を返す', async () => {
  let calls = 0;
  const result = await runMacro(sample(), {
    params: { count: 1 },
    executeStep: async () => {
      calls += 1;
      if (calls === 2) throw new Error('boom');
      return 'ok';
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 1);
  assert.equal(result.results.length, 2);
  assert.match(result.error, /boom/);
  assert.equal(calls, 2); // 後続ステップは実行されない
});

test('runMacro: パラメータ不足・不正定義は実行前に失敗', async () => {
  let calls = 0;
  const missing = await runMacro(sample(), {
    executeStep: async () => { calls += 1; },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /count/);
  assert.equal(calls, 0);

  const invalid = await runMacro({ name: '', steps: [] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.failedAt, null);
});

test('runMacro: 既定実行系でcommandとwaitが動く', async () => {
  const result = await runMacro({
    name: '既定実行',
    steps: [
      { type: 'command', command: 'node -e "console.log(40 + 2)"' },
      { type: 'wait', ms: 1 },
    ],
  });
  assert.equal(result.ok, true);
  assert.match(result.results[0].output, /42/);

  const failed = await runMacro({
    name: '失敗コマンド',
    steps: [{ type: 'command', command: 'node -e "process.exit(3)"' }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.failedAt, 0);

  const gui = await runMacro({
    name: 'GUI単体',
    steps: [{ type: 'gui', action: 'click', x: 10, y: 20 }],
  });
  assert.equal(gui.ok, false);
  assert.match(gui.error, /executeStep/);
});

test('isMacroDue: daily', () => {
  const macro = { schedule: { type: 'daily', time: '09:00' }, lastRunAt: null };
  assert.equal(isMacroDue(macro, new Date('2026-12-25T08:59:00')), false);
  assert.equal(isMacroDue(macro, new Date('2026-12-25T09:00:00')), true);
  // 今日の指定時刻以降に実行済みならdueでない
  assert.equal(isMacroDue(
    { ...macro, lastRunAt: new Date('2026-12-25T09:05:00').toISOString() },
    new Date('2026-12-25T10:00:00'),
  ), false);
  // 前日実行なら今日分がdue
  assert.equal(isMacroDue(
    { ...macro, lastRunAt: new Date('2026-12-24T09:05:00').toISOString() },
    new Date('2026-12-25T10:00:00'),
  ), true);
});

test('isMacroDue: intervalとスケジュール無し', () => {
  const base = new Date('2026-12-25T09:00:00');
  const macro = {
    schedule: { type: 'interval', minutes: 30 },
    lastRunAt: base.toISOString(),
    createdAt: base.toISOString(),
  };
  assert.equal(isMacroDue(macro, new Date(base.getTime() + 29 * 60_000)), false);
  assert.equal(isMacroDue(macro, new Date(base.getTime() + 30 * 60_000)), true);
  // 未実行なら作成時刻基準
  assert.equal(isMacroDue(
    { ...macro, lastRunAt: null },
    new Date(base.getTime() + 31 * 60_000),
  ), true);
  assert.equal(isMacroDue({ name: 'x' }, base), false);
  assert.equal(isMacroDue(null, base), false);
});
