import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from '../web/markdown.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('マークダウン: 見出し・段落・強調・インラインコード', () => {
  const html = renderMarkdown('# 見出し\n\nこれは**太字**と*斜体*と`code`です。\n次の行');
  assert.match(html, /<h1>見出し<\/h1>/);
  assert.match(html, /<strong>太字<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<br>次の行/);
});

test('マークダウン: 箇条書き・番号付き・チェックリスト・入れ子', () => {
  const html = renderMarkdown('- りんご\n- みかん\n  - 小さい\n\n1. 一つ目\n2. 二つ目\n\n- [x] 済み\n- [ ] 未済');
  assert.match(html, /<ul><li>りんご<\/li><li>みかん<ul><li>小さい<\/li><\/ul><\/li><\/ul>/);
  assert.match(html, /<ol><li>一つ目<\/li><li>二つ目<\/li><\/ol>/);
  assert.match(html, /<input type="checkbox" disabled checked> 済み/);
  assert.match(html, /<input type="checkbox" disabled> 未済/);
});

test('マークダウン: コードブロック（言語・コピー）・引用・水平線・表・リンク', () => {
  const html = renderMarkdown([
    '```js',
    'const a = 1 < 2;',
    '```',
    '',
    '> 引用です',
    '',
    '---',
    '',
    '| 名前 | 値 |',
    '| --- | ---: |',
    '| a | 1 |',
    '',
    '[公式](https://example.com) と https://example.org/page。',
  ].join('\n'));
  assert.match(html, /class="code-lang">js</);
  assert.match(html, /data-copy-code/);
  assert.match(html, /const a = 1 &lt; 2;/);
  assert.match(html, /<blockquote><p>引用です<\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.match(html, /<th>名前<\/th><th style="text-align:right">値<\/th>/);
  assert.match(html, /<td>a<\/td><td style="text-align:right">1<\/td>/);
  assert.match(html, /<a href="https:\/\/example\.com"[^>]*>公式<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.org\/page"[^>]*>https:\/\/example\.org\/page<\/a>。/);
});

test('マークダウン: XSS無効化（生HTML・on*・javascript:リンク）', () => {
  const html = renderMarkdown(
    '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n'
    + '[押して](javascript:alert(1)) [次](data:text/html;base64,PHNjcmlwdD4=)',
  );
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /href="data:/i);
  assert.match(html, /押して/);
});

test('マークダウン: ストリーミング途中の未閉じフェンスでも崩壊しない', () => {
  const html = renderMarkdown('説明です\n\n```python\nprint("hi")');
  assert.match(html, /<p>説明です<\/p>/);
  assert.match(html, /class="code-lang">python</);
  assert.match(html, /print\(&quot;hi&quot;\)/);
  assert.doesNotMatch(html, /undefined/);
});

test('経過span不具合の再発防止: 状態文全体をエスケープしない', () => {
  const js = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  // 旧不具合: elapsed span入りテキストを escapeHtml(text) していた
  assert.doesNotMatch(js, /\$\{escapeHtml\(text\)\}/);
  assert.match(js, /let textHtml;/);
  assert.match(js, /\$\{textHtml\}/);
  assert.match(js, /data-elapsed=/);
  // 経過更新はラベルだけ書き換え、spanを消さない
  assert.match(js, /streamingStatusLabel/);
  assert.doesNotMatch(js, /statusEl\.textContent = `\$\{item\.content/);
});

test('吹き出しは両ロールともマークダウン描画、SWシェルにmarkdown.js', () => {
  const js = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'web/sw.js'), 'utf8');
  assert.match(js, /import \{ renderMarkdown \} from '\.\/markdown\.js';/);
  assert.match(js, /class="bubble md">\$\{renderMarkdown\(m\.content\)\}/);
  assert.match(js, /el\.innerHTML = renderMarkdown\(item\.content\)/);
  assert.match(sw, /'\/markdown\.js'/);
});
