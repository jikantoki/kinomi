import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const FILES = {
  landing: 'web/landing.css',
  index: 'web/index.html',
  app: 'web/app.html',
  electron: 'electron/index.html',
  design: 'docs/design.html',
};

// :root{...} (ライト) とダーク定義ブロックから CSS変数を取り出す
function themeVars(css) {
  const light = {};
  const dark = {};
  const rootMatch = css.match(/:root\{([\s\S]*?)\}/);
  assert.ok(rootMatch, ':root 定義が無い');
  for (const m of rootMatch[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) light[m[1]] = m[2].trim();
  const darkMatch = css.match(/:root\[data-theme="dark"\]\{([\s\S]*?)\}/);
  assert.ok(darkMatch, 'data-theme="dark" 定義が無い');
  for (const m of darkMatch[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) dark[m[1]] = m[2].trim();
  return { light, dark: { ...light, ...dark } };
}

function luminance(hex) {
  const h = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('全画面が同じブランドグラデーションと両テーマ変数を持つ', () => {
  for (const [name, file] of Object.entries(FILES)) {
    if (name === 'index') continue; // indexはlanding.cssを読み込む
    const css = read(file);
    assert.match(css, /--brand-gradient:linear-gradient\(120deg,var\(--brand-yellow\),var\(--brand-orange\),var\(--brand-pink\),var\(--brand-purple\),var\(--brand-blue\)\)/, `${file} にブランドグラデーションが無い`);
    assert.match(css, /@media \(prefers-color-scheme:dark\)\{:root:not\(\[data-theme="light"\]\)/, `${file} にOS追随ダークが無い`);
    assert.match(css, /:root\[data-theme="dark"\]/, `${file} に手動ダークが無い`);
    const { light, dark } = themeVars(css);
    for (const v of ['--bg', '--panel', '--card', '--line', '--text', '--muted', '--accent', '--on-accent']) {
      assert.ok(light[v], `${file} ライトに ${v} が無い`);
      assert.ok(dark[v], `${file} ダークに ${v} が無い`);
    }
    assert.notEqual(light['--bg'], dark['--bg'], `${file} の背景が両テーマで同じ`);
    assert.notEqual(light['--text'], dark['--text'], `${file} の文字色が両テーマで同じ`);
  }
});

test('両テーマとも主要ペアのコントラスト比が4.5:1以上', () => {
  const { light, dark } = themeVars(read(FILES.landing));
  const pairs = [
    ['--text', '--bg'], ['--text', '--card'],
    ['--muted', '--bg'], ['--muted', '--card'],
    ['--accent', '--bg'], ['--accent', '--card'],
    ['--danger', '--card'], ['--amber', '--card'], ['--blue', '--card'], ['--success', '--card'],
  ];
  for (const [themeName, vars] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of pairs) {
      const ratio = contrast(vars[fg], vars[bg]);
      assert.ok(ratio >= 4.5, `${themeName} ${fg}(${vars[fg]}) / ${bg}(${vars[bg]}) = ${ratio.toFixed(2)} < 4.5`);
    }
    // プライマリボタン(グラデーション両端)上の白文字
    const stops = vars['--btn-gradient'].match(/#[0-9a-f]{6}/gi);
    assert.ok(stops.length >= 2);
    for (const stop of stops) {
      assert.ok(contrast('#ffffff', stop) >= 4.5, `${themeName} 白文字 / ボタン ${stop} = ${contrast('#ffffff', stop).toFixed(2)} < 4.5`);
    }
  }
});

test('手動テーマ切替が全画面にあり保存値を尊重する', () => {
  for (const file of [FILES.index, FILES.app, FILES.electron, FILES.design]) {
    const html = read(file);
    assert.match(html, /class="theme-toggle"/, `${file} に切替ボタンが無い`);
    assert.match(html, /localStorage\.getItem\('kinomi\.theme'\)/, `${file} が保存値を読まない`);
    assert.match(html, /localStorage\.setItem\('kinomi\.theme'/, `${file} が切替を保存しない`);
    assert.match(html, /dataset\.theme/, `${file} がdata-themeを設定しない`);
  }
});

test('設計書にファビコン・OGP・アイコン表示がある', () => {
  const html = read(FILES.design);
  // ファビコンとヘッダーアイコンはデータURI埋め込み(GitHub Pagesで確実に表示できる形)
  const iconB64 = read('web/icons/icon-192.png.b64').replace(/\s/g, '');
  const dataUri = `data:image/png;base64,${iconB64}`;
  assert.ok(html.includes(`<link rel="icon" type="image/png" sizes="192x192" href="${dataUri}">`), '設計書ファビコンがアイコンと一致しない');
  assert.ok(html.includes(`<img src="${dataUri}" alt="Kinomiアイコン"`), '設計書ヘッダーにアイコン表示が無い');
  assert.match(html, /<meta property="og:title" content="[^"]*Kinomi[^"]*">/);
  assert.match(html, /<meta property="og:description" content="[^"]+">/);
  assert.match(html, /<meta property="og:image" content="https:\/\/kinomi\.enoki\.xyz\/ogp\.png">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/kinomi\.enoki\.xyz\/ogp\.png">/);
  assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#f7f7f8">/);
  assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#121214">/);
});

test('Web画面のtheme-colorとアイコン表示が新テーマに揃っている', () => {
  for (const file of [FILES.index, FILES.app]) {
    const html = read(file);
    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#f7f7f8">/, file);
    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#121214">/, file);
    assert.match(html, /<img src="\/icons\/icon-192\.png"/, `${file} にアイコン表示が無い`);
    assert.doesNotMatch(html, /#101418|#4cc38a/, `${file} に旧テーマ色が残っている`);
  }
  assert.doesNotMatch(read(FILES.landing), /#101418|#4cc38a|#243040/);
  assert.doesNotMatch(read(FILES.electron), /#3f7a4e|#2c5a39|#f5f3ec/);
  assert.doesNotMatch(read(FILES.design), /#3f7a4e|#2c5a39|#f5f3ec|#8fc48d/);
});
