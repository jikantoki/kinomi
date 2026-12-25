#!/usr/bin/env node
// Kinomi リリース配置スクリプト
//
// Electron / Android の成果物（exe/msi/AppImage/dmg/apk/aab）を探して
// GitHub Release（タグ vX.Y.Z、バージョンは package.json から取得）へ配置する。
//
// 使い方:
//   node tools/release.mjs [--yes|--force] [--dry-run] [--draft] [--prerelease]
//                          [--repo owner/repo] [--tag vX.Y.Z] [--title 文字列]
//                          [--notes 文字列] [成果物ファイル/フォルダ ...]
//
// - gh CLI があればそれを使う（事前に `gh auth login` が必要）。
// - gh が無く、環境変数 GITHUB_TOKEN / GH_TOKEN があれば GitHub API で配置する。
//   トークンの値は表示しない。
// - 同じタグの Release が既にある（バージョン被り）場合は y/n で
//   「資産を上書き（差し替え）」か「中止」か選ぶ。
//   非対話実行では安全側に倒して中止する（--yes / --force で上書きを許可）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ARTIFACT_EXTENSIONS = ['.exe', '.msi', '.appimage', '.dmg', '.apk', '.aab'];

// 成果物の既定探索先（リポジトリルートからの相対パス）
export const DEFAULT_SEARCH_DIRS = [
  'dist',
  'release',
  'dist-electron',
  'out',
  'android/app/build/outputs',
  'android/android/app/build/outputs',
  'android/android/app/build/outputs/apk',
  'android/android/app/build/outputs/bundle',
  'app/build/outputs',
];

const SKIP_DIR_NAMES = new Set(['node_modules', '.git']);

export function artifactKind(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.apk' || ext === '.aab') return 'Android';
  if (ext === '.exe' || ext === '.msi') return 'Electron (Windows)';
  if (ext === '.dmg') return 'Electron (macOS)';
  if (ext === '.appimage') return 'Electron (Linux)';
  return null;
}

export function isArtifactFile(fileName) {
  return ARTIFACT_EXTENSIONS.includes(path.extname(fileName).toLowerCase());
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

// package.json からバージョンを取得する
export function readVersion(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new Error(`package.json を読めません (${pkgPath}): ${error.message}`);
  }
  if (!pkg.version || typeof pkg.version !== 'string') {
    throw new Error('package.json に version がありません');
  }
  return pkg.version.replace(/^v/, '');
}

export function tagForVersion(version) {
  return `v${String(version).replace(/^v/, '')}`;
}

// git remote URL / owner/repo 文字列から "owner/repo" を取り出す
export function parseRepoSlug(value) {
  if (!value || typeof value !== 'string') return null;
  const text = value.trim().replace(/\.git$/, '');
  const ssh = text.match(/^git@[^:]+:([^/]+)\/(.+)$/);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  const https = text.match(/^https?:\/\/[^/]+\/([^/]+)\/(.+)$/);
  if (https) return `${https[1]}/${https[2]}`;
  const plain = text.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (plain) return `${plain[1]}/${plain[2]}`;
  return null;
}

function walkArtifacts(dir, found, depth = 0) {
  if (depth > 8) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIR_NAMES.has(entry.name)) walkArtifacts(full, found, depth + 1);
    } else if (entry.isFile() && isArtifactFile(entry.name)) {
      found.push(full);
    }
  }
}

