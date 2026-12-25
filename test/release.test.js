import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  askYesNo,
  decideConflict,
  findArtifacts,
  formatBytes,
  parseArgs,
  parseRepoSlug,
  readVersion,
  runRelease,
  tagForVersion,
} from '../tools/release.mjs';
import { PassThrough } from 'node:stream';

function makeRepo(t, version = '1.2.3') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'kinomi', version }));
  return root;
}

function writeFile(root, rel, content = 'x') {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

// gh / git をモックする runner。releaseExists でバージョン被りを再現する。
function mockRunner({ releaseExists = false, ghPresent = true } = {}) {
  const calls = [];
  const runner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh' && args[0] === '--version') {
      return ghPresent
        ? { status: 0, stdout: 'gh version 2.0.0', stderr: '', error: null }
        : { status: null, stdout: '', stderr: '', error: new Error('ENOENT') };
    }
    if (command === 'git') {
      return { status: 0, stdout: 'git@github.com:jikantoki/kinomi.git\n', stderr: '', error: null };
    }
    if (command === 'gh' && args[0] === 'release' && args[1] === 'view') {
      if (releaseExists || calls.some((c) => c[1] === 'release' && (c[2] === 'create' || c[2] === 'upload'))) {
        return {
          status: 0,
          stdout: JSON.stringify({ url: 'https://github.com/jikantoki/kinomi/releases/tag/v1.2.3' }),
          stderr: '',
          error: null,
        };
      }
      return { status: 1, stdout: '', stderr: 'release not found', error: null };
    }
    return { status: 0, stdout: '', stderr: '', error: null };
  };
  runner.calls = calls;
  return runner;
}

test('バージョン取得とタグ生成', (t) => {
  const root = makeRepo(t, '0.28.0');
  assert.equal(readVersion(root), '0.28.0');
  assert.equal(tagForVersion('0.28.0'), 'v0.28.0');
  assert.equal(tagForVersion('v0.28.0'), 'v0.28.0');
});

test('成果物探索: 既定パス・引数パス・同名は新しい方・欠落明示', (t) => {
  const root = makeRepo(t);
  writeFile(root, 'dist/Kinomi-Setup.exe');
  writeFile(root, 'dist/Kinomi.AppImage');
  writeFile(root, 'android/android/app/build/outputs/apk/release/app-release.apk');
  writeFile(root, 'android/android/app/build/outputs/bundle/release/app-release.aab');
  writeFile(root, 'dist/readme.txt');
  const old = writeFile(root, 'release/Kinomi-Setup.exe', 'old');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(old, past, past);
  const extra = writeFile(root, 'custom/Kinomi.dmg');

  const { artifacts, missingDirs, duplicates } = findArtifacts(root, ['custom']);
  assert.deepEqual(
    artifacts.map((a) => a.name).sort(),
    ['Kinomi-Setup.exe', 'Kinomi.AppImage', 'Kinomi.dmg', 'app-release.aab', 'app-release.apk'],
  );
  assert.equal(artifacts.find((a) => a.name === 'Kinomi.dmg').path, extra);
  assert.equal(artifacts.find((a) => a.name === 'app-release.apk').kind, 'Android');
  assert.equal(duplicates.length, 1);
  assert.ok(missingDirs.includes('dist-electron'));

  const none = findArtifacts(makeRepo(t));
  assert.equal(none.artifacts.length, 0);
  assert.ok(none.missingDirs.length > 0);
});

test('被り判定ロジック', () => {
  assert.equal(decideConflict({ exists: false }), 'create');
  assert.equal(decideConflict({ exists: true, force: true }), 'overwrite');
  assert.equal(decideConflict({ exists: true, interactive: true }), 'prompt');
  assert.equal(decideConflict({ exists: true, interactive: true, answer: true }), 'overwrite');
  assert.equal(decideConflict({ exists: true, interactive: true, answer: false }), 'abort');
  // 非対話は安全側で中止
  assert.equal(decideConflict({ exists: true, interactive: false }), 'abort');
});

test('引数解析とリポジトリ判定', () => {
  const options = parseArgs(['--yes', '--repo=jikantoki/kinomi', 'dist/app.apk']);
  assert.equal(options.yes, true);
  assert.equal(options.repo, 'jikantoki/kinomi');
  assert.deepEqual(options.paths, ['dist/app.apk']);
  assert.throws(() => parseArgs(['--unknown']), /不明なオプション/);

  assert.equal(parseRepoSlug('git@github.com:jikantoki/kinomi.git'), 'jikantoki/kinomi');
  assert.equal(parseRepoSlug('https://github.com/jikantoki/kinomi.git'), 'jikantoki/kinomi');
  assert.equal(parseRepoSlug('jikantoki/kinomi'), 'jikantoki/kinomi');
  assert.equal(parseRepoSlug(''), null);
  assert.equal(formatBytes(1536), '1.5 KB');
});

