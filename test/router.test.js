import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyInstruction } from '../src/router.js';
import { runTask } from '../src/agent.js';

test('雑談・挨拶・一般質問はchat', () => {
  for (const t of [
    'こんにちは',
    'ありがとう！',
    'お疲れさま',
    '今日は暑いね',
    '明日の天気は？',
    'コミットとは何ですか',
    'pushって何？',
    'おすすめのエディタを教えて',
    'どう思う？',
    '元気？',
    'なぜ空は青いの？',
  ]) {
    assert.equal(classifyInstruction(t).route, 'chat', t);
  }
});

test('作業指示はworkflow', () => {
  for (const t of [
    'add関数のバグを直して',
    'ログイン画面を実装して',
    'このファイルを修正して',
    'テストを実行して',
    'デプロイして',
    'コミットしてpushして',
    'src/agent.js を見て',
    'README.mdを更新して',
    'https://example.com を調べて',
    '設定を変更して',
    '新しいフォルダを作成して',
    '確認して',
  ]) {
    assert.equal(classifyInstruction(t).route, 'workflow', t);
  }
});

test('添付ありは雑談文でもworkflow', () => {
  assert.equal(classifyInstruction('こんにちは', { hasAttachments: true }).route, 'workflow');
  assert.equal(classifyInstruction('これどう思う？', { hasAttachments: true }).route, 'workflow');
});

test('迷う文・長文はworkflowに倒す', () => {
  for (const t of [
    'あれどうなった？',
    '例の件、進捗は？',
    'お願い',
    'やって',
    'あ'.repeat(201),
    '',
  ]) {
    assert.equal(classifyInstruction(t).route, 'workflow', t.slice(0, 20));
  }
});

// fetchImpl注入のモックLLM。送られたbodyを記録する。
function mockFetch(replyText, captured) {
  return async (url, init) => {
    captured.push(JSON.parse(init.body));
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: replyText } }] }),
      text: async () => '',
    };
  };
}

test('素通しE2E: ツールなしで返答がそのまま返る', async () => {
  const captured = [];
  const events = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' },
    fetchImpl: mockFetch('元気だよ！', captured),
    history: [
      { role: 'user', content: 'やあ' },
      { role: 'assistant', content: 'やあ！' },
      { role: 'system', content: '混入させない' },
    ],
    onEvent: (e) => events.push(e.type),
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.route, 'chat');
  assert.equal(state.routeLabel, '雑談返答');
  assert.equal(state.result.summary, '元気だよ！');
  assert.equal(state.result.kind, 'chat');
  assert.deepEqual(state.changedFiles, []);
  assert.deepEqual(state.evidence, []);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].tools, undefined, 'ツール定義を送らない');
  const msgs = captured[0].messages;
  assert.match(msgs[0].content, /誠実さのルール/, '誠実さルールを素通し時も含める');
  assert.match(msgs[0].content, /やったふりはしない/);
  assert.equal(msgs[1].content, 'やあ', '会話履歴を含む');
  assert.equal(msgs.at(-1).content, 'こんにちは、元気？');
  assert.ok(!msgs.some((m) => m.content === '混入させない'), 'system履歴は混入させない');
  assert.deepEqual(events, ['started', 'finished']);
});

test('素通しOFF・強制workflowではワークフローに入る', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-router-'));
  try {
    for (const opts of [{ chatPassthrough: { enabled: false } }, { route: 'workflow' }]) {
      const captured = [];
      // ワークフロー側はツール呼び出しを期待する。finishで即終了させる。
      const fetchImpl = async (url, init) => {
        captured.push(JSON.parse(init.body));
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant', content: null,
                tool_calls: [{
                  id: 'c1', type: 'function',
                  function: { name: 'finish', arguments: JSON.stringify({ summary: 'x', unverified: ['全部'] }) },
                }],
              },
            }],
          }),
          text: async () => '',
        };
      };
      const state = await runTask({
        instruction: 'こんにちは',
        workspace: ws,
        llm: { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' },
        fetchImpl,
        ...opts,
      });
      assert.equal(state.route, 'workflow');
      assert.ok(captured[0].tools?.length > 0, 'ワークフローではツールを送る');
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('強制chatでは作業文でも素通しする', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'バグを直して',
    workspace: '/nonexistent',
    llm: { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' },
    fetchImpl: mockFetch('それは作業として頼んでね', captured),
    route: 'chat',
  });
  assert.equal(state.status, 'chat');
  assert.equal(captured[0].tools, undefined);
});

test('素通しのLLM失敗はfailedで、完了扱いしない', async () => {
  const state = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' },
    fetchImpl: async () => { throw new Error('接続できません'); },
  });
  assert.equal(state.status, 'failed');
  assert.match(state.result.summary, /LLM接続失敗/);
});
