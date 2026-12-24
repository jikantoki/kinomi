import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  buildKeepAwakeCommand,
  createKeepAwake,
  normalizeKeepAwake,
  shouldKeepAwake,
} from '../src/keepawake.js';

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0); };
  child.unref = () => {};
  return child;
}

test('設定の正規化と有効判定', () => {
  assert.deepEqual(normalizeKeepAwake(undefined), {
    enabled: true, preventDisplaySleep: true, onlyDuringTask: true,
  });
  assert.equal(shouldKeepAwake({ enabled: true, onlyDuringTask: true }, true), true);
  assert.equal(shouldKeepAwake({ enabled: true, onlyDuringTask: true }, false), false);
  assert.equal(shouldKeepAwake({ enabled: true, onlyDuringTask: false }, false), true);
  assert.equal(shouldKeepAwake({ enabled: false, onlyDuringTask: false }, true), false);
});

test('Windows: SetThreadExecutionStateのフラグが画面オフ回避で変わる', () => {
  const withDisplay = buildKeepAwakeCommand({ platform: 'win32', preventDisplaySleep: true });
  assert.equal(withDisplay.command, 'powershell.exe');
  assert.match(withDisplay.args.at(-1), /SetThreadExecutionState/);
  assert.ok(withDisplay.args.at(-1).includes(String(0x80000003)));
  const systemOnly = buildKeepAwakeCommand({ platform: 'win32', preventDisplaySleep: false });
  assert.ok(systemOnly.args.at(-1).includes(String(0x80000001)));
  assert.ok(!systemOnly.args.at(-1).includes(String(0x80000003)));
});

test('macOS: caffeinate、Linux: systemd-inhibit', () => {
  assert.deepEqual(
    buildKeepAwakeCommand({ platform: 'darwin', preventDisplaySleep: true }).args,
    ['-i', '-d'],
  );
  assert.deepEqual(
    buildKeepAwakeCommand({ platform: 'darwin', preventDisplaySleep: false }).args,
    ['-i'],
  );
  const linux = buildKeepAwakeCommand({ platform: 'linux', preventDisplaySleep: true });
  assert.equal(linux.command, 'systemd-inhibit');
  assert.ok(linux.args.includes('--what=sleep:idle'));
  const linuxSystemOnly = buildKeepAwakeCommand({ platform: 'linux', preventDisplaySleep: false });
  assert.ok(linuxSystemOnly.args.includes('--what=sleep'));
  assert.equal(buildKeepAwakeCommand({ platform: 'freebsd' }), null);
});

test('start/stop: 常駐プロセスを保持し、二重startはしない', () => {
  const spawned = [];
  const ka = createKeepAwake({
    platform: 'linux',
    spawnImpl: (command, args) => { spawned.push({ command, args }); return fakeChild(); },
  });
  assert.equal(ka.isActive(), false);
  const first = ka.start();
  assert.equal(first.ok, true);
  assert.equal(ka.isActive(), true);
  assert.equal(ka.start().alreadyActive, true);
  assert.equal(spawned.length, 1);
  assert.equal(ka.stop().ok, true);
  assert.equal(ka.isActive(), false);
  assert.equal(ka.stop().alreadyStopped, true);
});

test('起動失敗・コマンド不在でも例外を投げず理由を返す', () => {
  const throwing = createKeepAwake({
    platform: 'linux',
    spawnImpl: () => { throw new Error('spawn失敗'); },
  });
  const result = throwing.start();
  assert.equal(result.ok, false);
  assert.match(result.reason, /起動できませんでした/);
  assert.equal(throwing.isActive(), false);

  const missing = createKeepAwake({
    platform: 'linux',
    spawnImpl: () => {
      const child = fakeChild();
      queueMicrotask(() => {
        const err = new Error('not found');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    },
  });
  assert.equal(missing.start().ok, true);
  return new Promise((resolve) => {
    setImmediate(() => {
      assert.equal(missing.isActive(), false);
      assert.match(missing.status().error, /systemd-inhibit が見つかりません/);
      resolve();
    });
  });
});

test('未対応プラットフォームでは理由付きで無効', () => {
  const ka = createKeepAwake({ platform: 'freebsd', spawnImpl: () => fakeChild() });
  const result = ka.start();
  assert.equal(result.ok, false);
  assert.match(result.reason, /未対応/);
});
