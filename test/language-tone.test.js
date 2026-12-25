import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeJapaneseTone, japaneseToneName, japaneseToneInstruction, languageInstruction,
} from '../src/language.js';
import { loadConfig, DEFAULT_CONFIG } from '../src/config.js';
import { runTask } from '../src/agent.js';
import { createServer } from '../server/server.js';

test('normalizeJapaneseTone: 既定は敬語、未知値は敬語に倒す', () => {
  assert.equal(normalizeJapaneseTone('keigo'), 'keigo');
  assert.equal(normalizeJapaneseTone('tame'), 'tame');
  assert.equal(normalizeJapaneseTone('kansai'), 'kansai');
  assert.equal(normalizeJapaneseTone('関西弁'), 'kansai');
  assert.equal(normalizeJapaneseTone('タメ口'), 'tame');
  assert.equal(normalizeJapaneseTone(undefined), 'keigo');
  assert.equal(normalizeJapaneseTone(''), 'keigo');
  assert.equal(normalizeJapaneseTone('osaka'), 'keigo');
  assert.equal(normalizeJapaneseTone(123), 'keigo');
  assert.equal(japaneseToneName('kansai'), '関西弁');
});

test('口調指示は日本語のときだけ付き、他言語では付かない', () => {
  assert.match(japaneseToneInstruction('ja', 'kansai'), /関西弁/);
  assert.match(japaneseToneInstruction('ja', 'tame'), /タメ口/);
  assert.match(japaneseToneInstruction('ja', 'keigo'), /敬語/);
  assert.equal(japaneseToneInstruction('en', 'kansai'), '');
  assert.equal(japaneseToneInstruction('auto', 'kansai'), '');
  assert.match(languageInstruction('ja', 'kansai'), /口調は関西弁/);
  assert.doesNotMatch(languageInstruction('en', 'kansai'), /関西弁/);
  assert.equal(languageInstruction('auto', 'kansai'), '');
});

test('config: japaneseTone の既定と正規化', () => {
  assert.equal(DEFAULT_CONFIG.japaneseTone, 'keigo');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-tone-config-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ language: 'ja', japaneseTone: 'kansai' }));
    assert.equal(loadConfig(file).japaneseTone, 'kansai');
    fs.writeFileSync(file, JSON.stringify({ japaneseTone: 'invalid' }));
    assert.equal(loadConfig(file).japaneseTone, 'keigo');
    fs.writeFileSync(file, JSON.stringify({}));
    assert.equal(loadConfig(file).japaneseTone, 'keigo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('E2E雑談: 関西弁指定がプロンプトと翻訳依頼に反映される', async () => {
  const captured = [];
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'ja',
    japaneseTone: 'kansai',
    fetchImpl: mockFetchSequence([
      'I am doing great, thank you for asking! How can I help you today?',
      '元気やで、聞いてくれてありがとう！今日は何手伝おうか？',
    ], captured),
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.japaneseTone, 'kansai');
  assert.match(captured[0].messages[0].content, /口調は関西弁/, '雑談プロンプトに口調指示');
  assert.match(captured[1].messages[0].content, /口調は関西弁/, '翻訳依頼にも口調指示');
});

