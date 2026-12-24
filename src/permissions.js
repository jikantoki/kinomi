// コマンド権限判定: 項目ごとの許可/拒否/確認 + コマンドごとのホワイト/ブラックリスト
// 優先順位: ブラックリスト > 項目の拒否 > 危険フラグ確認 > 確認プロンプト > ホワイトリスト > 項目の許可

export const CATEGORIES = {
  read: '読み取り',
  write: '作成・変更',
  delete: '削除',
  network: 'ネットワーク',
  package: 'パッケージ導入',
  process: 'プロセス終了',
  system: 'システム設定',
  script: '任意スクリプト実行',
  'git-read': 'git 読み取り',
  'git-write': 'git 変更（add/commit等）',
  'git-push': 'git push',
  unknown: '未分類',
};

export const DEFAULT_PERMISSION_SETTINGS = {
  categories: {
    read: 'allow',
    write: 'allow',
    delete: 'prompt',
    network: 'prompt',
    package: 'prompt',
    process: 'prompt',
    system: 'deny',
    script: 'prompt',
    'git-read': 'allow',
    'git-write': 'prompt',
    'git-push': 'prompt',
    unknown: 'prompt',
  },
  whitelist: [],
  blacklist: [],
};

const READ_CMDS = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'find', 'pwd', 'echo', 'whoami', 'which', 'where', 'wc', 'stat', 'file', 'tree', 'Get-ChildItem', 'Get-Content', 'Select-String']);
const WRITE_CMDS = new Set(['mkdir', 'cp', 'copy', 'mv', 'move', 'touch', 'New-Item', 'Copy-Item', 'Move-Item', 'Set-Content', 'Add-Content']);
const DELETE_CMDS = new Set(['rm', 'del', 'rmdir', 'rd', 'unlink', 'Remove-Item']);
const NETWORK_CMDS = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'ping', 'ftp', 'telnet', 'Invoke-WebRequest', 'Invoke-RestMethod']);
const PROCESS_CMDS = new Set(['kill', 'pkill', 'killall', 'taskkill', 'Stop-Process']);
const SYSTEM_CMDS = new Set(['sudo', 'reg', 'regedit', 'sc', 'netsh', 'shutdown', 'reboot', 'systemctl', 'service', 'chmod', 'chown', 'format', 'dd', 'mkfs', 'diskpart']);
const SCRIPT_CMDS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd', 'deno', 'bun', 'ruby', 'perl']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'pip', 'pip3', 'apt', 'apt-get', 'brew', 'winget', 'choco', 'scoop', 'cargo', 'gem', 'composer']);
const PACKAGE_INSTALL_SUB = new Set(['install', 'add', 'i', 'update', 'upgrade', 'remove', 'uninstall']);