test('askYesNo: y/n/空/再質問', async () => {
  const run = async (inputText) => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const promise = askYesNo('よいですか？', { input, output });
    input.write(inputText);
    return promise;
  };
  assert.equal(await run('y\n'), true);
  assert.equal(await run('n\n'), false);
  assert.equal(await run('\n'), false);
  assert.equal(await run('maybe\nyes\n'), true);
});

test('runRelease: 被りなしで作成（--yes）', async (t) => {
  const root = makeRepo(t);
  writeFile(root, 'dist/Kinomi-Setup.exe');
  const runner = mockRunner({ releaseExists: false });
  const logs = [];
  const result = await runRelease({
    rootDir: root,
    options: parseArgs(['--yes']),
    env: {},
    interactive: false,
    runner,
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'create');
  assert.equal(result.tag, 'v1.2.3');
  assert.ok(result.url.includes('/releases/tag/v1.2.3'));
  const create = runner.calls.find((c) => c[1] === 'release' && c[2] === 'create');
  assert.ok(create.includes('v1.2.3'));
  assert.ok(create.some((arg) => arg.endsWith('Kinomi-Setup.exe')));
});

test('runRelease: バージョン被りで y なら上書き、n なら中止', async (t) => {
  const root = makeRepo(t);
  writeFile(root, 'dist/Kinomi-Setup.exe');

  const yesRunner = mockRunner({ releaseExists: true });
  const yesLogs = [];
  const yesResult = await runRelease({
    rootDir: root,
    options: parseArgs([]),
    env: {},
    interactive: true,
    runner: yesRunner,
    ask: async () => true,
    log: (line) => yesLogs.push(line),
  });
  assert.equal(yesResult.ok, true);
  assert.equal(yesResult.action, 'overwrite');
  assert.ok(yesLogs.some((line) => line.includes('バージョン被り')));
  const upload = yesRunner.calls.find((c) => c[1] === 'release' && c[2] === 'upload');
  assert.ok(upload.includes('--clobber'));

  const noRunner = mockRunner({ releaseExists: true });
  const noResult = await runRelease({
    rootDir: root,
    options: parseArgs([]),
    env: {},
    interactive: true,
    runner: noRunner,
    ask: async () => false,
    log: () => {},
  });
  assert.equal(noResult.ok, false);
  assert.equal(noResult.action, 'abort');
  assert.ok(!noRunner.calls.some((c) => c[2] === 'upload' || c[2] === 'create'));
});

test('runRelease: 被り＋非対話は中止、--force で上書き', async (t) => {
  const root = makeRepo(t);
  writeFile(root, 'dist/app.apk');

  const abortResult = await runRelease({
    rootDir: root,
    options: parseArgs([]),
    env: {},
    interactive: false,
    runner: mockRunner({ releaseExists: true }),
    log: () => {},
  });
  assert.equal(abortResult.ok, false);
  assert.equal(abortResult.action, 'abort');
  assert.match(abortResult.reason, /--yes \/ --force/);

  const forceResult = await runRelease({
    rootDir: root,
    options: parseArgs(['--force']),
    env: {},
    interactive: false,
    runner: mockRunner({ releaseExists: true }),
    log: () => {},
  });
  assert.equal(forceResult.ok, true);
  assert.equal(forceResult.action, 'overwrite');
});

test('runRelease: 成果物なし・ghなし・dry-run', async (t) => {
  const empty = makeRepo(t);
  const noArtifacts = await runRelease({
    rootDir: empty,
    options: parseArgs(['--yes']),
    env: {},
    interactive: false,
    runner: mockRunner(),
    log: () => {},
  });
  assert.equal(noArtifacts.ok, false);
  assert.equal(noArtifacts.action, 'no-artifacts');

  const root = makeRepo(t);
  writeFile(root, 'dist/Kinomi.dmg');
  const logs = [];
  const noGh = await runRelease({
    rootDir: root,
    options: parseArgs(['--yes']),
    env: {},
    interactive: false,
    runner: mockRunner({ ghPresent: false }),
    log: (line) => logs.push(line),
  });
  assert.equal(noGh.ok, false);
  assert.equal(noGh.action, 'no-gh');
  assert.ok(logs.some((line) => line.includes('gh auth login')));

  const dryRun = await runRelease({
    rootDir: root,
    options: parseArgs(['--dry-run']),
    env: {},
    interactive: false,
    runner: mockRunner({ ghPresent: false }),
    log: () => {},
  });
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.action, 'dry-run');
});
