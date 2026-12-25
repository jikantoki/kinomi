import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeFileContent } from '../src/sanitize.js';
import { extractToolCall, extractJsonObjects } from '../src/llm.js';
import { createTools } from '../src/tools.js';

test('全体がコードフェンス包みなら剥がす', () => {
  const r = sanitizeFileContent('src/a.js', '```js\nconst a = 1;\n```\n');
  assert.equal(r.content, 'const a = 1;\n');
  assert.ok(r.stripped.length >= 1);
});

test('前置き＋フェンス＋末尾説明を剥がす', () => {
  const input = [
    '承知しました。以下がコードです。',
    '```js',
    'export function add(a, b) { return a + b; }',
    '```',
    '以上です。ご確認ください。',
  ].join('\n');
  const r = sanitizeFileContent('src/add.js', input);
  assert.equal(r.content, 'export function add(a, b) { return a + b; }\n');
  assert.ok(r.stripped.some((s) => s.includes('前置き')));
  assert.ok(r.stripped.some((s) => s.includes('説明文')));
});

test('英語の前置きも剥がす', () => {
  const r = sanitizeFileContent('main.py', "Here's the code:\n```python\nprint('hi')\n```\nHope this helps!");
  assert.equal(r.content, "print('hi')\n");
});

test('フェンス無しの前置き・締め行を剥がす', () => {
  const r = sanitizeFileContent('src/a.js', '承知しました。作りますね\nconst a = 1;\n以上です。');
  assert.equal(r.content, 'const a = 1;');
  assert.equal(r.stripped.length, 2);
});

test('正当なコメントは保持する', () => {
  const code = '// 以下が計算ロジックです\n// 承知しました、という表示は出さない\nconst a = 1;\n';
  const r = sanitizeFileContent('src/a.js', code);
  assert.equal(r.content, code);
  assert.deepEqual(r.stripped, []);
});

test('通常のコードは無変更', () => {
  const code = "import fs from 'node:fs';\n\nexport function f() {\n  return `x${1}y`;\n}\n";
  const r = sanitizeFileContent('src/a.js', code);
  assert.equal(r.content, code);
  assert.deepEqual(r.stripped, []);
});

test('Markdownは文章に触らずフェンス包みだけ剥がす', () => {
  const md = '# 見出し\n\n承知しました、という文章も本文として保持する。\n\n```js\nconst a = 1;\n```\n';
  const r = sanitizeFileContent('README.md', md);
  assert.equal(r.content, md);
  const wrapped = sanitizeFileContent('doc.md', '```markdown\n# 見出し\n本文\n```\n');
  assert.equal(wrapped.content, '# 見出し\n本文\n');
});

test('会話文だけのコードファイルは拒否する', () => {
  const r = sanitizeFileContent('src/a.js', '承知しました。作りますね');
  assert.ok(r.rejected);
});

test('未知拡張子は触らない', () => {
  const r = sanitizeFileContent('data.bin', '承知しました\n```\nx\n```');
  assert.deepEqual(r.stripped, []);
});

test('tools: create_file/apply_patch が前置きを除去して結果に明記する', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-sanitize-'));
  const tools = createTools({ workspace: dir });
  const created = tools.create_file({
    path: 'a.js',
    content: '承知しました。以下がコードです。\n```js\nconst a = 1;\n```\n以上です。',
  });
  assert.equal(created.ok, true);
  assert.match(created.output, /前置き等を除去/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'const a = 1;\n');

  const patched = tools.apply_patch({
    path: 'a.js',
    oldText: 'const a = 1;',
    newText: '```js\nconst a = 2;\n```',
  });
  assert.equal(patched.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'const a = 2;\n');

  const rejected = tools.create_file({ path: 'b.js', content: '承知しました。作りますね' });
  assert.equal(rejected.ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'b.js')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('JSONフォールバック: 前置き付きでも抽出できる', () => {
  const msg = {
    content: '承知しました。ツールを使いますね。\n{"tool": "read_file", "args": {"path": "src/a.js"}}\n以上です。',
  };
  const call = extractToolCall(msg);
  assert.equal(call.name, 'read_file');
  assert.deepEqual(call.args, { path: 'src/a.js' });
});

test('JSONフォールバック: 文字列内の波括弧を誤認しない', () => {
  const msg = {
    content: 'はい、こちらです: {"tool": "create_file", "args": {"path": "a.js", "content": "const s = \\"{ not json }\\"; if (x) { y(); }"}} 完了です',
  };
  const call = extractToolCall(msg);
  assert.equal(call.name, 'create_file');
  assert.match(call.args.content, /not json/);
});

test('JSONフォールバック: フェンス包み・先行する無関係JSON', () => {
  const msg = {
    content: '設定は {"theme": "dark"} です。\n```json\n{"tool": "list_files", "args": {}}\n```',
  };
  const call = extractToolCall(msg);
  assert.equal(call.name, 'list_files');
  assert.equal(extractJsonObjects('{"a": {"b": "}"}} {"c": 1}').length, 2);
});

test('JSONフォールバック: 通常の会話文はツール呼び出しにしない', () => {
  assert.equal(extractToolCall({ content: '承知しました。作りますね。' }), null);
});
