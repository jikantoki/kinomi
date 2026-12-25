import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectLanguage, needsTranslation, normalizeLanguage } from '../src/language.js';
import { runTask } from '../src/agent.js';

test('言語判定: 日本語/英語/中国語/韓国語', () => {
  assert.equal(detectLanguage('このエラーは設定ファイルの読み込みに失敗したことが原因です。パスを確認してください。').lang, 'ja');
  assert.equal(detectLanguage('This error is caused by a failure to load the configuration file. Please check the path.').lang, 'en');
  assert.equal(detectLanguage('这个错误是由于加载配置文件失败造成的。请检查文件路径是否正确。').lang, 'zh');
  assert.equal(detectLanguage('이 오류는 설정 파일을 불러오지 못해서 발생했습니다. 경로를 확인해 주세요.').lang, 'ko');
});

test('言語判定: コード・URL・パスは除外して説明文で判定する', () => {
  const jaWithCode = [
    '原因は初期化の順序でした。次のように直してください。',
    '```js',
    'const config = loadConfig(); // this comment is English and quite long indeed',
    'if (!config) throw new Error("configuration file not found at all");',
    '```',
    '詳しくは https://example.com/docs/configuration-guide を見てください。',
  ].join('\n');
  assert.equal(detectLanguage(jaWithCode).lang, 'ja');
  assert.equal(needsTranslation(jaWithCode, 'ja'), false);

  const enWithJaCode = 'The fix is to initialize the client before calling the API endpoint.\n```js\n// 日本語のコメントです。これは説明ではありません。\ninit();\n```';
  assert.equal(detectLanguage(enWithJaCode).lang, 'en');
  assert.equal(needsTranslation(enWithJaCode, 'ja'), true);
});

test('needsTranslation: 短文・コード中心・auto・同言語は翻訳しない', () => {
  assert.equal(needsTranslation('OK', 'ja'), false);
  assert.equal(needsTranslation('Done!', 'ja'), false);
  assert.equal(needsTranslation('```js\nconst answer = computeSomething(argumentOne, argumentTwo);\n```', 'ja'), false);
  assert.equal(needsTranslation('This is a fairly long English sentence that would normally be translated.', 'auto'), false);
  assert.equal(needsTranslation('これは十分に長い日本語の文章です。翻訳の必要はありません。', 'ja'), false);
  assert.equal(needsTranslation('これは十分に長い日本語の文章です。英語指定なら翻訳します。', 'en'), true);
  assert.equal(needsTranslation('', 'ja'), false);
  assert.equal(needsTranslation('12345 !!! ???', 'ja'), false);
});

test('normalizeLanguage', () => {
  assert.equal(normalizeLanguage('ja'), 'ja');
  assert.equal(normalizeLanguage('en-US'), 'en');
  assert.equal(normalizeLanguage('zh-CN'), 'zh');
  assert.equal(normalizeLanguage('ko'), 'ko');
  assert.equal(normalizeLanguage('auto'), 'auto');
  assert.equal(normalizeLanguage(undefined), 'ja');
  assert.equal(normalizeLanguage('fr'), 'ja');
});

// 呼び出し回数で応答を切り替えるモックLLM。送られたbodyを記録する。
function mockFetchSequence(replies, captured) {
  let i = 0;
  return async (url, init) => {
    captured.push(JSON.parse(init.body));
    const reply = replies[Math.min(i++, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: reply } }] }),
      text: async () => '',
    };
  };
}

const LLM = { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' };

test('E2E雑談: 英語で返ってきたら日本語に翻訳して返す', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'ja',
    fetchImpl: mockFetchSequence([
      'I am doing great, thank you for asking! How can I help you today?',
      '元気だよ、聞いてくれてありがとう！今日は何を手伝おうか？',
    ], captured),
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.result.summary, '元気だよ、聞いてくれてありがとう！今日は何を手伝おうか？');
  assert.equal(state.translated, true);
  assert.equal(state.originalLanguage, 'en');
  assert.equal(state.result.translated, true);
  assert.equal(captured.length, 2, '回答＋翻訳で2回呼ぶ');
  assert.match(captured[0].messages[0].content, /回答は必ず日本語で/, 'システムプロンプトに言語指示');
  assert.match(captured[1].messages[0].content, /翻訳者/, '2回目は翻訳依頼');
  assert.match(captured[1].messages[0].content, /コードブロック.*変更せず/, 'コード等は変更禁止');
  assert.equal(captured[1].tools, undefined, '翻訳にツールは送らない');
});

test('E2Eワークフロー: finishの英語summaryを翻訳する', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-lang-'));
  try {
    const captured = [];
    const state = await runTask({
      instruction: 'このエラーログを見て直して: TypeError: cannot read property of undefined',
      workspace: ws,
      llm: LLM,
      language: 'ja',
      route: 'workflow',
      fetchImpl: mockFetchSequence([
        JSON.stringify({ tool: 'set_phase', args: { phase: 'plan', summary: '調査完了' } }),
        JSON.stringify({ tool: 'set_phase', args: { phase: 'implement', summary: '計画完了' } }),
        JSON.stringify({ tool: 'set_phase', args: { phase: 'verify', summary: '実装完了' } }),
        JSON.stringify({
          tool: 'finish',
          args: {
            summary: 'Fixed the null check in src/agent.js so the undefined value no longer crashes the process.',
            unverified: ['real device check'],
          },
        }),
        'src/agent.js のnullチェックを直し、undefinedで落ちないようにしました。',
      ], captured),
    });
    assert.equal(state.status, 'completed-unverified');
    assert.equal(state.result.summary, 'src/agent.js のnullチェックを直し、undefinedで落ちないようにしました。');
    assert.equal(state.translated, true);
    assert.equal(state.originalLanguage, 'en');
    assert.match(state.originalSummary, /Fixed the null check/);
    assert.match(captured[0].messages[0].content, /回答は必ず日本語で/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('autoでは翻訳チェックをしない', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'auto',
    fetchImpl: mockFetchSequence(['I am doing great, thank you for asking! How can I help you today?'], captured),
  });
  assert.equal(state.result.summary, 'I am doing great, thank you for asking! How can I help you today?');
  assert.equal(state.translated, undefined);
  assert.equal(captured.length, 1, '翻訳の追加呼び出しなし');
  assert.doesNotMatch(captured[0].messages[0].content, /回答言語/);
});

test('日本語で返ってきたら翻訳しない', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'ja',
    fetchImpl: mockFetchSequence(['元気だよ！今日もいい天気だね。何か手伝えることはある？'], captured),
  });
  assert.equal(state.result.summary, '元気だよ！今日もいい天気だね。何か手伝えることはある？');
  assert.equal(captured.length, 1);
});

test('翻訳失敗時は原文のまま＋記録する', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'ja',
    fetchImpl: mockFetchSequence([
      'I am doing great, thank you for asking! How can I help you today?',
      new Error('connection refused'),
    ], captured),
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.result.summary, 'I am doing great, thank you for asking! How can I help you today?');
  assert.equal(state.translated, false);
  assert.equal(state.originalLanguage, 'en');
  assert.match(state.translationError, /connection refused/);
});
