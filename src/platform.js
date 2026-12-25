// 作業環境クライアントのOS/シェル判定。
// Windows前提をやめ、Mac/Linuxでも同じハーネスが動く土台にする。
// 判定は決定的に行い、LLMには結果（OS・シェル構文）を伝えるだけ。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OS_LABELS = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  other: 'その他OS',
};

const SHELL_LABELS = {
  powershell: 'PowerShell',
  pwsh: 'PowerShell (pwsh)',
  cmd: 'コマンドプロンプト (cmd)',
  bash: 'bash',
  zsh: 'zsh',
  sh: 'sh',
  other: 'その他シェル',
};

function osKind(platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'other';
}

function baseName(p) {
  return String(p || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop()
    .replace(/\.(exe|bat|cmd)$/i, '').toLowerCase();
}

// PATH上（WindowsはPATHEXTも）に実行ファイルがあるか。注入された判定が優先。
function defaultShellExists(name, env, isWindows) {
  if (!name) return false;
  if (name.includes('/') || name.includes('\\')) {
    try { return fs.statSync(name).isFile(); } catch { return false; }
  }
  const dirs = String(env.PATH || env.Path || '').split(isWindows ? ';' : ':').filter(Boolean);
  const exts = isWindows
    ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, name + ext.toLowerCase())).isFile()) return true;
        if (ext && fs.statSync(path.join(dir, name + ext.toUpperCase())).isFile()) return true;
      } catch { /* 次の候補へ */ }
    }
  }
  return false;
}

function shellDef(kind, command) {
  switch (kind) {
    case 'powershell':
    case 'pwsh':
      return { kind, command, args: ['-NoProfile', '-NonInteractive', '-Command'] };
    case 'cmd':
      return { kind, command, args: ['/d', '/s', '/c'] };
    case 'bash':
    case 'zsh':
      return { kind, command, args: ['-lc'] };
    case 'sh':
      return { kind, command, args: ['-c'] };
    default:
      return { kind: 'other', command, args: ['-c'] };
  }
}

function detectShell(osName, env, exists) {
  if (osName === 'windows') {
    // PowerShell優先。pwsh（PowerShell 7+）があればそちら、無ければWindows PowerShell、
    // どちらも無ければCOMSPEC（通常cmd.exe）へ落とす。
    if (exists('pwsh')) return shellDef('pwsh', 'pwsh');
    if (exists('powershell')) return shellDef('powershell', 'powershell');
    if (exists('powershell.exe')) return shellDef('powershell', 'powershell.exe');
    const comspec = env.COMSPEC || env.ComSpec || '';
    if (comspec) return shellDef(baseName(comspec) === 'cmd' ? 'cmd' : 'other', comspec);
    return shellDef('cmd', 'cmd.exe');
  }

  // Unix系はログインシェル（$SHELL）を尊重する。fish等はotherとして -c で呼ぶ。
  const envShell = String(env.SHELL || '').trim();
  if (envShell) {
    const kind = baseName(envShell);
    if (['bash', 'zsh', 'sh'].includes(kind)) return shellDef(kind, envShell);
    if (kind) return shellDef('other', envShell);
  }
  if (osName === 'macos') {
    // macOSの既定はzsh。無ければbash、最後にsh。
    if (exists('zsh')) return shellDef('zsh', 'zsh');
    if (exists('/bin/zsh')) return shellDef('zsh', '/bin/zsh');
    if (exists('bash')) return shellDef('bash', 'bash');
    return shellDef('sh', '/bin/sh');
  }
  if (osName === 'linux') {
    if (exists('bash')) return shellDef('bash', 'bash');
    if (exists('/bin/bash')) return shellDef('bash', '/bin/bash');
    if (exists('zsh')) return shellDef('zsh', 'zsh');
    return shellDef('sh', '/bin/sh');
  }
  if (exists('bash')) return shellDef('bash', 'bash');
  return shellDef('sh', 'sh');
}

