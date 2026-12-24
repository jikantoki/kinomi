import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countPorcelainEntries,
  createFolderIn,
  createWorkfolderStore,
  folderKey,
  getFolderInfo,
  normalizeFolderPath,
} from '../src/workfolders.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-workfolders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('最近使ったフォルダは新しい順・重複除去・最大10件で永続化される', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workfolders.json');
  const store = createWorkfolderStore(file);
  for (let i = 0; i < 12; i++) store.remember(path.join(dir, `p${i}`));
  let { recent } = store.list();
  assert.equal(recent.length, 10);
  assert.equal(recent[0].path, path.join(dir, 'p11'));
  assert.equal(recent.at(-1).path, path.join(dir, 'p2'));

  // 既存を再度使うと先頭へ移動し、件数は増えない
  store.remember(path.join(dir, 'p5'));
  ({ recent } = store.list());
  assert.equal(recent.length, 10);
  assert.equal(recent[0].path, path.join(dir, 'p5'));
  assert.equal(recent.filter((r) => r.path === path.join(dir, 'p5')).length, 1);

  // 別インスタンス（再起動相当）でも読める
  const reopened = createWorkfolderStore(file);
  assert.equal(reopened.list().recent[0].path, path.join(dir, 'p5'));
});

test('存在しないフォルダは消さずに exists:false で返す', (t) => {
  const dir = tempDir(t);
  const store = createWorkfolderStore(path.join(dir, 'workfolders.json'));
  const existing = path.join(dir, 'here');
  fs.mkdirSync(existing);
  store.remember(path.join(dir, 'gone'));
  store.remember(existing);
  const { recent } = store.list();
  assert.equal(recent.find((r) => r.path === existing).exists, true);
  assert.equal(recent.find((r) => r.path === existing).isDirectory, true);
  assert.equal(recent.find((r) => r.path.endsWith('gone')).exists, false);
});

test('お気に入りの登録・解除と最近一覧への反映', (t) => {
  const dir = tempDir(t);
  const store = createWorkfolderStore(path.join(dir, 'workfolders.json'));
  const target = path.join(dir, 'fav');
  store.remember(target);
  let list = store.toggleFavorite(target);
  assert.equal(list.favorites.length, 1);
  assert.equal(list.recent[0].favorite, true);
  assert.equal(store.isFavorite(target), true);
  list = store.toggleFavorite(target);
  assert.equal(list.favorites.length, 0);
  assert.equal(list.recent[0].favorite, false);
});

test('Windows表記ゆれ（大小文字・スラッシュ・末尾区切り）は同一フォルダ扱い', () => {
  assert.equal(normalizeFolderPath('C:/Users/tokis/shutoko/', 'win32'), 'C:\\Users\\tokis\\shutoko');
  assert.equal(
    folderKey('C:\\Users\\tokis\\Shutoko', 'win32'),
    folderKey('c:/users/tokis/shutoko/', 'win32'),
  );
  assert.equal(normalizeFolderPath('C:\\', 'win32'), 'C:\\');
});

test('壊れた保存ファイルでも空として扱う', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workfolders.json');
  fs.writeFileSync(file, '{broken');
  const store = createWorkfolderStore(file);
  assert.deepEqual(store.list(), { recent: [], favorites: [] });
  store.remember(dir);
  assert.equal(store.list().recent[0].path, dir);
});

test('フォルダ情報: gitリポジトリならブランチと未コミット件数', async (t) => {
  const dir = tempDir(t);
  const info = await getFolderInfo(dir, {
    gitImpl: async () => ({
      gitAvailable: true, isGitRepo: true, branch: 'main',
      dirtyCount: 3, staged: 1, unstaged: 1, untracked: 1,
    }),
  });
  assert.equal(info.exists, true);
  assert.equal(info.isGitRepo, true);
  assert.equal(info.branch, 'main');
  assert.equal(info.dirtyCount, 3);
  assert.match(info.message, /未コミット変更 3件/);
});

test('フォルダ情報: 非git・git無し・存在しない場合を区別する', async (t) => {
  const dir = tempDir(t);
  const notRepo = await getFolderInfo(dir, {
    gitImpl: async () => ({ gitAvailable: true, isGitRepo: false, branch: null, dirtyCount: null }),
  });
  assert.match(notRepo.message, /gitリポジトリではありません/);

  const noGit = await getFolderInfo(dir, {
    gitImpl: async () => ({ gitAvailable: false, isGitRepo: false, branch: null, dirtyCount: null }),
  });
  assert.match(noGit.message, /gitが見つかりません/);

  let gitCalled = false;
  const missing = await getFolderInfo(path.join(dir, 'nope'), {
    gitImpl: async () => { gitCalled = true; return {}; },
  });
  assert.equal(missing.exists, false);
  assert.equal(gitCalled, false);

  const unset = await getFolderInfo('');
  assert.match(unset.message, /未設定/);
});

test('porcelain件数: renameの旧パス要素を数えない', () => {
  const text = [' M a.js', 'M  b.js', '?? c.txt', 'R  new.js', 'old.js', ''].join('\0');
  assert.deepEqual(countPorcelainEntries(text), { total: 4, staged: 2, unstaged: 1, untracked: 1 });
});

test('新規フォルダ作成: 作成して最近に入る／不正な名前は拒否', (t) => {
  const dir = tempDir(t);
  const store = createWorkfolderStore(path.join(dir, 'workfolders.json'));
  const created = store.create(dir, 'new-project');
  assert.equal(created.path, path.join(dir, 'new-project'));
  assert.equal(fs.statSync(created.path).isDirectory(), true);
  assert.equal(created.recent[0].path, created.path);

  assert.throws(() => createFolderIn(dir, '../escape'), /使えません/);
  assert.throws(() => createFolderIn(dir, 'a/b'), /使えません/);
  assert.throws(() => createFolderIn(dir, '  '), /入力/);
  fs.writeFileSync(path.join(dir, 'afile'), 'x');
  assert.throws(() => createFolderIn(dir, 'afile'), /同名のファイル/);
});
