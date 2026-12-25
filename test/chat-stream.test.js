// ストリーミングチャット (POST /api/chat/stream, SSE) と生成中表示のテスト。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/server.js';
import { classifyInstruction } from '../web/router.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function startServer(options) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-chat-stream-'));
  const server = createServer({ dataDir, allowSignup: true, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    dataDir,
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function signup(base) {
  const res = await fetch(`${base}/api/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'enoki', password: 'password-123' }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).token;
}

function parseSse(text) {
  return text.split('\n\n').filter((b) => b.trim()).map((block) => {
    let event = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    return { event, data: data.length ? JSON.parse(data.join('\n')) : null };
  });
}

test('chat/stream: 未設定なら503、未認証なら401', async () => {
  const ctx = await startServer({});
  try {
    const token = await signup(ctx.base);
    const unauth = await fetch(`${ctx.base}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'こんにちは' }] }),
    });
    assert.equal(unauth.status, 401);

    const res = await fetch(`${ctx.base}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'こんにちは' }] }),
    });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.code, 'llm_not_configured');
    assert.match(json.error, /管理者タブ/);
  } finally {
    await ctx.close();
  }
});

test('chat/stream: SSEでdeltaを逐次中継し、usageを記録する', async () => {
  const calls = [];
  const llmFetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    // チャンク境界が行の途中に来ても壊れないこと
    return sseResponse([
      'data: {"model":"mock-model","choices":[{"delta":{"content":"こん"}}]}\n',
      '\ndata: {"choices":[{"delta":{"content":"にちは！"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const ctx = await startServer({
    llmForceEnabled: true,
    llmBaseUrl: 'http://llm.example/v1/',
    llmModel: 'mock-model',
    llmApiKey: 'secret-key',
    llmFetchImpl,
  });
  try {
    const token = await signup(ctx.base);
    const res = await fetch(`${ctx.base}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'こんにちは！' }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    assert.match(res.headers.get('cache-control'), /no-transform/);

    const events = parseSse(await res.text());
    assert.deepEqual(events.map((e) => e.event), ['start', 'delta', 'delta', 'done']);
    assert.equal(events[1].data.content, 'こん');
    assert.equal(events[2].data.content, 'にちは！');
    assert.equal(events[3].data.content, 'こんにちは！');
    assert.deepEqual(events[3].data.usage, {
      promptTokens: 12, completionTokens: 5, totalTokens: 17, estimated: false,
    });

    // 上流へは stream:true で、強制LLM設定の接続先・モデル・キーを使う
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://llm.example/v1/chat/completions');
    assert.equal(calls[0].init.headers.authorization, 'Bearer secret-key');
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(sent.stream, true);
    assert.equal(sent.model, 'mock-model');
    assert.equal(sent.messages[0].role, 'system'); // 対話役プロンプトが先頭に入る
    assert.equal(sent.messages.at(-1).content, 'こんにちは！');

    // トークン使用量が週次集計へ記録される
    const usageRes = await fetch(`${ctx.base}/api/me/token-usage`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const usage = await usageRes.json();
    assert.equal(usage.used.promptTokens, 12);
    assert.equal(usage.used.completionTokens, 5);
    assert.equal(usage.used.requests, 1);
  } finally {
    await ctx.close();
  }
});

test('chat/stream: usageが無い上流では推定し、上流エラーは502', async () => {
  let mode = 'no-usage';
  const llmFetchImpl = async () => {
    if (mode === 'error') {
      return new Response('model not found', { status: 404 });
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"やあ"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const ctx = await startServer({
    llmForceEnabled: true,
    llmBaseUrl: 'http://llm.example/v1',
    llmModel: 'mock-model',
    llmFetchImpl,
  });
  try {
    const token = await signup(ctx.base);
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const body = JSON.stringify({ instruction: 'やあ' });
    const res = await fetch(`${ctx.base}/api/chat/stream`, { method: 'POST', headers, body });
    assert.equal(res.status, 200);
    const events = parseSse(await res.text());
    const done = events.find((e) => e.event === 'done');
    assert.equal(done.data.content, 'やあ');
    assert.equal(done.data.usage.estimated, true);
    assert.ok(done.data.usage.totalTokens > 0);

    mode = 'error';
    const errRes = await fetch(`${ctx.base}/api/chat/stream`, { method: 'POST', headers, body });
    assert.equal(errRes.status, 502);
    assert.match((await errRes.json()).error, /LLM APIエラー 404/);
  } finally {
    await ctx.close();
  }
});

test('devices: 中継ポーリングでオンライン表示になる', async () => {
  const ctx = await startServer({});
  try {
    const token = await signup(ctx.base);
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const created = await fetch(`${ctx.base}/api/devices`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'Browser (Kinomi Remote)', role: 'operator' }),
    });
    const { device } = await created.json();

    const before = await (await fetch(`${ctx.base}/api/devices`, { headers })).json();
    assert.equal(before.devices[0].online, false);

    await fetch(`${ctx.base}/api/relay?deviceId=${device.id}&markRead=true`, { headers });
    const after = await (await fetch(`${ctx.base}/api/devices`, { headers })).json();
    assert.equal(after.devices[0].online, true);
  } finally {
    await ctx.close();
  }
});

test('web router: 雑談はchat、作業指示はworkflow（src/routerと同じ方針）', () => {
  assert.equal(classifyInstruction('こんにちは！').route, 'chat');
  assert.equal(classifyInstruction('コミットとは何ですか').route, 'chat');
  assert.equal(classifyInstruction('shutokoのビルドを通して').route, 'workflow');
  assert.equal(classifyInstruction('こんにちは', { hasAttachments: true }).route, 'workflow');
});

test('Web UI: 生成中ローディング・逐次描画・エラー再送・デバイス待ち表示', () => {
  const html = fs.readFileSync(path.join(root, 'web/app.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'web/sw.js'), 'utf8');
  // ローディング表示（ドットアニメーション＋経過秒数＋カーソル）
  assert.match(html, /\.typing-dots/);
  assert.match(html, /@keyframes typing-bounce/);
  assert.match(html, /\.stream-cursor/);
  assert.match(js, /考え中…/);
  assert.match(js, /生成中…/);
  assert.match(js, /data-elapsed/);
  // SSE受信と逐次描画
  assert.match(js, /\/api\/chat\/stream/);
  assert.match(js, /getReader\(\)/);
  assert.match(js, /streamingBubbleText/);
  assert.match(js, /classifyInstruction/);
  // エラー表示＋再送、生成停止
  assert.match(js, /data-retry-stream/);
  assert.match(js, /再送する/);
  assert.match(js, /data-stop-stream/);
  // 実行デバイス経路の状態表示
  assert.match(js, /送信済み・実行デバイス待ち（オフライン）/);
  assert.match(js, /実行デバイス受信待ち/);
  assert.match(js, /で\$\{escapeHtml\(stage\)\}…/);
  // router.js はPWAシェルにも含める
  assert.match(sw, /'\/router\.js'/);
});
