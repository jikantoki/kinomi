// git操作ユーティリティ。execFileで引数を分けて実行し、シェル経由の事故を避ける。
// チェックポイントは作業ツリー・インデックス・HEADを一切変更しない記録方式。
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';

const MAX_BUFFER = 20 * 1024 * 1024;

function cwdOf(workspace) {
  if (typeof workspace === 'string') return workspace;
  return workspace?.workspace || workspace?.cwd || process.cwd();
}

export function runGit(workspace, args, { timeoutMs = 60_000, env } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: cwdOf(workspace),
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(env || {}) },
    }, (err, stdout, stderr) => {
      const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({
        ok: exitCode === 0,
        exitCode,
        stdout: stdout || '',
        stderr: stderr || '',
        output: [stdout, stderr].filter(Boolean).join('\n').trim(),
      });
    });
  });
}

export async function isGitRepo(workspace) {
  const r = await runGit(workspace, ['rev-parse', '--is-inside-work-tree']);
  return r.ok && r.stdout.trim() === 'true';
}

export async function getHead(workspace) {
  const r = await runGit(workspace, ['rev-parse', 'HEAD']);
  return r.ok ? r.stdout.trim() : null;
}

export async function getBranch(workspace) {
  const r = await runGit(workspace, ['branch', '--show-current']);
  if (r.ok && r.stdout.trim()) return r.stdout.trim();
  const head = await getHead(workspace);
  return head ? `detached@${head.slice(0, 8)}` : null;
}

function parsePorcelainZ(text) {
  const entries = [];
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.length < 3) continue;
    const status = part.slice(0, 2);
    const filePath = part.slice(3);
    const entry = {
      status,
      index: status[0],
      worktree: status[1],
      path: filePath,
      untracked: status === '??',
      staged: status[0] !== ' ' && status[0] !== '?',
      unstaged: status[1] !== ' ' && status[1] !== '?',
    };
    // rename/copy は次のNUL区切り要素が元のパス
    if ((status[0] === 'R' || status[0] === 'C') && parts[i + 1]) {
      entry.origPath = parts[++i];
    }
    entries.push(entry);
  }
  return entries;
}

