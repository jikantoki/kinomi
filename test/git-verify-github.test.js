import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getStatus, getDiff, getDiffSummary, createCheckpoint, isGitRepo } from '../src/git.js';
import { detectVerifyCommands } from '../src/verify.js';
import { parseRepoUrl, createGitHubClient, listIssues } from '../src/github.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-v02-'));
}
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}
function initRepo() {
  const dir = tmpDir();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

test('git: status / diff / summary / checkpoint が作業ツリーを壊さない', async () => {
  const dir = initRepo();
  try {
    assert.equal(await isGitRepo(dir), true);
    let status = await getStatus(dir);
    assert.equal(status.clean, true);
    assert.equal(status.branch, 'main');
    assert.ok(status.head);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\nTWO\nthree\n');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');

    status = await getStatus(dir);
    assert.equal(status.clean, false);
    assert.equal(status.untracked, 1);
    assert.ok(status.entries.some((e) => e.path === 'a.txt' && e.unstaged));

    const diff = await getDiff(dir);
    assert.match(diff.diff, /\+TWO/);

    const summary = await getDiffSummary(dir);
    assert.equal(summary.files.length, 1);
    assert.equal(summary.files[0].path, 'a.txt');
    assert.ok(summary.totalInsertions >= 2);
    assert.deepEqual(summary.untracked, ['new.txt']);
    assert.match(summary.text, /a\.txt/);

    const checkpoint = await createCheckpoint(dir, { label: 'before fix' });
    assert.equal(checkpoint.head, status.head);
    assert.equal(checkpoint.label, 'before fix');
    assert.match(checkpoint.diff, /\+TWO/);
    assert.deepEqual(checkpoint.untracked, ['new.txt']);
    assert.ok(checkpoint.stashCommit, 'stash createで退避コミットが作られる');
    // チェックポイント作成後も作業ツリー・HEADは不変
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
    assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), status.head);
    assert.equal(git(dir, 'stash', 'list').trim(), '', 'stash一覧には積まれない');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git: リポジトリでない場所', async () => {
  const dir = tmpDir();
  try {
    assert.equal(await isGitRepo(dir), false);
    assert.equal((await getStatus(dir)).isRepo, false);
    await assert.rejects(() => createCheckpoint(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: package.json scripts を検出（プレースホルダ除外・pm判定）', () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: {
        test: 'node --test',
        build: 'vite build',
        lint: 'eslint .',
        typecheck: 'tsc --noEmit',
        start: 'electron .',
      },
    }));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
    const cmds = detectVerifyCommands(dir);
    assert.deepEqual(cmds.map((c) => c.command), ['pnpm test', 'pnpm run typecheck', 'pnpm run lint', 'pnpm run build']);
    assert.deepEqual(cmds.map((c) => c.kind), ['test', 'typecheck', 'lint', 'build']);

    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }));
    fs.rmSync(path.join(dir, 'pnpm-lock.yaml'));
    assert.deepEqual(detectVerifyCommands(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: Cargo / Go / pytest / Makefile を検出', () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname="x"\n');
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/x\n');
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
    fs.writeFileSync(path.join(dir, 'Makefile'), 'test:\n\tpytest\nbuild:\n\tgo build ./...\n.PHONY: test build\n');
    const cmds = detectVerifyCommands(dir);
    const commands = cmds.map((c) => c.command);
    for (const expected of ['cargo test', 'go test ./...', 'python -m pytest', 'make test', 'cargo build', 'go build ./...', 'make build']) {
      assert.ok(commands.includes(expected), `${expected} が検出される: ${commands.join(', ')}`);
    }
    assert.equal(cmds[0].kind, 'test', 'testが先頭');
    assert.equal(new Set(commands).size, commands.length, '重複なし');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('github: parseRepoUrl', () => {
  assert.deepEqual(parseRepoUrl('jikantoki/kinomi'), { owner: 'jikantoki', repo: 'kinomi' });
  assert.deepEqual(parseRepoUrl('https://github.com/jikantoki/kinomi.git'), { owner: 'jikantoki', repo: 'kinomi' });
  assert.deepEqual(parseRepoUrl('git@github.com:jikantoki/kinomi.git'), { owner: 'jikantoki', repo: 'kinomi' });
  assert.deepEqual(parseRepoUrl('ssh://git@github.com/jikantoki/kinomi'), { owner: 'jikantoki', repo: 'kinomi' });
  assert.equal(parseRepoUrl('https://example.com/foo'), null);
  assert.equal(parseRepoUrl(''), null);
});

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [pattern, respond] of routes) {
      if (url.includes(pattern)) {
        const { status = 200, body } = respond(init);
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => JSON.stringify(body),
        };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'Not Found' }) };
  };
  return { fetchImpl, calls };
}

test('github: listIssues はPRを除外し、tokenヘッダを付ける', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['/repos/jikantoki/kinomi/issues', () => ({
      body: [
        { number: 1, title: 'バグ', state: 'open', html_url: 'https://github.com/jikantoki/kinomi/issues/1', user: { login: 'jikantoki' }, labels: [{ name: 'bug' }] },
        { number: 2, title: 'PR', state: 'open', html_url: 'https://github.com/jikantoki/kinomi/pull/2', user: { login: 'jikantoki' }, labels: [], pull_request: {} },
      ],
    })],
  ]);
  const issues = await listIssues({ owner: 'jikantoki', repo: 'kinomi', token: 'secret-token', fetchImpl });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].number, 1);
  assert.deepEqual(issues[0].labels, ['bug']);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret-token');
});

test('github: createPullRequest と getCheckRuns のCI要約', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['/pulls', (init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.title, 'v0.2');
      assert.equal(body.head, 'feature/v02');
      return { status: 201, body: { number: 7, title: body.title, html_url: 'https://github.com/jikantoki/kinomi/pull/7', state: 'open', draft: false, head: { ref: body.head }, base: { ref: body.base } } };
    }],
    ['/check-runs', () => ({
      body: {
        total_count: 3,
        check_runs: [
          { id: 1, name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://example.com/1' },
          { id: 2, name: 'lint', status: 'completed', conclusion: 'failure', html_url: 'https://example.com/2' },
          { id: 3, name: 'build', status: 'in_progress', conclusion: null, html_url: 'https://example.com/3' },
        ],
      },
    })],
  ]);
  const client = createGitHubClient({ fetchImpl });
  const pr = await client.createPullRequest('jikantoki/kinomi', undefined, { title: 'v0.2', head: 'feature/v02' });
  assert.equal(pr.number, 7);
  assert.equal(pr.base, 'main');

  const ci = await client.getCheckRuns('jikantoki', 'kinomi', 'feature/v02');
  assert.equal(ci.state, 'failure');
  assert.deepEqual(ci.counts, { success: 1, failure: 1, pending: 1, other: 0 });
  assert.ok(calls.some((c) => c.url.includes('/commits/feature%2Fv02/check-runs')));
});

test('github: APIエラーはGitHubError', async () => {
  const { fetchImpl } = mockFetch([]);
  const client = createGitHubClient({ fetchImpl });
  await assert.rejects(
    () => client.listIssues('jikantoki', 'nope'),
    (err) => err.name === 'GitHubError' && err.status === 404,
  );
});
