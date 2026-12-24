import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHandoverReport, summarizeQueueRun, countByCategory } from '../src/report.js';

const tasks = [
  {
    id: 't1', instruction: 'add関数のバグ修正', phase: 'report', status: 'completed',
    steps: 8, retries: 1, changedFiles: ['src/math.js'],
    evidence: [{ command: 'npm test', exitCode: 0, ok: true, at: '2026-12-25T00:00:00Z' }],
    failures: [{ command: 'npm test', output: '1 failing' }],
    result: { summary: '修正してテスト通過', unverified: [] },
    diffSummary: 'src/math.js | 2 +-',
  },
  {
    id: 't2', instruction: '画面の見た目調整', phase: 'report', status: 'completed-unverified',
    steps: 12, retries: 2, changedFiles: ['web/app.js'],
    evidence: [],
    failures: [],
    result: { summary: '調整した', unverified: ['実ブラウザでの目視確認'] },
  },
  {
    id: 't3', instruction: '大きなリファクタ', phase: 'implement', status: 'exhausted',
    steps: 60, retries: 5, changedFiles: ['src/a.js', 'src/b.js'],
    evidence: [{ command: 'npm run build', exitCode: 1, ok: false }],
    failures: [{ command: 'npm run build', output: 'error TS1234' }],
    result: { summary: 'ステップ上限に達しました', unverified: ['タスク未完了'] },
  },
  {
    id: 't4', instruction: 'ドキュメント更新', phase: 'investigate', status: 'queued',
    steps: 0, retries: 0, changedFiles: [], evidence: [], failures: [], result: null,
  },
];

test('countByCategory: 区分集計', () => {
  assert.deepEqual(countByCategory(tasks), {
    total: 4, completed: 1, completedUnverified: 1, failed: 1, pending: 1, other: 0,
  });
  assert.deepEqual(countByCategory([]), {
    total: 0, completed: 0, completedUnverified: 0, failed: 0, pending: 0, other: 0,
  });
});

test('summarizeQueueRun: 1行サマリー', () => {
  const s = summarizeQueueRun(tasks);
  assert.equal(s.total, 4);
  assert.match(s.line, /全4件/);
  assert.match(s.line, /完了1/);
  assert.match(s.line, /未検証完了1/);
  assert.match(s.line, /失敗1/);
  assert.match(s.line, /未着手1/);
  assert.match(s.line, /要確認あり/);
  assert.equal(s.summary, s.line);

  const clean = summarizeQueueRun([tasks[0]]);
  assert.doesNotMatch(clean.line, /要確認/);
});

test('buildHandoverReport: 集計・要確認・詳細を含む', () => {
  const md = buildHandoverReport(tasks, { generatedAt: new Date('2026-12-25T08:00:00Z') });
  assert.match(md, /^# Kinomi 夜間実行 切り上げ報告/m);
  assert.match(md, /2026-12-25T08:00:00/);
  assert.match(md, /\| 全体 \| 4 \|/);
  assert.match(md, /\| 完了（検証済み） \| 1 \|/);
  assert.match(md, /\| 完了扱い（未検証あり） \| 1 \|/);
  assert.match(md, /\| 失敗（切り上げ含む） \| 1 \|/);
  assert.match(md, /\| 未着手 \| 1 \|/);

  // 要確認に未検証・失敗が載り、検証済み完了は載らない
  const attention = md.split('## 要確認')[1].split('## タスク詳細')[0];
  assert.match(attention, /画面の見た目調整/);
  assert.match(attention, /実ブラウザでの目視確認/);
  assert.match(attention, /大きなリファクタ/);
  assert.doesNotMatch(attention, /add関数のバグ修正/);

  // 詳細: 証拠・変更ファイル・失敗・diff
  assert.match(md, /✅ 成功 `npm test` \(exit 0\)/);
  assert.match(md, /❌ 失敗 `npm run build` \(exit 1\)/);
  assert.match(md, /検証証拠: \*\*なし\*\*/);
  assert.match(md, /`src\/math\.js`/);
  assert.match(md, /error TS1234/);
  assert.match(md, /src\/math\.js \| 2 \+-/);
  assert.match(md, /⚠️ 未検証事項/);
});

test('buildHandoverReport: 空・全完了', () => {
  const empty = buildHandoverReport([]);
  assert.match(empty, /タスクはありません/);
  assert.match(empty, /要確認事項はありません/);

  const done = buildHandoverReport([tasks[0]], { title: 'カスタム題' });
  assert.match(done, /^# カスタム題/m);
  assert.match(done, /全タスクが検証証拠つきで完了/);
});

test('buildHandoverReport: 長い出力は省略し、コードフェンスを壊さない', () => {
  const md = buildHandoverReport([{
    id: 'x', instruction: 'テスト', status: 'failed', phase: 'verify', steps: 1, retries: 0,
    changedFiles: [], evidence: [],
    failures: [{ command: 'run', output: '```\n' + 'a'.repeat(5000) }],
    result: { summary: '失敗', unverified: ['未完了'] },
  }]);
  assert.match(md, /以下省略/);
  assert.ok(!md.includes('a'.repeat(3000)));
});