function baseName(token) {
  return token.replace(/^["']|["']$/g, '').split(/[\\/]/).pop().replace(/\.(exe|bat|cmd|ps1)$/i, '');
}

// コマンド文字列を連結記号で分割し、各要素の先頭コマンドを取り出す
export function splitSegments(command) {
  const parts = [];
  let cur = '';
  let quote = null;
  let pipeToNext = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      parts.push({ text: cur.trim(), pipedFromPrev: pipeToNext });
      cur = ''; pipeToNext = false; i++; continue;
    }
    if (c === ';' || c === '\n') {
      parts.push({ text: cur.trim(), pipedFromPrev: pipeToNext });
      cur = ''; pipeToNext = false; continue;
    }
    if (c === '|' && command[i + 1] !== '|') {
      parts.push({ text: cur.trim(), pipedFromPrev: pipeToNext });
      cur = ''; pipeToNext = true; continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push({ text: cur.trim(), pipedFromPrev: pipeToNext });
  return parts.filter((p) => p.text.length > 0);
}

export function classifySegment(text) {
  const tokens = text.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  if (tokens.length === 0) return { command: '', category: 'unknown', danger: null };
  const cmd = baseName(tokens[0]);
  const args = tokens.slice(1).map((t) => t.replace(/^["']|["']$/g, ''));
  const joined = args.join(' ');

  let danger = null;
  if (DELETE_CMDS.has(cmd) && /(^|\s)(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--force|--recursive|-Recurse|-Force)(\s|$)/i.test(joined)) {
    danger = '再帰・強制削除';
  }
  if (cmd === 'git' && args[0] === 'push' && /--force|-f(\s|$)|--force-with-lease/.test(joined)) {
    danger = 'force push';
  }
  if (cmd === 'git' && (args[0] === 'reset' && args.includes('--hard'))) danger = 'git reset --hard';
  if (cmd === 'git' && args[0] === 'clean' && /-[a-z]*f/.test(joined)) danger = 'git clean -f';
  if (['format', 'dd', 'mkfs', 'diskpart'].includes(cmd)) danger = 'ディスク操作';

  let category = 'unknown';
  if (cmd === 'git') {
    const sub = args[0] || '';
    if (['status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'ls-files', 'describe'].includes(sub)) category = 'git-read';
    else if (['fetch', 'pull', 'clone'].includes(sub)) category = 'network';
    else if (sub === 'push') category = 'git-push';
    else category = 'git-write';
  } else if (PACKAGE_MANAGERS.has(cmd)) {
    category = PACKAGE_INSTALL_SUB.has(args[0]) ? 'package' : 'script';
    if (cmd === 'npm' && ['test', 'run', 'exec'].includes(args[0])) category = 'script';
    if (['list', 'ls', 'view', 'outdated', '--version', '-v'].includes(args[0])) category = 'read';
  } else if (READ_CMDS.has(cmd)) category = 'read';
  else if (WRITE_CMDS.has(cmd)) category = 'write';
  else if (DELETE_CMDS.has(cmd)) category = 'delete';
  else if (NETWORK_CMDS.has(cmd)) category = 'network';
  else if (PROCESS_CMDS.has(cmd)) category = 'process';
  else if (SYSTEM_CMDS.has(cmd)) category = 'system';
  else if (SCRIPT_CMDS.has(cmd)) category = 'script';
  else if (/\.(sh|ps1|bat|cmd)$/i.test(tokens[0])) category = 'script';

  return { command: cmd, args, category, danger };
}

// 判定結果: { decision: 'allow'|'deny'|'prompt', reasons: [...], segments: [...] }
export function decideCommand(command, settings = DEFAULT_PERMISSION_SETTINGS) {
  const merged = {
    categories: { ...DEFAULT_PERMISSION_SETTINGS.categories, ...(settings.categories || {}) },
    whitelist: settings.whitelist || [],
    blacklist: settings.blacklist || [],
  };
  const segments = splitSegments(command).map((s) => ({ ...s, ...classifySegment(s.text) }));
  const reasons = [];
  let decision = 'allow';

  const rank = { allow: 0, prompt: 1, deny: 2 };
  const raise = (d, reason) => {
    reasons.push(reason);
    if (rank[d] > rank[decision]) decision = d;
  };

  for (const seg of segments) {
    // パイプ先がシェル = ダウンロードして実行の典型形
    if (seg.pipedFromPrev && SCRIPT_CMDS.has(seg.command)) {
      raise('prompt', `パイプ先で ${seg.command} を実行（ダウンロード実行の可能性）`);
    }
    if (merged.blacklist.includes(seg.command)) {
      raise('deny', `${seg.command} はブラックリスト`);
      continue;
    }
    const catDecision = merged.categories[seg.category] || 'prompt';
    if (catDecision === 'deny') {
      raise('deny', `項目「${CATEGORIES[seg.category]}」は拒否設定`);
      continue;
    }
    if (seg.danger) {
      raise('prompt', `危険操作: ${seg.danger}`);
      continue;
    }
    if (catDecision === 'prompt' && !merged.whitelist.includes(seg.command)) {
      raise('prompt', `項目「${CATEGORIES[seg.category]}」は確認設定`);
    }
  }
  if (segments.length === 0) return { decision: 'deny', reasons: ['空のコマンド'], segments };
  return { decision, reasons, segments };
}