test('E2Eワークフロー: 回答は口調付き、コメント/コミットは標準日本語の指示', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-tone-'));
  try {
    const captured = [];
    const state = await runTask({
      instruction: 'このエラーログを見て直して: TypeError: cannot read property of undefined',
      workspace: ws,
      llm: LLM,
      language: 'ja',
      japaneseTone: 'tame',
      route: 'workflow',
      fetchImpl: mockFetchSequence([
        JSON.stringify({ tool: 'set_phase', args: { phase: 'plan', summary: '調査完了' } }),
        JSON.stringify({ tool: 'set_phase', args: { phase: 'implement', summary: '計画完了' } }),
        JSON.stringify({ tool: 'set_phase', args: { phase: 'verify', summary: '実装完了' } }),
        JSON.stringify({
          tool: 'finish',
          args: { summary: '直したよ。nullチェックを入れた。', unverified: ['実機確認'] },
        }),
      ], captured),
    });
    assert.equal(state.japaneseTone, 'tame');
    const prompt = captured[0].messages[0].content;
    assert.match(prompt, /口調はタメ口/, '回答の口調指示');
    assert.match(prompt, /description の口調も回答と同じ/, 'コマンド説明/意図にも口調');
    assert.match(prompt, /承認プロンプトにも表示される/, '承認表示への言及');
    assert.match(
      prompt,
      /コード内のコメント・ドキュメントコメントは純粋な標準日本語で書く。回答の口調設定（敬語\/タメ口\/関西弁）に関わらず、関西弁やタメ口にしない/,
      'コメントは標準日本語',
    );
    assert.match(
      prompt,
      /コミットメッセージは、過去のコミット履歴があればその記載方法.*履歴が無ければ純粋な標準日本語（敬語\/タメ口\/関西弁などの口調は付けない）で作成する。日本語で書く場合も口調設定に関わらず標準日本語にし、関西弁やタメ口にしない/,
      'コミットメッセージは履歴優先・無ければ標準日本語',
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('他言語指定では口調指示がプロンプトに入らない', async () => {
  const captured = [];
  await runTask({
    instruction: 'Hello, how are you?',
    workspace: '/nonexistent',
    llm: LLM,
    language: 'en',
    japaneseTone: 'kansai',
    fetchImpl: mockFetchSequence(['I am doing great, thank you for asking!'], captured),
  });
  assert.doesNotMatch(captured[0].messages[0].content, /関西弁/);
});

// ---- サーバーAPI: GET/PUT /api/me/language の japaneseTone ----

let server;
let base;
let dataDir;
let userAToken;
let userBToken;

async function api(method, pathname, { token, body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-tone-test-'));
  server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const a = await api('POST', '/api/signup', {
    body: { username: 'tone-a', password: 'password-123' },
  });
  userAToken = a.json.token;
  const b = await api('POST', '/api/signup', {
    body: { username: 'tone-b', password: 'password-123' },
  });
  userBToken = b.json.token;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('API: 既定は language=ja / japaneseTone=keigo、未認証は401', async () => {
  const res = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(res.status, 200);
  assert.equal(res.json.language, 'ja');
  assert.equal(res.json.japaneseTone, 'keigo');
  assert.equal((await api('GET', '/api/me/language')).status, 401);
});

test('API: 口調の保存・取得と、言語のみPUTの後方互換', async () => {
  for (const japaneseTone of ['tame', 'kansai', 'keigo']) {
    const put = await api('PUT', '/api/me/language', {
      token: userAToken, body: { language: 'ja', japaneseTone },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.language, 'ja');
    assert.equal(put.json.japaneseTone, japaneseTone);
  }
  // 口調のみのPUT: 言語は維持される
  await api('PUT', '/api/me/language', { token: userAToken, body: { language: 'en' } });
  const toneOnly = await api('PUT', '/api/me/language', {
    token: userAToken, body: { japaneseTone: 'kansai' },
  });
  assert.equal(toneOnly.status, 200);
  assert.equal(toneOnly.json.language, 'en');
  assert.equal(toneOnly.json.japaneseTone, 'kansai');
  // 言語のみのPUT（従来形式）: 口調は維持される
  const langOnly = await api('PUT', '/api/me/language', {
    token: userAToken, body: { language: 'ja' },
  });
  assert.equal(langOnly.status, 200);
  assert.equal(langOnly.json.language, 'ja');
  assert.equal(langOnly.json.japaneseTone, 'kansai');
});

test('API: 不正な口調は400で保存値が変わらない', async () => {
  await api('PUT', '/api/me/language', {
    token: userAToken, body: { language: 'ja', japaneseTone: 'tame' },
  });
  for (const body of [
    { japaneseTone: 'osaka' },
    { japaneseTone: '' },
    { japaneseTone: 123 },
    { language: 'ja', japaneseTone: 'polite' },
    {},
    null,
  ]) {
    const res = await api('PUT', '/api/me/language', { token: userAToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const get = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(get.json.language, 'ja');
  assert.equal(get.json.japaneseTone, 'tame');
});

test('API: ユーザー分離', async () => {
  await api('PUT', '/api/me/language', {
    token: userAToken, body: { language: 'ja', japaneseTone: 'kansai' },
  });
  const b = await api('GET', '/api/me/language', { token: userBToken });
  assert.equal(b.json.language, 'ja');
  assert.equal(b.json.japaneseTone, 'keigo');

  await api('PUT', '/api/me/language', {
    token: userBToken, body: { japaneseTone: 'tame' },
  });
  const a = await api('GET', '/api/me/language', { token: userAToken });
  assert.equal(a.json.japaneseTone, 'kansai');
});
