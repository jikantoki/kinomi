import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ringAlarm } from '../src/alarm.js';

function mockExec(handler = () => {}) {
  const calls = [];
  const execImpl = async (command, args, options) => {
    calls.push({ command, args, options });
    return handler(command, args, options);
  };
  return { calls, execImpl };
}

test('Windows: guiClient.alarm があればヘルパー経路を使う', async () => {
  const seen = [];
  const guiClient = { alarm: async (args) => { seen.push(args); } };
  const { calls, execImpl } = mockExec();
  const r = await ringAlarm({ seconds: 5, platform: 'win32', guiClient, execImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'win32-helper');
  assert.deepEqual(seen, [{ seconds: 5, maxVolume: true }]);
  assert.equal(calls.length, 0);
});

test('Windows: ヘルパー失敗時はPowerShellへフォールバック', async () => {
  const guiClient = { alarm: async () => { throw new Error('helper_not_found'); } };
  const { calls, execImpl } = mockExec();
  const r = await ringAlarm({ seconds: 3, platform: 'win32', guiClient, execImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'powershell');
  assert.match(r.fallbackFrom, /helper_not_found/);
  assert.equal(calls[0].command, 'powershell.exe');
  const script = calls[0].args.at(-1);
  assert.match(script, /SendKeys\(\[char\]175\)/); // 音量アップ連打
  assert.match(script, /\[console\]::Beep\(880, 400\)/);
  assert.match(script, /\[console\]::Beep\(1320, 400\)/);
  assert.match(script, /AddSeconds\(3\)/);
});

test('Windows: guiClient無し・maxVolume=false なら音量を触らない', async () => {
  const { calls, execImpl } = mockExec();
  const r = await ringAlarm({ seconds: 2, maxVolume: false, platform: 'win32', execImpl });
  assert.equal(r.ok, true);
  assert.equal(r.maxVolume, false);
  assert.doesNotMatch(calls[0].args.at(-1), /SendKeys/);
});

test('Windows: powershell.exe が無ければ powershell を試す', async () => {
  const { calls, execImpl } = mockExec((command) => {
    if (command === 'powershell.exe') throw new Error('ENOENT');
  });
  const r = await ringAlarm({ platform: 'win32', execImpl });
  assert.equal(r.ok, true);
  assert.deepEqual(calls.map((c) => c.command), ['powershell.exe', 'powershell']);
});

test('macOS: osascriptで音量最大 + afplay繰り返し', async () => {
  const { calls, execImpl } = mockExec();
  const r = await ringAlarm({ seconds: 8, platform: 'darwin', execImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'afplay');
  const script = calls[0].args.at(-1);
  assert.match(script, /set volume output volume 100/);
  assert.match(script, /afplay \/System\/Library\/Sounds\/Glass\.aiff/);
});

test('Linux: pactl/amixerで音量最大 + paplay、無ければベル', async () => {
  const { calls, execImpl } = mockExec();
  const r = await ringAlarm({ seconds: 8, platform: 'linux', execImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'paplay');
  const script = calls[0].args.at(-1);
  assert.match(script, /pactl set-sink-volume @DEFAULT_SINK@ 100%/);
  assert.match(script, /amixer -q sset Master unmute 100%/);
  assert.match(script, /paplay/);
  assert.match(script, /printf/);
});

test('失敗しても例外を投げず ok:false を返す', async () => {
  const { execImpl } = mockExec(() => { throw new Error('no audio device'); });
  const r = await ringAlarm({ platform: 'linux', execImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /no audio device/);

  const win = await ringAlarm({
    platform: 'win32',
    guiClient: { alarm: async () => { throw new Error('dead'); } },
    execImpl,
  });
  assert.equal(win.ok, false);
  assert.match(win.error, /no audio device/);
});

test('seconds の正規化（既定10・上限600・不正値は既定）', async () => {
  const seen = [];
  const guiClient = { alarm: async (args) => { seen.push(args.seconds); } };
  await ringAlarm({ platform: 'win32', guiClient });
  await ringAlarm({ seconds: 99999, platform: 'win32', guiClient });
  await ringAlarm({ seconds: 'abc', platform: 'win32', guiClient });
  await ringAlarm({ seconds: -5, platform: 'win32', guiClient });
  assert.deepEqual(seen, [10, 600, 10, 10]);
});