export async function getStatus(workspace) {
  if (!(await isGitRepo(workspace))) {
    return { isRepo: false, branch: null, head: null, clean: false, entries: [], staged: 0, unstaged: 0, untracked: 0 };
  }
  const [branch, head, statusResult] = await Promise.all([
    getBranch(workspace),
    getHead(workspace),
    runGit(workspace, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ]);
  const entries = parsePorcelainZ(statusResult.stdout);
  return {
    isRepo: true,
    branch,
    head,
    clean: entries.length === 0,
    entries,
    staged: entries.filter((e) => e.staged).length,
    unstaged: entries.filter((e) => e.unstaged).length,
    untracked: entries.filter((e) => e.untracked).length,
  };
}

function truncate(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n... [${text.length - maxChars}文字省略]`, truncated: true };
}

export async function getDiff(workspace, { staged = false, maxChars = 60_000, paths = [] } = {}) {
  const args = ['diff', '--no-color'];
  if (staged) args.push('--cached');
  if (paths.length) args.push('--', ...paths);
  const r = await runGit(workspace, args);
  const { text, truncated } = truncate(r.stdout, maxChars);
  return { ok: r.ok, exitCode: r.exitCode, diff: text, truncated, stderr: r.stderr };
}

function parseNumstat(text) {
  const files = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const [add, del, ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    const binary = add === '-' || del === '-';
    files.push({
      path: filePath,
      insertions: binary ? 0 : Number(add) || 0,
      deletions: binary ? 0 : Number(del) || 0,
      binary,
    });
  }
  return files;
}

export async function getDiffSummary(workspace) {
  const status = await getStatus(workspace);
  if (!status.isRepo) {
    return { isRepo: false, files: [], untracked: [], totalInsertions: 0, totalDeletions: 0, text: 'gitリポジトリではありません' };
  }
  const [unstaged, staged, stat] = await Promise.all([
    runGit(workspace, ['diff', '--numstat']),
    runGit(workspace, ['diff', '--cached', '--numstat']),
    runGit(workspace, ['diff', 'HEAD', '--stat']),
  ]);
  const byPath = new Map();
  for (const f of [...parseNumstat(unstaged.stdout), ...parseNumstat(staged.stdout)]) {
    const cur = byPath.get(f.path) || { path: f.path, insertions: 0, deletions: 0, binary: false };
    cur.insertions += f.insertions;
    cur.deletions += f.deletions;
    cur.binary = cur.binary || f.binary;
    byPath.set(f.path, cur);
  }
  const files = [...byPath.values()];
  const untracked = status.entries.filter((e) => e.untracked).map((e) => e.path);
  const totalInsertions = files.reduce((s, f) => s + f.insertions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  const lines = [
    `${files.length}ファイル変更 (+${totalInsertions}/-${totalDeletions})` +
      (untracked.length ? `、未追跡${untracked.length}件` : ''),
    ...files.map((f) => `  ${f.path} (+${f.insertions}/-${f.deletions}${f.binary ? ', binary' : ''})`),
    ...untracked.map((p) => `  ? ${p}`),
  ];
  return {
    isRepo: true,
    branch: status.branch,
    head: status.head,
    clean: status.clean,
    files,
    untracked,
    totalInsertions,
    totalDeletions,
    stat: stat.stdout.trim(),
    text: lines.join('\n'),
  };
}

// 作業ツリーを壊さないチェックポイント。
// - HEAD / ブランチ / status / diff（staged・unstaged）を記録する
// - 追跡ファイルの変更があれば `git stash create` でコミットオブジェクトだけ作る
//   （stash一覧にも作業ツリーにも触れない。後から `git stash apply <sha>` で戻せる）
// - 未追跡ファイルはパスだけ記録する（中身の退避は呼び出し側の責務）
export async function createCheckpoint(workspace, { label = '', maxDiffChars = 200_000 } = {}) {
  const status = await getStatus(workspace);
  if (!status.isRepo) throw new Error('gitリポジトリではないためチェックポイントを作れません');
  const [unstagedDiff, stagedDiff] = await Promise.all([
    getDiff(workspace, { maxChars: maxDiffChars }),
    getDiff(workspace, { staged: true, maxChars: maxDiffChars }),
  ]);

  let stashCommit = null;
  const hasTrackedChanges = status.entries.some((e) => !e.untracked);
  if (hasTrackedChanges && status.head) {
    const r = await runGit(workspace, [
      '-c', 'user.name=Kinomi',
      '-c', 'user.email=kinomi@localhost',
      'stash', 'create', label || 'kinomi checkpoint',
    ]);
    if (r.ok && r.stdout.trim()) stashCommit = r.stdout.trim();
  }

  return {
    id: crypto.randomUUID(),
    label,
    createdAt: new Date().toISOString(),
    workspace: cwdOf(workspace),
    branch: status.branch,
    head: status.head,
    clean: status.clean,
    entries: status.entries,
    untracked: status.entries.filter((e) => e.untracked).map((e) => e.path),
    diff: unstagedDiff.diff,
    stagedDiff: stagedDiff.diff,
    diffTruncated: unstagedDiff.truncated || stagedDiff.truncated,
    stashCommit,
    restoreHint: stashCommit
      ? `git stash apply ${stashCommit}`
      : (status.head ? `git reset --hard ${status.head}（未追跡ファイルは別途退避が必要）` : null),
  };
}

export function describeCheckpoint(checkpoint) {
  if (!checkpoint) return '';
  const parts = [
    `チェックポイント ${checkpoint.createdAt}`,
    `ブランチ: ${checkpoint.branch || '-'} / HEAD: ${checkpoint.head?.slice(0, 8) || '-'}`,
    checkpoint.clean ? '作業ツリーはクリーン' : `変更 ${checkpoint.entries.length}件（未追跡 ${checkpoint.untracked.length}件）`,
  ];
  if (checkpoint.stashCommit) parts.push(`退避コミット: ${checkpoint.stashCommit.slice(0, 8)}`);
  if (checkpoint.label) parts.push(`ラベル: ${checkpoint.label}`);
  return parts.join('\n');
}
