import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('製作者情報ページに製作者名・肩書き・活動が含まれる', () => {
  const html = read('web/about.html');
  assert.match(html, /ときえのき/);
  assert.match(html, /エノキ電気 代表 \/ 個人開発者・ボカロP/);
  assert.match(html, /ときえのき（刻夏P）/);
  for (const name of ['Shutoko Drive', 'Motivnavi OS', 'Nomad Pulse', 'Kinomi']) {
    assert.ok(html.includes(name), `活動に ${name} が無い`);
  }
});

test('製作者情報ページに各種リンクと連絡先が含まれる', () => {
  const html = read('web/about.html');
  assert.match(html, /href="https:\/\/enoki\.xyz"/);
  assert.match(html, /href="https:\/\/github\.com\/jikantoki"/);
  assert.match(html, /href="https:\/\/x\.com\/jikantoki"/);
  assert.match(html, /@jikantoki/);
  assert.match(html, /href="mailto:info@enoki\.xyz"/);
  assert.match(html, /info@enoki\.xyz/);
});

test('寄付文面と、任意で特典や優遇を約束しない旨が含まれる', () => {
  const html = read('web/about.html');
  assert.match(html, /エノキ電気は寄付によってプロジェクトを維持しています/);
  assert.match(html, /皆様からの寄付をお待ちしております/);
  assert.match(html, /Twitter（@jikantoki）のDM/);
  assert.match(html, /AmazonギフトカードまたはPayPay/);
  assert.match(html, /寄付は任意です/);
  assert.match(html, /特典や優遇をお約束するものではありません/);
});

test('製作者情報ページに入力欄が無く、紹介ページとアプリ画面へ戻れる', () => {
  const html = read('web/about.html');
  // ギフトカード番号等を受け取る入力欄は作らない
  assert.doesNotMatch(html, /<\s*(input|textarea|form)\b/i);
  assert.match(html, /href="\.\/"/);
  assert.match(html, /href="app\.html"/);
});

test('製作者情報ページが既存デザイン（テーマ・アイコン・favicon）に揃っている', () => {
  const html = read('web/about.html');
  assert.match(html, /<link rel="stylesheet" href="landing\.css">/);
  assert.match(html, /<link rel="icon" href="\/favicon\.ico"/);
  assert.match(html, /<img src="\/icons\/icon-192\.png"/);
  assert.match(html, /class="theme-toggle"/);
  assert.match(html, /localStorage\.getItem\('kinomi\.theme'\)/);
  assert.match(html, /localStorage\.setItem\('kinomi\.theme'/);
  assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#f7f7f8">/);
  assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#121214">/);
});

test('紹介ページから製作者情報ページへリンクがあり、sitemapにも載っている', () => {
  assert.match(read('web/index.html'), /href="about\.html"[^>]*>製作者情報</);
  assert.match(read('web/sitemap.xml'), /<loc>https:\/\/kinomi\.enoki\.xyz\/about\.html<\/loc>/);
});
