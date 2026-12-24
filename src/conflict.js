// マージ競合の解決支援。競合一覧・構造化読み取り・解決済みマーク・ours/theirs採用。
// 自動で内容を決めるのは明示されたstrategyの時だけ。それ以外は材料を構造化して渡す。
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './git.js';

function cwdOf(workspace) {
  if (typeof workspace === 'string') return workspace;
  return workspace?.workspace || workspace?.cwd || process.cwd();
}

function resolveInWorkspace(workspace, file) {
  const root = path.resolve(cwdOf(workspace));
  const abs = path.resolve(root, file);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`ワークスペース外のパスは操作できません: ${file}`);
  }
  return abs;
}

const MARKER_RE = /^(<{7}|\|{7}|={7}|>{7})(?:\s(.*))?$/;

export function hasConflictMarkers(content) {
  return String(content || '').split('\n').some((line) => MARKER_RE.test(line.replace(/\r$/, '')));
}

// 競合マーカー区間を構造化する。diff3形式（||||||| base）にも対応。
export function parseConflictSections(content) {
  const lines = String(content || '').split('\n');
  const sections = [];
  let current = null;
  let part = null;
  lines.forEach((rawLine, idx) => {
    const line = rawLine.replace(/\r$/, '');
    const m = line.match(MARKER_RE);
    if (m && m[1].startsWith('<')) {
      current = {
        startLine: idx + 1,
        endLine: null,
        oursLabel: m[2] || '',
        theirsLabel: '',
        ours: [],
        base: null,
        theirs: [],
      };
      part = 'ours';
      return;
    }
    if (!current) return;
    if (m && m[1].startsWith('|')) {
      current.base = [];
      part = 'base';
      return;
    }
    if (m && m[1].startsWith('=')) {
      part = 'theirs';
      return;
    }
    if (m && m[1].startsWith('>')) {
      current.theirsLabel = m[2] || '';
      current.endLine = idx + 1;
      sections.push({
        startLine: current.startLine,
        endLine: current.endLine,
        oursLabel: current.oursLabel,
        theirsLabel: current.theirsLabel,
        ours: current.ours.join('\n'),
        base: current.base === null ? null : current.base.join('\n'),
        theirs: current.theirs.join('\n'),
      });
      current = null;
      part = null;
      return;
    }
    if (part) current[part].push(rawLine);
  });
  return sections;
}

// 競合中ファイルの一覧（リポジトリ相対パス）
export async function listConflicts(workspace) {
  const r = await runGit(workspace, ['diff', '--name-only', '-z', '--diff-filter=U']);
  if (!r.ok) throw new Error(`競合一覧の取得に失敗: ${r.output}`);
  return r.stdout.split('\0').map((s) => s.trim()).filter(Boolean);
}

async function showStage(workspace, stage, file) {
  const r = await runGit(workspace, ['show', `:${stage}:${file}`]);
  return r.ok ? r.stdout : null;
}

// 競合ファイルを読む。作業ツリー内容＋マーカー区間＋index上の base/ours/theirs 全文。
export async function readConflict(workspace, file) {
  const abs = resolveInWorkspace(workspace, file);
  const content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  const [base, ours, theirs] = await Promise.all([
    showStage(workspace, 1, file),
    showStage(workspace, 2, file),
    showStage(workspace, 3, file),
  ]);
  return {
    file,
    content,
    hasMarkers: content !== null && hasConflictMarkers(content),
    sections: content === null ? [] : parseConflictSections(content),
    base,
    ours,
    theirs,
  };
}

// 解決済み内容を書き込んで git add する。競合マーカーが残っていたら拒否する。
export async function resolveConflict(workspace, file, content) {
  if (typeof content !== 'string') throw new Error('解決済み内容（文字列）が必要です');
  if (hasConflictMarkers(content)) {
    throw new Error(`競合マーカーが残っているため解決済みにできません: ${file}`);
  }
  const abs = resolveInWorkspace(workspace, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const r = await runGit(workspace, ['add', '--', file]);
  if (!r.ok) throw new Error(`git add に失敗: ${r.output}`);
  const remaining = await listConflicts(workspace);
  return { ok: !remaining.includes(file), file, remainingConflicts: remaining };
}

// ours / theirs をそのまま採用して解決済みにする
export async function autoResolve(workspace, file, strategy) {
  if (!['ours', 'theirs'].includes(strategy)) {
    throw new Error(`strategy は ours か theirs です: ${strategy}`);
  }
  resolveInWorkspace(workspace, file);
  const checkout = await runGit(workspace, ['checkout', `--${strategy}`, '--', file]);
  if (!checkout.ok) throw new Error(`git checkout --${strategy} に失敗: ${checkout.output}`);
  const add = await runGit(workspace, ['add', '--', file]);
  if (!add.ok) throw new Error(`git add に失敗: ${add.output}`);
  const remaining = await listConflicts(workspace);
  return { ok: !remaining.includes(file), file, strategy, remainingConflicts: remaining };
}
