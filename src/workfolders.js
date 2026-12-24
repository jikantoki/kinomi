// ワークフォルダ（最近使った／お気に入り）の永続化とフォルダ状態取得。
// 保存先は config.json の隣の workfolders.json を想定（呼び出し側がパスを渡す）。
// git判定は注入可能にして、テストや git が無い環境でも扱えるようにする。
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_RECENT_FOLDERS = 10;
export const MAX_FAVORITE_FOLDERS = 50;

// パス表記の揺れを吸収する。Windows では大文字小文字とスラッシュ向きを同一視する。
export function normalizeFolderPath(input, platform = process.platform) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (platform === 'win32') {
    // path.win32 で解決し、末尾の区切り（ルート以外）を落とす。
    let resolved = path.win32.resolve(raw.replace(/\//g, '\\'));
    if (resolved.length > 3) resolved = resolved.replace(/\\+$/, '');
    return resolved;
  }
  let resolved = path.resolve(raw);
  if (resolved.length > 1) resolved = resolved.replace(/\/+$/, '');
  return resolved;
}

export function folderKey(input, platform = process.platform) {
  const normalized = normalizeFolderPath(input, platform);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function defaultExists(folder) {
  try {
    const stat = fs.statSync(folder);
    return { exists: true, isDirectory: stat.isDirectory() };
  } catch {
    return { exists: false, isDirectory: false };
  }
}

function runGit(folder, args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: folder,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: stdout || '',
        stderr: stderr || '',
      });
    });
  });
}

// `git status --porcelain=v1 -z` の件数を数える（rename/copy は次要素が旧パス）。
export function countPorcelainEntries(text) {
  const parts = String(text || '').split('\0');
  let total = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.length < 3) continue;
    const status = part.slice(0, 2);
    total += 1;
    if (status === '??') untracked += 1;
    else {
      if (status[0] !== ' ') staged += 1;
      if (status[1] !== ' ') unstaged += 1;
    }
    if ((status[0] === 'R' || status[0] === 'C') && parts[i + 1]) i += 1;
  }
  return { total, staged, unstaged, untracked };
}

// 既定の git 判定。git 自体が無い（ENOENT）場合と、リポジトリでない場合を区別する。
export async function defaultGitInfo(folder) {
  const inside = await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code === 'ENOENT') {
    return { gitAvailable: false, isGitRepo: false, branch: null, dirtyCount: null };
  }
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { gitAvailable: true, isGitRepo: false, branch: null, dirtyCount: null };
  }
  const [branchResult, statusResult] = await Promise.all([
    runGit(folder, ['branch', '--show-current']),
    runGit(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ]);
  let branch = branchResult.ok ? branchResult.stdout.trim() : '';
  if (!branch) {
    const head = await runGit(folder, ['rev-parse', '--short', 'HEAD']);
    branch = head.ok && head.stdout.trim() ? `detached@${head.stdout.trim()}` : null;
  }
  const counts = countPorcelainEntries(statusResult.stdout);
  return {
    gitAvailable: true,
    isGitRepo: true,
    branch,
    dirtyCount: counts.total,
    staged: counts.staged,
    unstaged: counts.unstaged,
    untracked: counts.untracked,
  };
}

// フォルダ1件の状態。存在しない／フォルダでない場合は git を呼ばない。
export async function getFolderInfo(folder, {
  existsImpl = defaultExists,
  gitImpl = defaultGitInfo,
  platform = process.platform,
} = {}) {
  const normalized = normalizeFolderPath(folder, platform);
  if (!normalized) {
    return {
      path: '', exists: false, isDirectory: false, isGitRepo: false,
      branch: null, dirtyCount: null, gitAvailable: null,
      message: 'ワークフォルダが未設定です',
    };
  }
  const { exists, isDirectory } = existsImpl(normalized);
  const base = {
    path: normalized,
    name: path.basename(normalized) || normalized,
    exists,
    isDirectory,
    isGitRepo: false,
    branch: null,
    dirtyCount: null,
    staged: null,
    unstaged: null,
    untracked: null,
    gitAvailable: null,
  };
  if (!exists) return { ...base, message: 'フォルダが存在しません' };
  if (!isDirectory) return { ...base, message: 'フォルダではありません' };
  try {
    const git = await gitImpl(normalized);
    const info = { ...base, ...git };
    if (git.gitAvailable === false) info.message = 'gitが見つかりません';
    else if (!git.isGitRepo) info.message = 'gitリポジトリではありません';
    else if (git.dirtyCount === 0) info.message = '未コミット変更なし';
    else info.message = `未コミット変更 ${git.dirtyCount}件`;
    return info;
  } catch (err) {
    return { ...base, message: `git状態を取得できません: ${err.message}` };
  }
}

