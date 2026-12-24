// 音声指示のアダプタ層。
// STTは指示端末側の小型ローカルモデル（sherpa-onnx等）、TTSは軽量合成を想定し、
// 実装は注入式。外部コマンドで叩くアダプタも用意する。
// 安全策: 危険操作の承認は音声では不可（端末アンロック/タップ必須）。
// 「止めて」「拒否」は即時有効。
import { execFile } from 'node:child_process';

const STOP_PATTERNS = [
  /止めて|とめて|ストップ|停止|やめて|中止|キャンセル/,
  /\bstop\b/i,
];
const DENY_PATTERNS = [
  /拒否|却下|だめ|ダメ|許可しない|承認しない/,
  /\b(deny|reject|no)\b/i,
];

export function isStopUtterance(text) {
  return STOP_PATTERNS.some((re) => re.test(String(text)));
}
export function isDenyUtterance(text) {
  return DENY_PATTERNS.some((re) => re.test(String(text)));
}

// 音声だけでの危険操作承認は常時拒否（なりすまし・再生攻撃対策）。
export function approveByVoice() {
  return {
    ok: false,
    reason: '危険操作の承認は音声ではできません。端末をアンロックしてタップで承認してください',
  };
}

// stt: { start({onPartial, onFinal, onError}), stop() }
// tts: { speak(text), stop() }
export function createVoiceSession({ stt, tts, onInstruction, onStop, onPartial } = {}) {
  if (!stt || typeof stt.start !== 'function' || typeof stt.stop !== 'function') {
    throw new Error('sttアダプタ（start/stop）が必要です');
  }
  let listening = false;

  function handleFinal(text) {
    const t = String(text || '').trim();
    if (!t) return;
    if (isStopUtterance(t) || isDenyUtterance(t)) {
      tts?.stop?.();
      onStop?.(t);
      return;
    }
    onInstruction?.(t);
  }

  return {
    get listening() { return listening; },

    // push-to-talk開始
    startTalking() {
      if (listening) return;
      listening = true;
      tts?.stop?.(); // バージイン: 読み上げ中なら止める
      stt.start({
        onPartial: (text) => onPartial?.(text),
        onFinal: handleFinal,
        onError: (err) => { listening = false; throw err; },
      });
    },

    // push-to-talk終了（確定テキストはonFinal経由で届く想定）
    stopTalking() {
      if (!listening) return;
      listening = false;
      stt.stop();
    },

    speak(text) {
      return tts?.speak?.(String(text));
    },

    approveByVoice,
  };
}

// 外部コマンドSTT: 音声ファイルパスを引数で渡し、stdoutのテキストを確定結果とする。
// 例: sherpa-onnx-offline 等。{file} プレースホルダをargs内で置換する。
export function createCommandStt({ command, args = [], execImpl = execFile } = {}) {
  if (!command) throw new Error('commandが必要です');
  let handlers = null;
  return {
    start(h) { handlers = h; },
    stop() { /* ファイル単位認識のため停止は次回final抑止のみ */ handlers = null; },
    // 録音済みファイルを認識させる（push-to-talk終了後に呼ぶ）
    recognize(file) {
      const finalArgs = args.map((a) => a.replaceAll('{file}', file));
      return new Promise((resolve, reject) => {
        execImpl(command, finalArgs, { timeout: 60_000 }, (err, stdout) => {
          if (err) {
            handlers?.onError?.(err);
            reject(err);
            return;
          }
          const text = String(stdout).trim();
          handlers?.onFinal?.(text);
          resolve(text);
        });
      });
    },
  };
}

// 外部コマンドTTS: テキストを引数 {text} 置換、またはstdinで渡す。
export function createCommandTts({ command, args = [], useStdin = false, execImpl = execFile } = {}) {
  if (!command) throw new Error('commandが必要です');
  let child = null;
  return {
    speak(text) {
      const finalArgs = args.map((a) => a.replaceAll('{text}', text));
      return new Promise((resolve, reject) => {
        child = execImpl(command, finalArgs, { timeout: 60_000 }, (err) => {
          child = null;
          if (err && !err.killed) reject(err);
          else resolve();
        });
        if (useStdin && child?.stdin) {
          child.stdin.end(text);
        }
      });
    },
    stop() {
      if (child) {
        child.kill?.();
        child = null;
      }
    },
  };
}
