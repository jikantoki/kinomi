// 実行中のスリープ/画面オフ回避（CLI・ヘッドレス用）。
// Electron側は powerSaveBlocker を使う（electron/main.js）。ここは常駐子プロセスで保持する。
// 失敗してもタスクを止めない: start() は例外を投げず {ok:false, reason} を返す。
import { spawn } from 'node:child_process';

export const DEFAULT_KEEP_AWAKE = {
  enabled: true,
  preventDisplaySleep: true,
  onlyDuringTask: true,
};

export function normalizeKeepAwake(raw) {
  return { ...DEFAULT_KEEP_AWAKE, ...(raw && typeof raw === 'object' ? raw : {}) };
}

// いま回避を有効にすべきか（Electron/CLI共通の判定）。
export function shouldKeepAwake(settings, taskRunning) {
  const s = normalizeKeepAwake(settings);
  if (!s.enabled) return false;
  return s.onlyDuringTask ? Boolean(taskRunning) : true;
}

// Windows: SetThreadExecutionState を常駐PowerShellプロセスのスレッドで保持する。
// ES_CONTINUOUS(0x80000000) | ES_SYSTEM_REQUIRED(0x1) [| ES_DISPLAY_REQUIRED(0x2)]
// プロセス終了でスレッド状態も消えるため、stop()（kill）で解除される。
function windowsScript(preventDisplaySleep) {
  const flags = preventDisplaySleep ? 0x80000003 : 0x80000001;
  return [
    "$ErrorActionPreference='Stop'",
    "Add-Type -Namespace Kinomi -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    `while ($true) { [Kinomi.Power]::SetThreadExecutionState([uint32]${flags}) | Out-Null; Start-Sleep -Seconds 30 }`,
  ].join('; ');
}

export function buildKeepAwakeCommand({ platform = process.platform, preventDisplaySleep = true } = {}) {
  if (platform === 'win32') {
    return {
      method: 'SetThreadExecutionState (PowerShell常駐)',
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsScript(preventDisplaySleep)],
    };
  }
  if (platform === 'darwin') {
    // -i: システムスリープ防止、-d: ディスプレイスリープ防止
    return {
      method: 'caffeinate',
      command: 'caffeinate',
      args: preventDisplaySleep ? ['-i', '-d'] : ['-i'],
    };
  }
  if (platform === 'linux') {
    return {
      method: 'systemd-inhibit',
      command: 'systemd-inhibit',
      args: [
        `--what=${preventDisplaySleep ? 'sleep:idle' : 'sleep'}`,
        '--who=Kinomi',
        '--why=Kinomiタスク実行中',
        '--mode=block',
        'sleep', 'infinity',
      ],
    };
  }
  return null;
}

export function createKeepAwake({
  platform = process.platform,
  preventDisplaySleep = true,
  spawnImpl = spawn,
  // 互換用に受け付ける（現行実装は常駐プロセス方式のため spawn のみ使用）
  execImpl = null,
} = {}) {
  void execImpl;
  let child = null;
  let lastError = '';

  function isActive() {
    return Boolean(child) && child.exitCode === null && !child.killed;
  }

  function status() {
    const cmd = buildKeepAwakeCommand({ platform, preventDisplaySleep });
    return {
      active: isActive(),
      method: cmd?.method || null,
      preventDisplaySleep,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  function start() {
    if (isActive()) return { ok: true, alreadyActive: true, ...status() };
    const cmd = buildKeepAwakeCommand({ platform, preventDisplaySleep });
    if (!cmd) {
      lastError = `このプラットフォーム（${platform}）ではスリープ回避に未対応です`;
      return { ok: false, reason: lastError, ...status() };
    }
    try {
      child = spawnImpl(cmd.command, cmd.args, { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      child = null;
      lastError = `スリープ回避プロセスを起動できませんでした: ${err.message}`;
      return { ok: false, reason: lastError, ...status() };
    }
    if (!child || typeof child.on !== 'function') {
      child = null;
      lastError = 'スリープ回避プロセスを起動できませんでした';
      return { ok: false, reason: lastError, ...status() };
    }
    lastError = '';
    child.on('error', (err) => {
      // systemd-inhibit が無い環境など。タスクは止めず、理由だけ記録する。
      lastError = err.code === 'ENOENT'
        ? `${cmd.command} が見つかりません（この環境ではスリープ回避できません）`
        : `スリープ回避プロセスのエラー: ${err.message}`;
      child = null;
    });
    child.on('exit', () => { child = null; });
    // 子プロセスが親の終了を妨げないようにする（常駐だが道連れにはしない）。
    child.unref?.();
    return { ok: true, ...status() };
  }

  function stop() {
    if (!child) return { ok: true, alreadyStopped: true, ...status() };
    try { child.kill(); } catch { /* 既に終了している場合は無視 */ }
    child = null;
    return { ok: true, ...status() };
  }

  return { start, stop, isActive, status };
}
