import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { staticReviewChecks, reviewDiff, formatReview, extractReviewJson } from '../src/review.js';
import { listConflicts, readConflict, resolveConflict, autoResolve } from '../src/conflict.js';

const SAMPLE_DIFF = `diff --git a/src/app.js b/src/app.js
--- a/src/app.js
+++ b/src/app.js
@@ -1,3 +1,6 @@
 const a = 1;
+console.log('debug', a);
+// TODO: 後で直す
+const key = 'sk-1234567890abcdefghij';
 const b = 2;
`;

test('staticReviewChecks: console/TODO/秘密情報/テスト無しを検出する', () => {
  const findings = staticReviewChecks(SAMPLE_DIFF);
  const titles = findings.map((f) => f.title).join(' / ');
  assert.match(titles, /console\.log/);
  assert.match(titles, /TODO/);
  assert.match(titles, /APIトークン/);
  assert.match(titles, /テスト変更なし/);
  const secret = findings.find((f) => f.severity === 'high');
  assert.equal(secret.file, 'src/app.js');
  assert.equal(secret.line, 4);
  // 秘密の値そのものは指摘に含めない
  assert.ok(!JSON.stringify(findings).includes('sk-1234567890'));
});

test('staticReviewChecks: テスト変更があればテスト無し指摘は出ない', () => {
  const diff = SAMPLE_DIFF + `diff --git a/test/app.test.js b/test/app.test.js
--- a/test/app.test.js
+++ b/test/app.test.js
@@ -1 +1,2 @@
+test('x', () => {});
`;
  const findings = staticReviewChecks(diff);
  assert.ok(!findings.some((f) => f.title.includes('テスト変更なし')));
});

test('reviewDiff: LLMのJSON指摘を構造化して静的チェックと合わせる', async () => {
  const fetchImpl = async (url, init) => {
    assert.match(url, /\/chat\/completions$/);
    const body = JSON.parse(init.body);
    assert.match(body.messages[1].content, /console\.log/);
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: 'レビュー結果です:\n```json\n[{"file":"src/app.js","line":2,"severity":"medium","title":"未使用変数","detail":"aが使われていません"}]\n```',
          },
        }],
      }),
    };
  };
  const result = await reviewDiff({
    diff: SAMPLE_DIFF,
    llm: { baseUrl: 'http://localhost:11434/v1', model: 'test-model' },
    fetchImpl,
  });
  assert.equal(result.llmFindings.length, 1);
  assert.equal(result.llmFindings[0].title, '未使用変数');
  assert.equal(result.llmFindings[0].source, 'llm');
  assert.ok(result.findings.length > result.llmFindings.length);
  const md = formatReview(result);
  assert.match(md, /## コードレビュー/);
  assert.match(md, /未使用変数/);
  assert.match(md, /静的チェック/);
});

test('reviewDiff: JSONとして読めなければ生テキストをsummaryに入れる', async () => {
  const result = await reviewDiff({
    diff: SAMPLE_DIFF,
    llm: async () => ({ content: '全体的に問題なさそうです。' }),
  });
  assert.equal(result.parseFailed, true);
  assert.equal(result.summary, '全体的に問題なさそうです。');
  assert.equal(result.llmFindings.length, 0);
  assert.ok(result.findings.length > 0); // 静的チェック分は残る
});

test('extractReviewJson: 配列・findings形式・説明文混じりに対応', () => {
  assert.equal(extractReviewJson('[{"title":"x"}]').findings.length, 1);
  assert.equal(extractReviewJson('{"summary":"ok","findings":[]}').summary, 'ok');
  assert.equal(extractReviewJson('JSONではない'), null);
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeConflictRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-conflict-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Kinomi Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\nbase\nline3\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'base-b\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  git(dir, 'checkout', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\ntheirs\nline3\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'theirs-b\n');
  git(dir, 'commit', '-am', 'feature');
  git(dir, 'checkout', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\nours\nline3\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'ours-b\n');
  git(dir, 'commit', '-am', 'main change');
  assert.throws(() => git(dir, 'merge', 'feature'));
  return dir;
}

test('conflict: 一覧・構造化読み取り・解決・ours採用', async () => {
  const dir = makeConflictRepo();
  try {
    const conflicts = await listConflicts(dir);
    assert.deepEqual(conflicts.sort(), ['a.txt', 'b.txt']);

    const info = await readConflict(dir, 'a.txt');
    assert.equal(info.hasMarkers, true);
    assert.equal(info.sections.length, 1);
    assert.equal(info.sections[0].ours, 'ours');
    assert.equal(info.sections[0].theirs, 'theirs');
    assert.match(info.base, /base/);
    assert.match(info.ours, /ours/);
    assert.match(info.theirs, /theirs/);

    // マーカー残しの解決は拒否
    await assert.rejects(
      resolveConflict(dir, 'a.txt', '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n'),
      /競合マーカー/);

    const resolved = await resolveConflict(dir, 'a.txt', 'line1\nmerged\nline3\n');
    assert.equal(resolved.ok, true);
    assert.deepEqual(resolved.remainingConflicts, ['b.txt']);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'line1\nmerged\nline3\n');

    const auto = await autoResolve(dir, 'b.txt', 'ours');
    assert.equal(auto.ok, true);
    assert.deepEqual(auto.remainingConflicts, []);
    assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'ours-b\n');
    assert.deepEqual(await listConflicts(dir), []);

    await assert.rejects(autoResolve(dir, 'b.txt', 'both'), /ours か theirs/);
    await assert.rejects(resolveConflict(dir, '../outside.txt', 'x'), /ワークスペース外/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
