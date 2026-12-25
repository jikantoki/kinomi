// GUI代理操作クライアント。Win32ヘルパー（native/win32-helper/kinomi-helper.exe）を
// 子プロセスとして起動し、stdin/stdout の JSON Lines でやり取りする。
// 前提: Windows。ヘルパーは build.ps1 でビルドしておくこと。
// 安全策: 入力系コマンドは expectTitle を渡すと、前面ウィンドウのタイトルが
// 部分一致しない場合にヘルパー側が入力せずエラーにする。
// UI Automation（uiTree/uiFind/uiInvoke/uiSetValue）は要素矩形・Invoke/Value
// パターンで操作する本線。要素が取れない画面（リモートデスクトップ/ゲーム等）
// では ui_not_found / ui_unavailable になり、座標クリックへ落とす。
// 緊急停止は stop()（プロセス終了）。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class GuiError extends Error {
  constructor(message, { code = 'gui_error' } = {}) {
    super(message);
    this.name = 'GuiError';
    this.code = code;
  }
}

export function defaultHelperPath() {
  // パッケージ版（electron-builder）では extraResources の
  // resources/win32-helper/kinomi-helper.exe を使う
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'win32-helper', 'kinomi-helper.exe');
    if (existsSync(packaged)) return packaged;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', 'native', 'win32-helper', 'kinomi-helper.exe');
}