// 成果物を探す。extraPaths はファイル/フォルダどちらでもよい。
// 戻り値: { artifacts: [{path, name, kind, size, mtimeMs}], searchedDirs, missingDirs, duplicates }
export function findArtifacts(rootDir, extraPaths = []) {
  const searchedDirs = [];
  const missingDirs = [];
  const candidates = [];

  for (const rel of DEFAULT_SEARCH_DIRS) {
    const dir = path.join(rootDir, rel);
    searchedDirs.push(rel);
    if (!fs.existsSync(dir)) {
      missingDirs.push(rel);
      continue;
    }
    walkArtifacts(dir, candidates);
  }

  for (const extra of extraPaths) {
    const full = path.isAbsolute(extra) ? extra : path.join(rootDir, extra);
    searchedDirs.push(extra);
    if (!fs.existsSync(full)) {
      missingDirs.push(extra);
      continue;
    }
    if (fs.statSync(full).isDirectory()) {
      walkArtifacts(full, candidates);
    } else if (isArtifactFile(full)) {
      candidates.push(full);
    } else {
      missingDirs.push(`${extra}（成果物の拡張子ではありません）`);
    }
  }

  // 同一ファイルの重複（探索先の重なり）を除く
  const byRealPath = new Map();
  for (const file of candidates) {
    let key = file;
    try {
      key = fs.realpathSync(file);
    } catch {
      // そのまま使う
    }
    if (!byRealPath.has(key)) byRealPath.set(key, file);
  }

  // Release 上で同名になる資産は新しい方を採用し、古い方は duplicates に回す
  const byName = new Map();
  const duplicates = [];
  for (const file of byRealPath.values()) {
    const stat = fs.statSync(file);
    const item = {
      path: file,
      name: path.basename(file),
      kind: artifactKind(file),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    const existing = byName.get(item.name);
    if (!existing) {
      byName.set(item.name, item);
    } else if (item.mtimeMs > existing.mtimeMs) {
      duplicates.push(existing);
      byName.set(item.name, item);
    } else {
      duplicates.push(item);
    }
  }

  const artifacts = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { artifacts, searchedDirs, missingDirs, duplicates };
}

// バージョン被り時の判断。
// exists: 同タグ Release が既にあるか
// force: --yes / --force 指定
// interactive: 対話可能か（TTY）
// answer: y/n の回答（true/false、未回答は null）
// 戻り値: 'create' | 'overwrite' | 'abort' | 'prompt'
export function decideConflict({ exists, force = false, interactive = false, answer = null }) {
  if (!exists) return 'create';
  if (force) return 'overwrite';
  if (answer === true) return 'overwrite';
  if (answer === false) return 'abort';
  return interactive ? 'prompt' : 'abort';
}

export function parseArgs(argv) {
  const options = {
    yes: false,
    force: false,
    dryRun: false,
    draft: false,
    prerelease: false,
    repo: null,
    tag: null,
    title: null,
    notes: null,
    help: false,
    paths: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = (name) => {
      const eq = arg.indexOf('=');
      if (eq >= 0) return arg.slice(eq + 1);
      i += 1;
      if (i >= argv.length) throw new Error(`${name} には値が必要です`);
      return argv[i];
    };
    if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--force' || arg === '-f') options.force = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--draft') options.draft = true;
    else if (arg === '--prerelease') options.prerelease = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--repo' || arg.startsWith('--repo=')) options.repo = takeValue('--repo');
    else if (arg === '--tag' || arg.startsWith('--tag=')) options.tag = takeValue('--tag');
    else if (arg === '--title' || arg.startsWith('--title=')) options.title = takeValue('--title');
    else if (arg === '--notes' || arg.startsWith('--notes=')) options.notes = takeValue('--notes');
    else if (arg.startsWith('-')) throw new Error(`不明なオプション: ${arg}`);
    else options.paths.push(arg);
  }
  return options;
}

export const USAGE = `Kinomi リリース配置スクリプト

使い方:
  node tools/release.mjs [オプション] [成果物ファイル/フォルダ ...]
  release.bat            （Windows: ダブルクリックで実行）
  ./release.sh           （macOS / Linux）

成果物（exe/msi/AppImage/dmg/apk/aab）を既定の探索先
（dist/, release/, android/android/app/build/outputs/ など）から探し、
package.json のバージョンをタグ vX.Y.Z として GitHub Release へ配置します。

前提:
  - gh CLI をインストールし、gh auth login 済みであること
    （gh が無い場合は環境変数 GITHUB_TOKEN / GH_TOKEN があれば API で配置）

オプション:
  --yes, -y        確認を省略する。バージョン被り時は上書きする
  --force, -f      バージョン被り時に上書きする（--yes と同じ）
  --dry-run        配置せず、対象と手順だけ表示する
  --draft          下書き Release として作成する
  --prerelease     プレリリースとして作成する
  --repo owner/repo  配置先リポジトリ（既定: git remote origin から判定）
  --tag vX.Y.Z     タグを指定する（既定: package.json のバージョン）
  --title 文字列   Release タイトル
  --notes 文字列   Release ノート
  --help, -h       この説明を表示する

バージョン被り（同じタグの Release が既にある）場合は y/n で
「資産を上書き（差し替え）」か「中止」かを選びます。
非対話実行では安全のため中止します（上書きするには --yes / --force）。
`;

