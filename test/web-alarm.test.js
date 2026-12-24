import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampSeconds,
  buildBeepPattern,
  buildVibrationPattern,
  chooseMethod,
  ringAlarm,
  stopAlarm,
  isRinging,
  DEFAULT_ALARM_SECONDS,
  MAX_ALARM_SECONDS,
} from '../web/alarm.js';

test('clampSeconds: 既定値と上限・下限', () => {
  assert.equal(clampSeconds(undefined), DEFAULT_ALARM_SECONDS);
  assert.equal(clampSeconds(0), DEFAULT_ALARM_SECONDS);
  assert.equal(clampSeconds(-5), DEFAULT_ALARM_SECONDS);
  assert.equal(clampSeconds('abc'), DEFAULT_ALARM_SECONDS);
  assert.equal(clampSeconds(10), 10);
  assert.equal(clampSeconds(99999), MAX_ALARM_SECONDS);
});

test('buildBeepPattern: 880/1320Hz交互で全体を覆う', () => {
  const beeps = buildBeepPattern(2);
  assert.equal(beeps.length, 5); // 0,400,800,1200,1600ms
  assert.deepEqual(beeps.map((b) => b.freq), [880, 1320, 880, 1320, 880]);
  assert.equal(beeps[0].startMs, 0);
  const last = beeps[beeps.length - 1];
  assert.ok(last.startMs + last.durMs <= 2000);
});

test('buildVibrationPattern: 合計が指定秒数以内', () => {
  const pattern = buildVibrationPattern(3);
  const total = pattern.reduce((a, b) => a + b, 0);
  assert.ok(total <= 3000);
  assert.ok(total > 2000);
  assert.equal(pattern[0], 500);
});

test('chooseMethod: Capacitor優先、無ければWeb Audio、どちらも無ければnone', () => {
  const plugin = { ring() {}, stop() {} };
  class FakeAudioContext {}
  assert.equal(chooseMethod({ capacitorPlugin: plugin, AudioContext: FakeAudioContext }), 'capacitor');
  assert.equal(chooseMethod({ capacitorPlugin: null, AudioContext: FakeAudioContext }), 'webaudio');
  assert.equal(chooseMethod({ capacitorPlugin: {}, AudioContext: null }), 'none');
  assert.equal(chooseMethod({}), 'none');
});

function mockAudioContextClass(calls) {
  return class MockAudioContext {
    constructor() { this.currentTime = 0; this.destination = {}; calls.push('ctx'); }
    async resume() { calls.push('resume'); }
    createGain() {
      const gain = { gain: { value: 0 }, connect() { calls.push('gain.connect'); } };
      calls.push(gain);
      return gain;
    }
    createOscillator() {
      return {
        type: '',
        frequency: { value: 0 },
        connect() {},
        start(t) { calls.push(['osc.start', t]); },
        stop(t) { calls.push(['osc.stop', t]); },
      };
    }
    async close() { calls.push('ctx.close'); }
  };
}

test('ringAlarm: Capacitorプラグインがあればそれを使う', async () => {
  const calls = [];
  const plugin = {
    async ring(opts) { calls.push(['ring', opts]); },
    async stop() { calls.push(['stop']); },
  };
  const result = await ringAlarm({ seconds: 20, env: { capacitorPlugin: plugin, AudioContext: null } });
  assert.deepEqual(result, { method: 'capacitor', seconds: 20 });
  assert.deepEqual(calls, [['ring', { seconds: 20 }]]);
  assert.equal(isRinging(), true);
  await stopAlarm();
  assert.deepEqual(calls[1], ['stop']);
  assert.equal(isRinging(), false);
});

test('ringAlarm: プラグインが無ければWeb Audio＋振動＋WakeLock', async () => {
  const calls = [];
  const vibrateCalls = [];
  let wakeLockReleased = false;
  const env = {
    capacitorPlugin: null,
    AudioContext: mockAudioContextClass(calls),
    navigator: {
      vibrate(pattern) { vibrateCalls.push(pattern); return true; },
      wakeLock: {
        async request(kind) {
          assert.equal(kind, 'screen');
          return { async release() { wakeLockReleased = true; } };
        },
      },
    },
  };
  const result = await ringAlarm({ seconds: 2, env });
  assert.equal(result.method, 'webaudio');
  const gain = calls.find((c) => typeof c === 'object' && c.gain);
  assert.equal(gain.gain.value, 1.0);
  assert.equal(calls.filter((c) => Array.isArray(c) && c[0] === 'osc.start').length, 5);
  assert.equal(vibrateCalls.length, 1);
  assert.ok(Array.isArray(vibrateCalls[0]));

  await stopAlarm();
  assert.equal(vibrateCalls[1], 0);
  assert.equal(wakeLockReleased, true);
  assert.ok(calls.includes('ctx.close'));
  assert.equal(isRinging(), false);
});

test('ringAlarm: 手段が無ければnoneを返し例外を投げない', async () => {
  const result = await ringAlarm({ seconds: 5, env: { capacitorPlugin: null, AudioContext: null, navigator: null } });
  assert.deepEqual(result, { method: 'none', seconds: 5 });
  assert.equal(isRinging(), false);
});

test('ringAlarm: 再度鳴らすと前のアラームを止める', async () => {
  const calls = [];
  const plugin = {
    async ring() { calls.push('ring'); },
    async stop() { calls.push('stop'); },
  };
  const env = { capacitorPlugin: plugin, AudioContext: null };
  await ringAlarm({ seconds: 10, env });
  await ringAlarm({ seconds: 10, env });
  assert.deepEqual(calls, ['ring', 'stop', 'ring']);
  await stopAlarm();
});
