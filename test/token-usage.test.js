import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatCompletion, extractUsage, estimateTokens } from '../src/llm.js';
import { runTask, tokenWeekKey, weeklyTokenStatus, loadTokenUsage } from '../src/agent.js';
import { createRemoteClient } from '../src/remote.js';
import { loadConfig, normalizeWeeklyTokenLimit } from '../src/config.js';

const LLM = { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' };

function mockFetch({ content = '元気だよ！', usage = null } = {}) {
  return async () => ({
    ok: true,
    json: async () => ({
      model: 'mock',
      choices: [{ message: { role: 'assistant', content } }],
      ...(usage ? { usage } : {}),
    }),
    text: async () => '',
  });
}

function tmpUsageFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-token-'));
  return path.join(dir, 'token-usage.json');
}

test('usage抽出: レスポンスのusageをそのまま使う', async () => {
  const message = await chatCompletion({
    ...LLM,
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: mockFetch({ usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } }),
  });
  assert.deepEqual(message.usage, {
    promptTokens: 100, completionTokens: 25, totalTokens: 125, estimated: false,
  });
});

test('usage概算: usageが無ければ文字数から推定しestimated:true', async () => {
  const message = await chatCompletion({
    ...LLM,
    messages: [{ role: 'user', content: 'こんにちは世界' }], // 日本語7文字
    fetchImpl: mockFetch({ content: 'hello world!' }), // 英数12文字 -> 3
  });
  assert.equal(message.usage.estimated, true);
  assert.equal(message.usage.promptTokens, 7);
  assert.equal(message.usage.completionTokens, 3);
  assert.equal(message.usage.totalTokens, 10);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('あいう'), 3);
  // total_tokens欠落時は合計で補う
  assert.equal(
    extractUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } }).totalTokens, 15,
  );
});

test('集計: 雑談含む全LLM呼び出しがstateと週別ファイルに積まれる', async () => {
  const file = tmpUsageFile();
  const reported = [];
  const now = new Date('2026-12-25T03:00:00Z'); // 金曜
  const state = await runTask({
    instruction: 'こんにちは、元気？',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } }),
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    reportTokenUsage: async (u) => { reported.push(u); },
    now,
  });
  assert.equal(state.status, 'chat');
  assert.deepEqual(state.tokenUsage, {
    promptTokens: 100, completionTokens: 25, totalTokens: 125, calls: 1, estimatedCalls: 0,
  });
  const week = tokenWeekKey(now);
  assert.equal(week, '2026-12-21'); // 月曜
  assert.equal(loadTokenUsage(file).weeks[week].totalTokens, 125);
  assert.equal(state.weeklyTokenUsage.remaining, 875);
  await new Promise((r) => setImmediate(r));
  assert.equal(reported.length, 1);
  assert.equal(reported[0].totalTokens, 125);
  assert.equal(reported[0].model, 'mock');
});

test('週切り替え: 翌週は新しい週に集計され、前週分は上限に数えない', async () => {
  const file = tmpUsageFile();
  const usage = { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 };
  const first = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage }),
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    now: new Date('2026-12-27T03:00:00Z'), // 日曜（12/21週）
  });
  assert.equal(first.status, 'chat');
  // 同じ週では上限到達で拒否
  const rejected = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage }),
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    now: new Date('2026-12-27T04:00:00Z'),
  });
  assert.equal(rejected.status, 'rejected');
  // 翌週月曜からは再び開始できる
  const nextWeek = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    now: new Date('2026-12-28T03:00:00Z'), // 月曜（12/28週）
  });
  assert.equal(nextWeek.status, 'chat');
  const data = loadTokenUsage(file);
  assert.equal(data.weeks['2026-12-21'].totalTokens, 1000);
  assert.equal(data.weeks['2026-12-28'].totalTokens, 15);
});

test('上限超過拒否: 理由を明示しLLMを呼ばない。残り少なければ警告', async () => {
  const file = tmpUsageFile();
  const now = new Date('2026-12-25T03:00:00Z');
  fs.writeFileSync(file, JSON.stringify({
    weeks: { [tokenWeekKey(now)]: { promptTokens: 850, completionTokens: 0, totalTokens: 850, calls: 3, estimatedCalls: 0 } },
  }));
  // 残り150/1000 = 15% -> 警告付きで開始できる
  const warned = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage: { prompt_tokens: 200, completion_tokens: 0, total_tokens: 200 } }),
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    now,
  });
  assert.equal(warned.status, 'chat');
  assert.match(warned.tokenWarning, /上限に達しました/);

  let called = false;
  const rejected = await runTask({
    instruction: 'バグを直して',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: async () => { called = true; throw new Error('呼ばれてはいけない'); },
    weeklyTokenLimit: 1000,
    tokenUsageFile: file,
    now,
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.tokenLimitExceeded, true);
  assert.match(rejected.result.summary, /週間トークン上限/);
  assert.equal(called, false);
});

test('無限時: 上限nullなら集計ファイル無しでも素通りし、stateには集計される', async () => {
  const state = await runTask({
    instruction: 'こんにちは',
    workspace: '/nonexistent',
    llm: LLM,
    fetchImpl: mockFetch({ usage: { prompt_tokens: 999999, completion_tokens: 1, total_tokens: 1000000 } }),
    // weeklyTokenLimit未指定 = 無限
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.tokenUsage.totalTokens, 1000000);
  assert.equal(state.weeklyTokenUsage, undefined);
  const status = weeklyTokenStatus({ limit: null });
  assert.equal(status.limit, null);
  assert.equal(status.remaining, null);
  assert.equal(status.exceeded, false);
});

test('remote: reportTokenUsageはPOSTし、失敗しても例外を投げない', async () => {
  const seen = [];
  const client = createRemoteClient({
    baseUrl: 'http://localhost:9',
    token: 't',
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    },
  });
  const res = await client.reportTokenUsage({ promptTokens: 10, completionTokens: 5, model: 'mock' });
  assert.equal(res.ok, true);
  assert.match(seen[0].url, /\/api\/usage\/tokens$/);
  assert.equal(seen[0].body.totalTokens, 15);

  const failing = createRemoteClient({
    baseUrl: 'http://localhost:9',
    fetchImpl: async () => { throw new Error('down'); },
  });
  const failed = await failing.reportTokenUsage({ promptTokens: 1, completionTokens: 1 });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /接続できません/);
});

test('config: weeklyTokenLimit既定null、正の数値のみ採用', () => {
  assert.equal(normalizeWeeklyTokenLimit(null), null);
  assert.equal(normalizeWeeklyTokenLimit(undefined), null);
  assert.equal(normalizeWeeklyTokenLimit(0), null);
  assert.equal(normalizeWeeklyTokenLimit(-5), null);
  assert.equal(normalizeWeeklyTokenLimit('abc'), null);
  assert.equal(normalizeWeeklyTokenLimit(1234.9), 1234);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-config-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ weeklyTokenLimit: 50000 }));
  assert.equal(loadConfig(file).weeklyTokenLimit, 50000);
  fs.writeFileSync(file, JSON.stringify({}));
  assert.equal(loadConfig(file).weeklyTokenLimit, null);
});