// y/n 質問。input/output を差し替え可能にしてテストできるようにする。
export function askYesNo(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    const ask = () => {
      rl.question(`${question} [y/n] `, (answer) => {
        const text = String(answer).trim().toLowerCase();
        if (text === 'y' || text === 'yes') {
          rl.close();
          resolve(true);
        } else if (text === 'n' || text === 'no' || text === '') {
          rl.close();
          resolve(false);
        } else {
          output.write('y か n で答えてください。\n');
          ask();
        }
      });
    };
    ask();
  });
}

function defaultRunner(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null,
  };
}

function ghAvailable(runner) {
  const result = runner('gh', ['--version']);
  return !result.error && result.status === 0;
}

function detectRepoSlug(rootDir, options, env, runner) {
  const fromOption = parseRepoSlug(options.repo);
  if (fromOption) return fromOption;
  const fromEnv = parseRepoSlug(env.GITHUB_REPOSITORY);
  if (fromEnv) return fromEnv;
  const remote = runner('git', ['remote', 'get-url', 'origin'], { cwd: rootDir });
  if (!remote.error && remote.status === 0) {
    const slug = parseRepoSlug(remote.stdout);
    if (slug) return slug;
  }
  return null;
}

const GH_INSTALL_GUIDE = [
  'gh CLI が見つかりません。次のどちらかで用意してください:',
  '  1. gh CLI をインストールしてログインする',
  '       Windows: winget install GitHub.cli',
  '       macOS:   brew install gh',
  '       Linux:   https://github.com/cli/cli#installation',
  '       その後:  gh auth login',
  '  2. 環境変数 GITHUB_TOKEN（または GH_TOKEN）に',
  '     リポジトリへの書き込み権限があるトークンを設定する',
].join('\n');

// ---- gh CLI 経由 ----
function ghReleaseExists(runner, slug, tag) {
  const result = runner('gh', ['release', 'view', tag, '--repo', slug, '--json', 'url,tagName']);
  if (!result.error && result.status === 0) {
    try {
      return { exists: true, url: JSON.parse(result.stdout).url || null };
    } catch {
      return { exists: true, url: null };
    }
  }
  const stderr = result.stderr || '';
  if (/not found|no release/i.test(stderr)) return { exists: false, url: null };
  throw new Error(
    `既存 Release の確認に失敗しました。gh auth login 済みか、リポジトリ ${slug} が正しいか確認してください。\n${stderr.trim()}`,
  );
}

