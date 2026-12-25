import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');
const read = (p) => fs.readFileSync(p, 'utf8');

// PNGのIHDRから幅・高さを読む (依存なし)
function pngSize(file) {
  const buf = fs.readFileSync(file);
  assert.equal(buf.toString('ascii', 1, 4), 'PNG', `${file} はPNGではない`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// ICOヘッダから含まれるサイズ一覧を読む
function icoSizes(file) {
  const buf = fs.readFileSync(file);
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1, 'ICOタイプではない');
  const count = buf.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    sizes.push([buf[off] || 256, buf[off + 1] || 256]);
  }
  return sizes;
}

test('manifest.webmanifest が妥当で必須項目を持つ', () => {
  const manifest = JSON.parse(read(path.join(web, 'manifest.webmanifest')));
  assert.match(manifest.name, /Kinomi/);
  assert.equal(manifest.short_name, 'Kinomi');
  assert.equal(manifest.start_url, '/app.html');
  assert.equal(manifest.display, 'standalone');
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  const purposes = manifest.icons.map((i) => i.purpose);
  assert.ok(purposes.includes('any'));
  assert.ok(purposes.includes('maskable'));
  // manifestが指すアイコンが実在し、宣言サイズと一致する
  for (const icon of manifest.icons) {
    const file = path.join(web, icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(file), `${icon.src} が無い`);
    const [w, h] = icon.sizes.split('x').map(Number);
    assert.deepEqual(pngSize(file), { width: w, height: h });
  }
});

test('アイコンファイルが存在しサイズが正しい', () => {
  assert.deepEqual(pngSize(path.join(web, 'icons/icon-192.png')), { width: 192, height: 192 });
  assert.deepEqual(pngSize(path.join(web, 'icons/icon-512.png')), { width: 512, height: 512 });
  assert.deepEqual(pngSize(path.join(web, 'icons/icon-maskable-512.png')), { width: 512, height: 512 });
  assert.deepEqual(pngSize(path.join(web, 'apple-touch-icon.png')), { width: 180, height: 180 });
  assert.deepEqual(pngSize(path.join(web, 'ogp.png')), { width: 1200, height: 630 });
  assert.deepEqual(icoSizes(path.join(web, 'favicon.ico')).sort(), [[16, 16], [32, 32], [48, 48]]);
});

test('index.html / app.html にfavicon・manifest・theme-colorがある', () => {
  for (const name of ['index.html', 'app.html']) {
    const html = read(path.join(web, name));
    assert.match(html, /rel="icon" href="\/favicon\.ico"/, name);
    assert.match(html, /rel="apple-touch-icon"/, name);
    assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/, name);
    assert.match(html, /name="theme-color"/, name);
    assert.match(html, /serviceWorker\.register\('\/sw\.js'\)/, `${name} でSW登録が無い`);
  }
});

test('index.html のOGP/Twitter画像が絶対URLで設定されている', () => {
  const html = read(path.join(web, 'index.html'));
  assert.match(html, /property="og:image" content="https:\/\/kinomi\.enoki\.xyz\/ogp\.png"/);
  assert.match(html, /name="twitter:image" content="https:\/\/kinomi\.enoki\.xyz\/ogp\.png"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
});

test('electron/index.html にfaviconがある', () => {
  const html = read(path.join(root, 'electron/index.html'));
  assert.match(html, /rel="icon"/);
});

test('sw.js は /api/ をキャッシュせず、push処理と共存する', () => {
  const sw = read(path.join(web, 'sw.js'));
  // API除外の判定がある
  assert.match(sw, /pathname\.startsWith\('\/api\/'\)/);
  assert.match(sw, /isCacheable/);
  // アプリシェルのプリキャッシュにAPIが含まれていない
  const shellBlock = sw.match(/APP_SHELL = \[([\s\S]*?)\]/)[1];
  assert.ok(!shellBlock.includes('/api/'), 'APP_SHELLに/api/が含まれている');
  assert.match(shellBlock, /\/app\.html/);
  assert.match(shellBlock, /\/manifest\.webmanifest/);
  // 既存のWeb Push処理が残っている
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /addEventListener\('notificationclick'/);
  assert.match(sw, /addEventListener\('pushsubscriptionchange'/);
  // 新版優先 (network-first): fetchを先に試す
  assert.match(sw, /await fetch\(event\.request\)/);
});

test('server が webmanifest のMIMEを配信できる', () => {
  const server = read(path.join(root, 'server/server.js'));
  assert.match(server, /'\.webmanifest': 'application\/manifest\+json/);
});