// 親フォルダ直下に新規フォルダを作る。名前の区切り文字・.. は受け付けない。
export function createFolderIn(parent, name, { platform = process.platform } = {}) {
  const parentPath = normalizeFolderPath(parent, platform);
  const folderName = String(name || '').trim();
  if (!parentPath) throw new Error('親フォルダが未設定です');
  if (!folderName) throw new Error('フォルダ名を入力してください');
  if (/[\\/]/.test(folderName) || folderName === '.' || folderName === '..') {
    throw new Error('フォルダ名にパス区切りや .. は使えません');
  }
  if (platform === 'win32' && /[<>:"|?*]/.test(folderName)) {
    throw new Error('フォルダ名に使えない文字が含まれています');
  }
  const target = path.join(parentPath, folderName);
  const existing = defaultExists(target);
  if (existing.exists && !existing.isDirectory) {
    throw new Error('同名のファイルが既にあります');
  }
  fs.mkdirSync(target, { recursive: true });
  return normalizeFolderPath(target, platform);
}

export function createWorkfolderStore(file, {
  existsImpl = defaultExists,
  gitImpl = defaultGitInfo,
  platform = process.platform,
  now = () => new Date(),
  maxRecent = MAX_RECENT_FOLDERS,
  maxFavorites = MAX_FAVORITE_FOLDERS,
} = {}) {
  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        recent: Array.isArray(data?.recent) ? data.recent : [],
        favorites: Array.isArray(data?.favorites) ? data.favorites : [],
      };
    } catch {
      return { recent: [], favorites: [] };
    }
  }

  function save(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  // 重複除去（先頭優先）＋上限切り詰め。保存済みデータの揺れもここで整える。
  function dedupe(items, limit) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
      const normalized = normalizeFolderPath(item?.path, platform);
      if (!normalized) continue;
      const key = folderKey(normalized, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...item, path: normalized });
      if (out.length >= limit) break;
    }
    return out;
  }

  function decorate(items, favoriteKeys) {
    return items.map((item) => {
      const { exists, isDirectory } = existsImpl(item.path);
      return {
        ...item,
        name: path.basename(item.path) || item.path,
        exists,
        isDirectory,
        favorite: favoriteKeys.has(folderKey(item.path, platform)),
      };
    });
  }

  const store = {
    // 最近（新しい順・最大10）とお気に入り。存在しないものも消さずに exists:false で返す。
    list() {
      const data = load();
      const favorites = dedupe(data.favorites, maxFavorites);
      const recent = dedupe(data.recent, maxRecent);
      const favoriteKeys = new Set(favorites.map((f) => folderKey(f.path, platform)));
      return {
        recent: decorate(recent, favoriteKeys),
        favorites: decorate(favorites, favoriteKeys),
      };
    },

    // 使ったフォルダを最近の先頭へ。既にあれば移動し、表記は最新のものに寄せる。
    remember(folder) {
      const normalized = normalizeFolderPath(folder, platform);
      if (!normalized) throw new Error('ワークフォルダが未設定です');
      const data = load();
      const key = folderKey(normalized, platform);
      data.recent = dedupe([
        { path: normalized, lastUsedAt: now().toISOString() },
        ...data.recent.filter((r) => folderKey(r?.path, platform) !== key),
      ], maxRecent);
      data.favorites = dedupe(data.favorites, maxFavorites);
      save(data);
      return store.list();
    },

    isFavorite(folder) {
      const key = folderKey(folder, platform);
      return load().favorites.some((f) => folderKey(f?.path, platform) === key);
    },

    setFavorite(folder, favorite) {
      const normalized = normalizeFolderPath(folder, platform);
      if (!normalized) throw new Error('ワークフォルダが未設定です');
      const data = load();
      const key = folderKey(normalized, platform);
      const without = data.favorites.filter((f) => folderKey(f?.path, platform) !== key);
      data.favorites = dedupe(
        favorite ? [{ path: normalized, addedAt: now().toISOString() }, ...without] : without,
        maxFavorites,
      );
      data.recent = dedupe(data.recent, maxRecent);
      save(data);
      return store.list();
    },

    toggleFavorite(folder) {
      return store.setFavorite(folder, !store.isFavorite(folder));
    },

    removeRecent(folder) {
      const data = load();
      const key = folderKey(folder, platform);
      data.recent = dedupe(
        data.recent.filter((r) => folderKey(r?.path, platform) !== key),
        maxRecent,
      );
      data.favorites = dedupe(data.favorites, maxFavorites);
      save(data);
      return store.list();
    },

    info(folder) {
      return getFolderInfo(folder, { existsImpl, gitImpl, platform });
    },

    // 新規作成して最近にも入れる。
    create(parent, name) {
      const created = createFolderIn(parent, name, { platform });
      const list = store.remember(created);
      return { path: created, ...list };
    },
  };
  return store;
}