export function detectPlatform({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  shellExists,
} = {}) {
  const osName = osKind(platform);
  const isWindows = osName === 'windows';
  const exists = typeof shellExists === 'function'
    ? (name) => Boolean(shellExists(name))
    : (name) => defaultShellExists(name, env || {}, isWindows);
  const shell = detectShell(osName, env || {}, exists);
  const homeDir = isWindows
    ? (env.USERPROFILE || env.HOME || (platform === process.platform ? os.homedir() : ''))
    : (env.HOME || (platform === process.platform ? os.homedir() : ''));

  return {
    os: osName,
    platform,
    arch,
    shell,
    pathSep: isWindows ? '\\' : '/',
    homeDir,
    capabilities: {
      // GUI代理操作は現状Win32ヘルパーのみ。Mac/Linuxは未対応と明示する。
      gui: isWindows,
      guiNote: isWindows
        ? 'GUI代理操作: 対応（Win32ヘルパーのビルドが必要）'
        : `GUI代理操作: ${OS_LABELS[osName]}では未対応（現状Windows専用）`,
      // アラームはWindows/macOS/Linuxに実装あり（alarm.js）。その他はベル試行のみ。
      alarm: ['windows', 'macos', 'linux'].includes(osName),
      // スリープ回避はWindows/macOS/Linuxに実装あり（keepawake.js / Electron）。
      keepAwake: ['windows', 'macos', 'linux'].includes(osName),
    },
  };
}

let cached = null;
// 起動時に一度だけ判定して使い回す（PATH探索を繰り返さない）。
export function currentPlatform() {
  cached ??= detectPlatform();
  return cached;
}

export function formatPlatform(info = currentPlatform()) {
  const shellLabel = SHELL_LABELS[info.shell.kind] || info.shell.kind;
  const gui = info.capabilities.gui ? 'GUI対応' : 'GUI未対応';
  return `${OS_LABELS[info.os] || info.os} (${info.platform}/${info.arch}) / シェル: ${shellLabel}`
    + ` [${info.shell.command} ${info.shell.args.join(' ')}] / ${gui}`;
}

// run_command用: 判定したシェルでコマンド文字列を実行する形に変換する。
export function buildShellInvocation(shell, command) {
  const def = shell && shell.kind ? shell : shellDef('sh', 'sh');
  return { command: def.command, args: [...(def.args || []), String(command)] };
}

// LLMへ伝える実行環境の説明。そのシェルの構文でコマンドを書かせる。
export function platformInstruction(info = currentPlatform()) {
  const lines = [
    `実行環境: ${formatPlatform(info)}`,
    `- run_command は ${SHELL_LABELS[info.shell.kind] || info.shell.kind} で実行される。そのシェルの構文でコマンドを書くこと`,
  ];
  if (info.shell.kind === 'powershell' || info.shell.kind === 'pwsh') {
    lines.push('- PowerShell構文: 連結は ; を使う（Windows PowerShell 5.1では && が使えない）。環境変数は $env:NAME、パス区切りは \\ でも / でも可。ls/cat等のエイリアスはあるが、Get-ChildItem/Get-Content等の正式名の方が確実');
    lines.push('- bash構文（export、$VAR、2>/dev/null、chmod等）は使わない');
  } else if (info.shell.kind === 'cmd') {
    lines.push('- cmd構文: 連結は && / &、環境変数は %NAME%、パス区切りは \\。PowerShell/bash構文は使わない');
  } else if (['bash', 'zsh', 'sh'].includes(info.shell.kind)) {
    lines.push(`- ${info.shell.kind}構文: 連結は && / ;、環境変数は $NAME、パス区切りは /。PowerShell構文（$env:、Get-ChildItem等）は使わない`);
    if (info.os === 'macos') {
      lines.push('- macOSのため、GNU系オプションが無いコマンドがある（sed -i は引数形式が違う等）。BSD系の作法に注意する');
    }
  } else {
    lines.push('- 標準的でないシェルのため、単純なコマンドを1つずつ実行し、複雑な構文は避ける');
  }
  lines.push(info.capabilities.gui
    ? '- GUI代理操作ツール（gui_*）が使える。操作前にgui_foregroundで前面ウィンドウを確認すること'
    : `- ${info.capabilities.guiNote}。gui_*ツールは使えないので呼ばないこと。GUI確認が必要な場合はunverifiedに書く`);
  return lines.join('\n');
}