function ghPublish(runner, { slug, tag, title, notes, draft, prerelease, artifacts, overwrite }) {
  const files = artifacts.map((a) => a.path);
  let result;
  if (overwrite) {
    // 既存 Release の資産を差し替える（同名資産は --clobber で上書き）
    result = runner('gh', ['release', 'upload', tag, ...files, '--repo', slug, '--clobber'], {
      stdio: 'inherit',
    });
    if (result.error || result.status !== 0) {
      throw new Error(`資産の上書きに失敗しました (gh release upload, exit ${result.status})`);
    }
  } else {
    const args = ['release', 'create', tag, ...files, '--repo', slug, '--title', title, '--notes', notes];
    if (draft) args.push('--draft');
    if (prerelease) args.push('--prerelease');
    result = runner('gh', args, { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw new Error(`Release の作成に失敗しました (gh release create, exit ${result.status})`);
    }
  }
  const view = runner('gh', ['release', 'view', tag, '--repo', slug, '--json', 'url']);
  if (!view.error && view.status === 0) {
    try {
      return JSON.parse(view.stdout).url || null;
    } catch {
      return null;
    }
  }
  return null;
}

// ---- GitHub API 直接（gh が無くトークンがある場合） ----
async function apiPublish(fetchImpl, token, { slug, tag, title, notes, draft, prerelease, artifacts, overwrite, existing }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  let release = existing;
  if (!release) {
    const res = await fetchImpl(`https://api.github.com/repos/${slug}/releases`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tag_name: tag, name: title, body: notes, draft, prerelease }),
    });
    if (!res.ok) throw new Error(`Release の作成に失敗しました (GitHub API ${res.status})`);
    release = await res.json();
  }
  const existingAssets = new Map((release.assets || []).map((a) => [a.name, a]));
  for (const artifact of artifacts) {
    const old = existingAssets.get(artifact.name);
    if (old && overwrite) {
      const del = await fetchImpl(`https://api.github.com/repos/${slug}/releases/assets/${old.id}`, {
        method: 'DELETE',
        headers,
      });
      if (!del.ok && del.status !== 404) {
        throw new Error(`既存資産 ${artifact.name} の削除に失敗しました (GitHub API ${del.status})`);
      }
    }
    const uploadUrl = String(release.upload_url).replace(/\{.*\}$/, '');
    const res = await fetchImpl(`${uploadUrl}?name=${encodeURIComponent(artifact.name)}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: fs.readFileSync(artifact.path),
    });
    if (!res.ok) throw new Error(`資産 ${artifact.name} のアップロードに失敗しました (GitHub API ${res.status})`);
  }
  return release.html_url || null;
}

async function apiReleaseExists(fetchImpl, token, slug, tag) {
  const res = await fetchImpl(
    `https://api.github.com/repos/${slug}/releases/tags/${encodeURIComponent(tag)}`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    },
  );
  if (res.status === 404) return { exists: false, url: null, release: null };
  if (!res.ok) throw new Error(`既存 Release の確認に失敗しました (GitHub API ${res.status})`);
  const release = await res.json();
  return { exists: true, url: release.html_url || null, release };
}