export function createGuiClient({
  helperPath = defaultHelperPath(),
  spawnImpl,
  platform = process.platform,
  timeoutMs = 15000,
} = {}) {
  const injected = typeof spawnImpl === 'function';
  const doSpawn = injected ? spawnImpl : spawn;

  let child = null;
  let nextId = 1;
  let buffer = '';
  let stderrTail = '';
  const pending = new Map();

  function failAll(err) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  }

  function ensureStarted() {
    if (child) return child;
    if (platform !== 'win32' && !injected) {
      throw new GuiError(
        `GUI代理操作はWindows専用です（現在のplatform: ${platform}）。` +
        'Windows機でKinomiを起動するか、遠隔操作経由でWindows側に実行させてください',
        { code: 'unsupported_platform' });
    }
    if (!injected && !existsSync(helperPath)) {
      throw new GuiError(
        `Win32ヘルパーが見つかりません: ${helperPath}\n` +
        'native/win32-helper/build.ps1 を実行して kinomi-helper.exe をビルドしてください',
        { code: 'helper_not_found' });
    }
    buffer = '';
    stderrTail = '';
    child = doSpawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const proc = child;

    proc.stdout.setEncoding?.('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new GuiError(msg.error || 'ヘルパーがエラーを返しました', { code: msg.code || 'helper_error' }));
      }
    });
    proc.stderr?.setEncoding?.('utf8');
    proc.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    proc.on('error', (err) => {
      if (child === proc) child = null;
      failAll(new GuiError(`Win32ヘルパーを起動できません: ${err.message}`, { code: 'spawn_failed' }));
    });
    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      const detail = stderrTail.trim() ? `\nstderr: ${stderrTail.trim()}` : '';
      failAll(new GuiError(
        `Win32ヘルパーが終了しました (code=${code}, signal=${signal})${detail}`,
        { code: 'helper_exited' }));
    });
    return proc;
  }

  function call(cmd, args = {}, { timeout = timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = ensureStarted();
      } catch (err) {
        reject(err);
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        // 応答が無いヘルパーは状態不明なので落とす。次の呼び出しで再起動される。
        try { proc.kill(); } catch { /* noop */ }
        if (child === proc) child = null;
        reject(new GuiError(`GUI操作タイムアウト: ${cmd}（${timeout}ms）`, { code: 'timeout' }));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new GuiError(`Win32ヘルパーへ送信できません: ${err.message}`, { code: 'write_failed' }));
      }
    });
  }

  function checkPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new GuiError(`座標は数値で指定してください: x=${x}, y=${y}`, { code: 'invalid_args' });
    }
  }

  return {
    get running() { return child !== null; },
    ping: () => call('ping'),
    foreground: () => call('foreground'),
    screenshot: () => call('screenshot'),
    alarm({ seconds = 10, maxVolume = true } = {}) {
      return call('alarm', { seconds, maxVolume }, { timeout: (seconds + 15) * 1000 });
    },
    move({ x, y, expectTitle } = {}) {
      checkPoint(x, y);
      return call('move', { x, y, ...(expectTitle ? { expectTitle } : {}) });
    },
    click({ x, y, button = 'left', double = false, expectTitle } = {}) {
      checkPoint(x, y);
      if (!['left', 'right', 'middle'].includes(button)) {
        throw new GuiError(`buttonは left/right/middle のいずれかです: ${button}`, { code: 'invalid_args' });
      }
      return call('click', { x, y, button, double, ...(expectTitle ? { expectTitle } : {}) });
    },
    type({ text, expectTitle } = {}) {
      if (typeof text !== 'string') {
        throw new GuiError('typeには text（文字列）が必要です', { code: 'invalid_args' });
      }
      return call('type', { text, ...(expectTitle ? { expectTitle } : {}) });
    },
    key({ keys, expectTitle } = {}) {
      if (!Array.isArray(keys) || keys.length === 0 || keys.some((k) => typeof k !== 'string' || !k)) {
        throw new GuiError('keyには keys（キー名の配列、例: ["ctrl","s"]）が必要です', { code: 'invalid_args' });
      }
      return call('key', { keys, ...(expectTitle ? { expectTitle } : {}) });
    },
    scroll({ x, y, deltaY = 0, deltaX = 0, expectTitle } = {}) {
      checkPoint(x, y);
      return call('scroll', { x, y, deltaY, deltaX, ...(expectTitle ? { expectTitle } : {}) });
    },
    // ---- UI Automation ----
    uiTree({ maxElements, maxDepth, expectTitle } = {}) {
      return call('ui_tree', {
        ...(maxElements !== undefined ? { maxElements } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(expectTitle ? { expectTitle } : {}),
      });
    },
    uiFind({ name, controlType, maxElements, maxDepth, expectTitle } = {}) {
      if (!name && !controlType) {
        throw new GuiError('uiFindには name（部分一致）か controlType が必要です', { code: 'invalid_args' });
      }
      return call('ui_find', {
        ...(name ? { name } : {}),
        ...(controlType ? { controlType } : {}),
        ...(maxElements !== undefined ? { maxElements } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(expectTitle ? { expectTitle } : {}),
      });
    },
    uiInvoke({ name, controlType, expectTitle } = {}) {
      if (!name && !controlType) {
        throw new GuiError('uiInvokeには name（部分一致）か controlType が必要です', { code: 'invalid_args' });
      }
      return call('ui_invoke', {
        ...(name ? { name } : {}),
        ...(controlType ? { controlType } : {}),
        ...(expectTitle ? { expectTitle } : {}),
      });
    },
    uiSetValue({ name, controlType, text, expectTitle } = {}) {
      if (!name && !controlType) {
        throw new GuiError('uiSetValueには name（部分一致）か controlType が必要です', { code: 'invalid_args' });
      }
      if (typeof text !== 'string') {
        throw new GuiError('uiSetValueには text（文字列）が必要です', { code: 'invalid_args' });
      }
      return call('ui_set_value', {
        ...(name ? { name } : {}),
        ...(controlType ? { controlType } : {}),
        text,
        ...(expectTitle ? { expectTitle } : {}),
      });
    },
    stop() {
      if (!child) return;
      const proc = child;
      child = null;
      failAll(new GuiError('GUIクライアントを停止しました', { code: 'stopped' }));
      try { proc.stdin.end(); } catch { /* noop */ }
      try { proc.kill(); } catch { /* noop */ }
    },
  };
}
