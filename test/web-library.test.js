import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIBRARY_TYPES,
  isLibraryType,
  emptyForm,
  itemToForm,
  validateForm,
  formToPayload,
  filterItems,
  summarizeItem,
  TEMPLATES,
  templateForm,
} from '../web/library.js';

test('スキル: フォーム⇄ペイロード往復', () => {
  const form = {
    ...emptyForm('skill'),
    name: ' 調査スキル ',
    description: 'まず読む',
    prompt: '関係ファイルを読んでから答えて',
    toolsText: 'search_text, read_file、run_command',
  };
  const payload = formToPayload(form);
  assert.deepEqual(payload, {
    type: 'skill',
    name: '調査スキル',
    description: 'まず読む',
    content: {
      prompt: '関係ファイルを読んでから答えて',
      tools: ['search_text', 'read_file', 'run_command'],
    },
  });
  const back = itemToForm({ id: 's1', ...payload });
  assert.equal(back.id, 's1');
  assert.equal(back.prompt, payload.content.prompt);
  assert.equal(back.toolsText, 'search_text, read_file, run_command');
  assert.deepEqual(formToPayload(back), payload);
});

test('パイプライン: ステップ種別の往復、空行は落とす', () => {
  const form = {
    ...emptyForm('pipeline'),
    name: '朝の確認',
    steps: [
      { kind: 'instruction', text: '未読メールを要約して' },
      { kind: 'macro', text: 'ビルド確認' },
      { kind: 'skill', text: '調査スキル' },
      { kind: 'instruction', text: '  ' },
    ],
  };
  const payload = formToPayload(form);
  assert.deepEqual(payload.content.steps, [
    { kind: 'instruction', text: '未読メールを要約して' },
    { kind: 'macro', text: 'ビルド確認' },
    { kind: 'skill', text: '調査スキル' },
  ]);
  const back = itemToForm({ id: 'p1', ...payload });
  assert.deepEqual(back.steps, payload.content.steps);
  assert.deepEqual(formToPayload(back), payload);
});

test('マクロ: src/macro.js互換ステップへの変換と往復', () => {
  const form = {
    ...emptyForm('macro'),
    name: 'ビルド確認',
    paramsText: 'workspace, branch',
    steps: [
      { kind: 'command', text: 'npm test' },
      { kind: 'wait', text: '2.5' },
      { kind: 'gui', text: 'click:100,200' },
      { kind: 'tool', text: 'run_command' },
    ],
  };
  const payload = formToPayload(form);
  assert.deepEqual(payload.content.params, [{ name: 'workspace' }, { name: 'branch' }]);
  assert.deepEqual(payload.content.steps, [
    { type: 'command', command: 'npm test' },
    { type: 'wait', seconds: 2.5 },
    { type: 'gui', action: 'click:100,200' },
    { type: 'tool', name: 'run_command' },
  ]);
  const back = itemToForm({ id: 'm1', ...payload });
  assert.equal(back.paramsText, 'workspace, branch');
  assert.deepEqual(back.steps, form.steps);
  assert.deepEqual(formToPayload(back), payload);
});

test('マクロ: ms形式の待機ステップも読める', () => {
  const form = itemToForm({
    id: 'm2', type: 'macro', name: 'x', description: '',
    content: { params: [], steps: [{ type: 'wait', ms: 1500 }] },
  });
  assert.deepEqual(form.steps, [{ kind: 'wait', text: '1.5' }]);
});

test('検証エラー: 名前・プロンプト・ステップ・待機秒数・パラメータ', () => {
  assert.ok(validateForm(emptyForm('skill')).some((e) => e.includes('名前')));
  assert.ok(validateForm({ ...emptyForm('skill'), name: 'x' })
    .some((e) => e.includes('プロンプト')));
  assert.ok(validateForm({ ...emptyForm('pipeline'), name: 'x' })
    .some((e) => e.includes('ステップ')));
  assert.ok(validateForm({
    ...emptyForm('macro'), name: 'x',
    steps: [{ kind: 'wait', text: 'abc' }],
  }).some((e) => e.includes('待機秒数')));
  assert.ok(validateForm({
    ...emptyForm('macro'), name: 'x', paramsText: '1bad, ok, ok',
    steps: [{ kind: 'command', text: 'ls' }],
  }).length >= 2);
  assert.throws(() => formToPayload(emptyForm('skill')), /名前/);
  assert.equal(isLibraryType('skill'), true);
  assert.equal(isLibraryType('other'), false);
});

test('テンプレート: 全種類が検証を通り、新規作成として使える', () => {
  for (const type of LIBRARY_TYPES) {
    const form = templateForm(type);
    assert.equal(form.id, '');
    assert.equal(form.type, type);
    assert.deepEqual(validateForm(form), [], `${type}テンプレートが不正`);
    const payload = formToPayload(form);
    assert.equal(payload.type, type);
    assert.ok(payload.name);
    assert.ok(TEMPLATES[type]);
  }
});

test('検索絞り込みと要約', () => {
  const items = [
    { id: '1', type: 'skill', name: '調査', description: '読む', content: { prompt: 'p', tools: ['read_file'] } },
    { id: '2', type: 'macro', name: 'Build', description: '', content: { steps: [{}, {}] } },
  ];
  assert.equal(filterItems(items, '').length, 2);
  assert.deepEqual(filterItems(items, 'build').map((i) => i.id), ['2']);
  assert.deepEqual(filterItems(items, '読む').map((i) => i.id), ['1']);
  assert.match(summarizeItem(items[0]), /read_file/);
  assert.equal(summarizeItem(items[1]), '2ステップ');
});