// メイン処理。依存（runner / ask / fetchImpl / log）を注入でき、テスト可能。
// 戻り値: { ok, action, tag, slug, url, artifacts, reason? }
export async function runRelease({
  rootDir,
  options,
  env = process.env,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  runner = defaultRunner,
  ask = (question) => askYesNo(question),
  fetchImpl = globalThis.fetch,
  log = (line) => console.log(line),
} = {}) {
  const version = readVersion(rootDir);
  const tag = options.tag ? tagForVersion(options.tag) : tagForVersion(version);
  const title = options.title || `Kinomi ${tag}`;
  const notes = options.notes || `Kinomi ${tag} のリリースです。`;
  const force = Boolean(options.yes || options.force);

  log(`Kinomi リリース配置: バージョン ${version} / タグ ${tag}`);

  const { artifacts, searchedDirs, missingDirs, duplicates } = findArtifacts(rootDir, options.paths);
  log(`探索先: ${searchedDirs.join(', ')}`);
  if (missingDirs.length > 0) {
    log(`見つからなかった探索先（スキップ）: ${missingDirs.join(', ')}`);
  }
  for (const dup of duplicates) {
    log(`同名の古い成果物を除外: ${path.relative(rootDir, dup.path)}`);
  }

  if (artifacts.length === 0) {
    log('成果物が見つかりません。先に Electron / Android のビルドを行い、');
    log('dist/ や android/android/app/build/outputs/ などに成果物がある状態で再実行してください。');
    log('場所が違う場合は引数でファイル/フォルダを指定できます: node tools/release.mjs <パス>');
    return { ok: false, action: 'no-artifacts', tag, artifacts, reason: '成果物が見つかりません' };
  }

  log(`成果物 ${artifacts.length} 件:`);
  for (const artifact of artifacts) {
    log(`  - ${artifact.name}（${artifact.kind}, ${formatBytes(artifact.size)}） ${path.relative(rootDir, artifact.path)}`);
  }
  const kinds = new Set(artifacts.map((a) => a.kind));
  if (![...kinds].some((k) => k && k.startsWith('Electron'))) {
    log('注意: Electron の成果物（exe/msi/AppImage/dmg）が見つかりませんでした。');
  }
  if (!kinds.has('Android')) {
    log('注意: Android の成果物（apk/aab）が見つかりませんでした。');
  }

  const slug = detectRepoSlug(rootDir, options, env, runner);
  if (!slug) {
    log('配置先リポジトリを判定できません。--repo owner/repo で指定してください。');
    return { ok: false, action: 'no-repo', tag, artifacts, reason: 'リポジトリ不明' };
  }
  log(`配置先: https://github.com/${slug}/releases/tag/${tag}`);

  if (options.dryRun) {
    log('--dry-run のため配置しません。');
    return { ok: true, action: 'dry-run', tag, slug, artifacts };
  }

  const token = env.GITHUB_TOKEN || env.GH_TOKEN || null;
  const useGh = ghAvailable(runner);
  if (!useGh && !token) {
    log(GH_INSTALL_GUIDE);
    return { ok: false, action: 'no-gh', tag, slug, artifacts, reason: 'gh CLI がありません' };
  }

  const existing = useGh
    ? ghReleaseExists(runner, slug, tag)
    : await apiReleaseExists(fetchImpl, token, slug, tag);

  let decision = decideConflict({ exists: existing.exists, force, interactive });
  let confirmedByConflictPrompt = false;
  if (decision === 'prompt') {
    log(`バージョン被り: タグ ${tag} の Release が既にあります${existing.url ? ` (${existing.url})` : ''}。`);
    const answer = await ask('既存 Release の資産を上書き（差し替え）しますか？ n で中止します。');
    decision = decideConflict({ exists: true, force, interactive, answer });
    confirmedByConflictPrompt = decision === 'overwrite';
  }
  if (decision === 'abort') {
    const reason = existing.exists
      ? interactive
        ? 'バージョン被りのため中止しました。package.json のバージョンを上げるか、上書きを選んでください。'
        : 'バージョン被り: 非対話実行のため安全側で中止しました。上書きするには --yes / --force を付けてください。'
      : '中止しました。';
    log(reason);
    return { ok: false, action: 'abort', tag, slug, artifacts, reason };
  }

  const overwrite = decision === 'overwrite';
  if (!force && interactive && !confirmedByConflictPrompt) {
    const answer = await ask(
      overwrite
        ? `タグ ${tag} の既存 Release へ ${artifacts.length} 件を上書き配置します。よろしいですか？`
        : `タグ ${tag} の Release を作成して ${artifacts.length} 件を配置します。よろしいですか？`,
    );
    if (!answer) {
      log('中止しました。');
      return { ok: false, action: 'abort', tag, slug, artifacts, reason: '確認で中止' };
    }
  } else if (!force && !interactive) {
    log('非対話実行のため確認できません。配置するには --yes を付けてください。');
    return { ok: false, action: 'abort', tag, slug, artifacts, reason: '非対話で未確認' };
  }

  const publishArgs = {
    slug,
    tag,
    title,
    notes,
    draft: Boolean(options.draft),
    prerelease: Boolean(options.prerelease),
    artifacts,
    overwrite,
  };
  const url = useGh
    ? ghPublish(runner, publishArgs)
    : await apiPublish(fetchImpl, token, { ...publishArgs, existing: existing.release });

  log(`配置完了: ${url || `https://github.com/${slug}/releases/tag/${tag}`}`);
  return { ok: true, action: overwrite ? 'overwrite' : 'create', tag, slug, url, artifacts };
}

async function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  try {
    const result = await runRelease({ rootDir, options });
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`エラー: ${error.message}`);
    process.exitCode = 1;
  }
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  await main();
}
