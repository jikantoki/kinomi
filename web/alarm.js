// Kinomi アラーム（ブラウザ / Android(Capacitor) 共通）。
//
// 作業完了・承認要求を、寝ていても気づける大きい音で知らせるためのもの。
// 優先順位:
//   1. Capacitor ネイティブプラグイン KinomiAlarm（Android: STREAM_ALARM を
//      最大音量にしてアラーム音をループ再生＋振動。マナーモードでも鳴る）
//   2. Web Audio フォールバック（Oscillator + gain最大 + navigator.vibrate
//      + WakeLock）。ブラウザでは端末音量やマナーモードは上書きできない。
//
// ブラウザでは <script type="module" src="alarm.js"> で読み込み、
// window.KinomiAlarm として公開する。Node テストからは ESM import できる。

export const DEFAULT_ALARM_SECONDS = 15;
export const MAX_ALARM_SECONDS = 300;

// ---- 純粋部分（Node テスト対象） ----

export function clampSeconds(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ALARM_SECONDS;
  return Math.min(Math.max(Math.round(n), 1), MAX_ALARM_SECONDS);
}

// 880Hz / 1320Hz を 0.4 秒間隔で交互に鳴らすビープ列を生成する。
export function buildBeepPattern(seconds) {
  const totalMs = clampSeconds(seconds) * 1000;
  const stepMs = 400;
  const beeps = [];
  for (let startMs = 0, i = 0; startMs < totalMs; startMs += stepMs, i++) {
    beeps.push({
      freq: i % 2 === 0 ? 880 : 1320,
      startMs,
      durMs: Math.min(320, totalMs - startMs),
    });
  }
  return beeps;
}

// navigator.vibrate 用パターン（振動/休止の交互、ms）。
export function buildVibrationPattern(seconds) {
  const totalMs = clampSeconds(seconds) * 1000;
  const pattern = [];
  let elapsed = 0;
  while (elapsed < totalMs) {
    const on = Math.min(500, totalMs - elapsed);
    pattern.push(on);
    elapsed += on;
    if (elapsed >= totalMs) break;
    const off = Math.min(250, totalMs - elapsed);
    pattern.push(off);
    elapsed += off;
  }
  return pattern;
}

// env: { capacitorPlugin, AudioContext } から使う手段を選ぶ。
export function chooseMethod(env = {}) {
  if (env.capacitorPlugin && typeof env.capacitorPlugin.ring === 'function') {
    return 'capacitor';
  }
  if (typeof env.AudioContext === 'function') return 'webaudio';
  return 'none';
}

// ---- 実行部分 ----

let active = null; // { method, stop() }

function defaultEnv() {
  const g = globalThis;
  const plugin =
    g.Capacitor?.Plugins?.KinomiAlarm ||
    (typeof g.Capacitor?.registerPlugin === 'function'
      ? g.Capacitor.registerPlugin('KinomiAlarm')
      : null);
  return {
    capacitorPlugin: plugin,
    AudioContext: g.AudioContext || g.webkitAudioContext || null,
    navigator: g.navigator || null,
  };
}

async function ringViaCapacitor(plugin, seconds) {
  await plugin.ring({ seconds });
  return {
    method: 'capacitor',
    seconds,
    stop: async () => {
      try { await plugin.stop(); } catch { /* 既に止まっていればよい */ }
    },
  };
}

async function ringViaWebAudio(env, seconds) {
  const ctx = new env.AudioContext();
  if (typeof ctx.resume === 'function') await ctx.resume().catch(() => {});

  const gain = ctx.createGain();
  gain.gain.value = 1.0; // gain 最大。端末音量そのものはブラウザから変えられない
  gain.connect(ctx.destination);

  const oscillators = buildBeepPattern(seconds).map(({ freq, startMs, durMs }) => {
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.value = freq;
    osc.connect(gain);
    const t0 = ctx.currentTime + startMs / 1000;
    osc.start(t0);
    osc.stop(t0 + durMs / 1000);
    return osc;
  });

  let wakeLock = null;
  try {
    wakeLock = await env.navigator?.wakeLock?.request?.('screen');
  } catch { wakeLock = null; }
  try { env.navigator?.vibrate?.(buildVibrationPattern(seconds)); } catch { /* 非対応端末 */ }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const osc of oscillators) { try { osc.stop(); } catch { /* 終了済み */ } }
    try { env.navigator?.vibrate?.(0); } catch { /* 非対応端末 */ }
    try { await wakeLock?.release?.(); } catch { /* 解放済み */ }
    try { await ctx.close?.(); } catch { /* 終了済み */ }
  };
  const timer = setTimeout(() => { stop(); if (active?.stop === stop) active = null; },
    seconds * 1000 + 100);
  if (typeof timer.unref === 'function') timer.unref();

  return { method: 'webaudio', seconds, stop };
}

// アラームを鳴らす。既に鳴っていれば止めてから鳴らし直す。
// 戻り値: { method: 'capacitor'|'webaudio'|'none', seconds }
export async function ringAlarm({ seconds = DEFAULT_ALARM_SECONDS, env } = {}) {
  const secs = clampSeconds(seconds);
  await stopAlarm();
  const e = env || defaultEnv();
  const method = chooseMethod(e);
  if (method === 'capacitor') {
    active = await ringViaCapacitor(e.capacitorPlugin, secs);
  } else if (method === 'webaudio') {
    active = await ringViaWebAudio(e, secs);
  } else {
    active = null;
    return { method: 'none', seconds: secs };
  }
  return { method: active.method, seconds: secs };
}

export async function stopAlarm() {
  const current = active;
  active = null;
  if (current) await current.stop();
}

export function isRinging() {
  return active !== null;
}

if (typeof globalThis.window !== 'undefined') {
  globalThis.window.KinomiAlarm = { ringAlarm, stopAlarm, isRinging };
}
