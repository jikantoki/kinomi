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

// コマンド名は小文字化して照合する（PowerShellのCmdletは大小文字を区別しない）。
const READ_CMDS = new Set([
  // Unix / 共通
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'pwd', 'echo', 'printf',
  'whoami', 'which', 'where', 'wc', 'stat', 'file', 'tree', 'ps', 'df', 'du', 'env',
  'printenv', 'basename', 'dirname', 'realpath', 'readlink', 'diff', 'cmp', 'md5sum',
  'sha1sum', 'sha256sum', 'shasum', 'uname', 'hostname', 'id', 'groups', 'date', 'cal',
  'less', 'more', 'sort', 'uniq', 'cut', 'tr', 'awk', 'jq', 'yq', 'history', 'alias',
  'command', 'test', '[', 'true', 'false', 'sleep', 'seq', 'yes', 'xargs',
  // PowerShell
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'get-location', 'gl',
  'test-path', 'get-process', 'gps', 'get-service', 'gsv', 'get-command', 'gcm',
  'get-help', 'resolve-path', 'get-item', 'gi', 'get-date', 'measure-object',
  'format-table', 'format-list', 'out-string', 'write-host', 'write-output',
]);
const WRITE_CMDS = new Set([
  'mkdir', 'cp', 'copy', 'mv', 'move', 'touch', 'ln', 'tee', 'install', 'rsync',
  'tar', 'zip', 'unzip', 'gzip', 'gunzip',
  'new-item', 'ni', 'copy-item', 'move-item', 'rename-item', 'set-content',
  'add-content', 'out-file', 'expand-archive', 'compress-archive', 'set-location', 'cd', 'pushd', 'popd',
]);
const DELETE_CMDS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'unlink', 'shred', 'remove-item', 'ri', 'clear-content', 'clear-item']);
const NETWORK_CMDS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'ping', 'ftp', 'telnet', 'nc', 'netcat', 'ncat',
  'dig', 'nslookup', 'host', 'traceroute', 'tracert', 'aria2c',
  'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'test-netconnection',
]);
const PROCESS_CMDS = new Set(['kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps', 'start-process', 'saps']);
const SYSTEM_CMDS = new Set([
  // Unix / macOS
  'sudo', 'doas', 'su', 'mount', 'umount', 'fdisk', 'parted', 'sfdisk', 'mkfs',
  'iptables', 'ip6tables', 'nft', 'ufw', 'firewall-cmd', 'launchctl', 'diskutil',
  'csrutil', 'spctl', 'pmset', 'nvram', 'systemsetup', 'softwareupdate',
  'systemctl', 'service', 'initctl', 'sysctl', 'modprobe', 'insmod', 'rmmod',
  'useradd', 'userdel', 'usermod', 'groupadd', 'passwd', 'visudo', 'crontab',
  'chmod', 'chown', 'chgrp', 'setfacl', 'chattr', 'shutdown', 'reboot', 'poweroff',
  'halt', 'format', 'dd', 'diskpart',
  // Windows / PowerShell
  'reg', 'regedit', 'sc', 'netsh', 'bcdedit', 'sfc', 'dism', 'chkdsk',
  'format-volume', 'clear-disk', 'initialize-disk', 'new-partition', 'remove-partition',
  'set-executionpolicy', 'new-service', 'start-service', 'stop-service', 'restart-service',
  'restart-computer', 'stop-computer', 'set-itemproperty', 'new-itemproperty',
  'enable-windowsoptionalfeature', 'disable-windowsoptionalfeature',
]);
const SCRIPT_CMDS = new Set([
  'node', 'python', 'python3', 'bash', 'sh', 'zsh', 'fish', 'powershell', 'pwsh', 'cmd',
  'deno', 'bun', 'ruby', 'perl', 'php', 'wsl', 'cscript', 'wscript', 'mshta',
  'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-job',
]);
const PACKAGE_MANAGERS = new Set([
  'npm', 'pnpm', 'yarn', 'pip', 'pip3', 'pipx', 'uv', 'apt', 'apt-get', 'dpkg', 'brew',
  'port', 'winget', 'choco', 'scoop', 'cargo', 'gem', 'composer', 'dnf', 'yum', 'pacman',
  'apk', 'snap', 'flatpak', 'conda', 'mamba', 'nuget', 'dotnet',
]);
const PACKAGE_INSTALL_SUB = new Set(['install', 'add', 'i', 'update', 'upgrade', 'remove', 'uninstall', 'sync', '-s', '-r', '-u']);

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
  const lower = cmd.toLowerCase();
  const args = tokens.slice(1).map((t) => t.replace(/^["']|["']$/g, ''));
  const joined = args.join(' ');
  const joinedLower = joined.toLowerCase();

  // --- 危険判定（Unix / PowerShell 両対応） ---
  let danger = null;
  const unixRecursive = /(^|\s)(-[a-z]*r[a-z]*|--recursive)(\s|$)/i.test(joined)
    || /(^|\s)\/s(\s|$)/i.test(joined); // del /s, rmdir /s
  const unixForce = /(^|\s)(-[a-z]*f[a-z]*|--force)(\s|$)/i.test(joined)
    || /(^|\s)\/q(\s|$)/i.test(joined); // del /q
  const psRecursive = /-recurse\b/i.test(joined);
  const psForce = /-force\b/i.test(joined);
  if (DELETE_CMDS.has(lower) && ((unixRecursive && unixForce) || (psRecursive && psForce))) {
    danger = '再帰・強制削除';
  } else if (DELETE_CMDS.has(lower) && (psRecursive || unixRecursive)) {
    danger = '再帰削除';
  }
  if (lower === 'find' && /(^|\s)-delete(\s|$)/.test(joined)) danger = 'find -delete（一括削除）';
  if (lower === 'find' && /-exec\s+(rm|shred)\b/.test(joinedLower)) danger = 'find -exec 削除';
  if (lower === 'xargs' && /(^|\s)(rm|shred)(\s|$)/.test(joinedLower)) danger = 'xargs 経由の削除';
  if (lower === 'git' && args[0] === 'push' && /--force|-f(\s|$)|--force-with-lease/.test(joined)) {
    danger = 'force push';
  }
  if (lower === 'git' && (args[0] === 'reset' && args.includes('--hard'))) danger = 'git reset --hard';
  if (lower === 'git' && args[0] === 'clean' && /-[a-z]*f/.test(joined)) danger = 'git clean -f';
  if (['format', 'dd', 'diskpart', 'format-volume', 'clear-disk', 'initialize-disk',
    'remove-partition', 'fdisk', 'parted', 'sfdisk'].includes(lower)
    || lower.startsWith('mkfs')) {
    danger = 'ディスク操作';
  }
  if (lower === 'dd' && /\bof=\/dev\//.test(joinedLower)) danger = 'dd でデバイスへ直接書き込み';
  if (/>\s*\/dev\/(sd[a-z]|nvme\d|disk\d|hd[a-z])/.test(text)) danger = 'デバイスファイルへのリダイレクト';
  if ((lower === 'chmod' || lower === 'chown' || lower === 'chgrp')
    && (/(^|\s)-[a-z]*r/i.test(joined) || /\b777\b/.test(joined))) {
    danger = '再帰的な権限変更 / 777';
  }
  if (['sudo', 'doas'].includes(lower)
    && /(^|\s)(rm|dd|mkfs|shutdown|reboot|poweroff|chmod|chown|mount|umount)\b/.test(joinedLower)) {
    danger = '管理者権限での危険操作';
  }
  if (['shutdown', 'reboot', 'poweroff', 'halt', 'restart-computer', 'stop-computer'].includes(lower)) {
    danger = 'シャットダウン/再起動';
  }
  if (['powershell', 'pwsh'].includes(lower) && /-encodedcommand|-enc\b/i.test(joinedLower)) {
    danger = 'エンコード済みPowerShell実行';
  }
  if (/:\s*\(\s*\)\s*\{/.test(text)) danger = 'fork爆弾の疑い';

  // --- カテゴリ判定 ---
  let category = 'unknown';
  if (lower === 'git') {
    const sub = args[0] || '';
    if (['status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'ls-files', 'describe'].includes(sub)) category = 'git-read';
    else if (['fetch', 'pull', 'clone'].includes(sub)) category = 'network';
    else if (sub === 'push') category = 'git-push';
    else category = 'git-write';
  } else if (PACKAGE_MANAGERS.has(lower)) {
    category = PACKAGE_INSTALL_SUB.has((args[0] || '').toLowerCase()) ? 'package' : 'script';
    if (lower === 'npm' && ['test', 'run', 'exec'].includes(args[0])) category = 'script';
    if (['list', 'ls', 'view', 'outdated', '--version', '-v'].includes(args[0])) category = 'read';
  } else if (lower === 'find') {
    // find は読み取りが基本。-delete/-exec 付きは削除/スクリプト扱い。
    if (/(^|\s)-delete(\s|$)/.test(joined)) category = 'delete';
    else if (/(^|\s)-exec(dir)?(\s|$)/.test(joined)) category = 'script';
    else category = 'read';
  } else if (lower === 'sed') {
    category = /(^|\s)-[a-z]*i/i.test(joined) ? 'write' : 'read';
  } else if (READ_CMDS.has(lower)) category = 'read';
  else if (WRITE_CMDS.has(lower)) category = 'write';
  else if (DELETE_CMDS.has(lower)) category = 'delete';
  else if (NETWORK_CMDS.has(lower)) category = 'network';
  else if (PROCESS_CMDS.has(lower)) category = 'process';
  else if (SYSTEM_CMDS.has(lower) || lower.startsWith('mkfs')) category = 'system';
  else if (SCRIPT_CMDS.has(lower)) category = 'script';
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
    if (seg.pipedFromPrev && SCRIPT_CMDS.has(seg.command.toLowerCase())) {
      raise('prompt', `パイプ先で ${seg.command} を実行（ダウンロード実行の可能性）`);
    }
    if (merged.blacklist.some((b) => String(b).toLowerCase() === seg.command.toLowerCase())) {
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
    if (catDecision === 'prompt' && !merged.whitelist.some((w) => String(w).toLowerCase() === seg.command.toLowerCase())) {
      raise('prompt', `項目「${CATEGORIES[seg.category]}」は確認設定`);
    }
  }
  if (segments.length === 0) return { decision: 'deny', reasons: ['空のコマンド'], segments };
  return { decision, reasons, segments };
}
