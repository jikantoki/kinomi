// 作業完了アラーム。頼んで寝てしまっても気づけるよう、
// 音量を最大化してから数秒間鳴らし続ける。
//
// 経路:
//   Windows: Win32ヘルパー（guiClient.alarm、ネイティブBeep）
//            → 無ければ PowerShell フォールバック（音量キー連打 + [console]::Beep）
//   macOS:   osascript で音量最大 + afplay でシステム音を繰り返し
//   Linux:   pactl/amixer で音量最大 + paplay/aplay、無ければベル文字
//
// アラームの失敗でタスク自体を失敗にしないため、例外は投げず
// { ok, method, seconds, maxVolume, error? } を返す。

import { execFile } from 'node:child_process';

const MAX_SECONDS = 600;

function normalizeSeconds(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return 10;
  return Math.min(n, MAX_SECONDS);
}

function defaultExec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

// PowerShell: WScript.Shell の SendKeys で音量アップキー（char 175 = VK_VOLUME_UP）を
// 連打して最大化し、[console]::Beep を周波数交互で鳴らし続ける。
function powershellScript(seconds, maxVolume) {
  const lines = [];
  if (maxVolume) {
    lines.push('$w = New-Object -ComObject WScript.Shell');
    lines.push('1..50 | ForEach-Object { $w.SendKeys([char]175) }');
  }
  lines.push(`$deadline = (Get-Date).AddSeconds(${seconds})`);
  lines.push('$high = $false');
  lines.push('while ((Get-Date) -lt $deadline) {');
  lines.push('  if ($high) { [console]::Beep(1320, 400) } else { [console]::Beep(880, 400) }');
  lines.push('  $high = -not $high');
  lines.push('}');
  return lines.join('; ');
}

function macScript(seconds, maxVolume) {
  const parts = [];
  if (maxVolume) parts.push(`osascript -e 'set volume output volume 100'`);
  parts.push(`end=$(( $(date +%s) + ${Math.ceil(seconds)} ))`);
  parts.push(
    'while [ "$(date +%s)" -lt "$end" ]; do ' +
    'afplay /System/Library/Sounds/Glass.aiff 2>/dev/null || afplay /System/Library/Sounds/Ping.aiff; ' +
    'sleep 0.2; done',
  );
  return parts.join('; ');
}

function linuxScript(seconds, maxVolume) {
  const parts = [];
  if (maxVolume) {
    parts.push(
      '(pactl set-sink-mute @DEFAULT_SINK@ 0; pactl set-sink-volume @DEFAULT_SINK@ 100%) 2>/dev/null ' +
      '|| amixer -q sset Master unmute 100% 2>/dev/null || true',
    );
  }
  parts.push(`end=$(( $(date +%s) + ${Math.ceil(seconds)} ))`);
  parts.push(
    'while [ "$(date +%s)" -lt "$end" ]; do ' +
    'paplay /usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga 2>/dev/null ' +
    '|| aplay -q /usr/share/sounds/alsa/Front_Center.wav 2>/dev/null ' +
    "|| printf '\\a'; " +
    'sleep 0.4; done',
  );
  return parts.join('; ');
}

export async function ringAlarm({
  seconds = 10,
  maxVolume = true,
  platform = process.platform,
  execImpl,
  guiClient,
} = {}) {
  const secs = normalizeSeconds(seconds);
  const loud = maxVolume !== false;
  const exec = typeof execImpl === 'function' ? execImpl : defaultExec;
  const timeout = (secs + 15) * 1000;
  let lastError = null;

  try {
    if (platform === 'win32') {
      if (guiClient && typeof guiClient.alarm === 'function') {
        try {
          await guiClient.alarm({ seconds: secs, maxVolume: loud });
          return { ok: true, method: 'win32-helper', seconds: secs, maxVolume: loud };
        } catch (err) {
          lastError = err; // ヘルパー不在・旧版など。PowerShellへ落とす
        }
      }
      const script = powershellScript(secs, loud);
      try {
        await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout });
      } catch (err) {
        lastError = err;
        await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout });
      }
      return {
        ok: true, method: 'powershell', seconds: secs, maxVolume: loud,
        ...(lastError ? { fallbackFrom: String(lastError.message || lastError) } : {}),
      };
    }

    if (platform === 'darwin') {
      await exec('sh', ['-c', macScript(secs, loud)], { timeout });
      return { ok: true, method: 'afplay', seconds: secs, maxVolume: loud };
    }

    if (platform === 'linux') {
      await exec('sh', ['-c', linuxScript(secs, loud)], { timeout });
      return { ok: true, method: 'paplay', seconds: secs, maxVolume: loud };
    }

    // 未対応プラットフォームでもベルだけは試みる
    await exec('sh', ['-c', `printf '\\a\\a\\a'`], { timeout });
    return { ok: true, method: 'bell', seconds: secs, maxVolume: loud };
  } catch (err) {
    return {
      ok: false,
      method: platform === 'win32' ? 'powershell' : platform,
      seconds: secs,
      maxVolume: loud,
      error: String(err?.message || err),
    };
  }
}
