// コンテキスト圧縮: しきい値判定、要約置換、失敗時フォールバック、
// アーカイブ上限、設定正規化、エージェント自動圧縮をモックLLMで検証する。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeContextSettings, contextUsage, shouldAutoCompact,
  splitForCompaction, compactMessages, appendContextArchive,
  loadContextArchive, formatCompactionReport,
} from '../src/context.js';
import { runTask } from '../src/agent.js';

const long = (n) => 'あ'.repeat(n);
function history(count = 12, chars = 800) {
  const messages = [
    { role: 'system', content: 'システム指示' },
    { role: 'user', content: 'タスク: 対象は src/agent.js、pushは禁止' },
  ];
  for (let i = 0; i < count; i += 1) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', content: `履歴${i} ${long(chars)}` });
  }
  return messages;
}

test('設定正規化: 既定値と範囲外の丸め、無効化', () => {
  const d = normalizeContextSettings();
  assert.equal(d.enabled, true);
  assert.equal(d.limitTokens, 32768);
  assert.equal(d.thresholdPercent, 75);
  const c = normalizeContextSettings({ enabled: false, limitTokens: 10, thresholdPercent: 500 });
  assert.equal(c.enabled, false);
  assert.equal(c.limitTokens, 1024);
  assert.equal(c.thresholdPercent, 100);
});

test('使用量計算としきい値判定', () => {
  const settings = { limitTokens: 2000, thresholdPercent: 50 };
  const small = contextUsage([{ role: 'user', content: '短い' }], settings);
  assert.equal(small.overThreshold, false);
  assert.ok(small.percent < 50);
  const big = history(6, 400);
  const usage = contextUsage(big, settings);
  assert.ok(usage.usedTokens >= usage.thresholdTokens);
  assert.equal(shouldAutoCompact(big, settings), true);
  assert.equal(shouldAutoCompact(big, { ...settings, enabled: false }), false);
});

test('分割: system・最初の指示・直近が保持され、tool結果が孤立しない', () => {
  const messages = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '結果' },
    { role: 'user', content: '直近1' },
    { role: 'assistant', content: '直近2' },
  ];
  const { head, target, recent } = splitForCompaction(messages, { keepRecent: 3 });
  assert.equal(head.length, 2);
  assert.equal(target.length, 0);
  assert.equal(recent[0].role, 'assistant');
  assert.equal(recent[1].role, 'tool');
});

test('要約置換: 直近保持、件数と前後トークン、アーカイブ保存', async () => {
  const messages = history(12, 800);
  const result = await compactMessages({
    messages,
    settings: { limitTokens: 2000, thresholdPercent: 50, keepRecent: 4 },
    summarize: async (target) => `決定事項: push禁止。未完了: ${target.length}件分の作業。対象: src/agent.js`,
  });
  assert.equal(result.compacted, true);
  assert.equal(result.report.method, 'summary');
  assert.equal(result.report.summarizedCount, 8);
  assert.ok(result.report.afterTokens < result.report.beforeTokens);
  assert.equal(result.messages[0].role, 'system');
  assert.match(result.messages[2].content, /コンテキスト圧縮/);
  assert.match(result.messages[2].content, /push禁止/);
  // 直近4件は原文のまま
  assert.deepEqual(result.messages.slice(-4), messages.slice(-4));
  assert.equal(result.archiveEntry.messages.length, 8);
  assert.match(formatCompactionReport(result.report), /8件を置き換え/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-context-'));
  const file = path.join(dir, 'archive.json');
  appendContextArchive(file, result.archiveEntry, { archiveMaxEntries: 20 });
  const loaded = loadContextArchive(file);
  assert.equal(loaded.entries.length, 1);
  assert.equal(loaded.entries[0].summarizedCount, 8);
});

test('しきい値未満では自動圧縮しない。forceでは圧縮する', async () => {
  const messages = history(8, 100);
  const settings = { limitTokens: 100000, thresholdPercent: 75, keepRecent: 2 };
  const auto = await compactMessages({ messages, settings, summarize: async () => '要約' });
  assert.equal(auto.compacted, false);
  assert.equal(auto.messages, messages);
  const manual = await compactMessages({ messages, settings, force: true, summarize: async () => '要約' });
  assert.equal(manual.compacted, true);
});

test('要約失敗時: 履歴構造を壊さず切り詰めで代替し、失敗を報告する', async () => {
  const messages = history(10, 2000);
  const result = await compactMessages({
    messages,
    settings: { limitTokens: 2000, thresholdPercent: 50, keepRecent: 2 },
    summarize: async () => { throw new Error('LLM接続失敗'); },
  });
  assert.equal(result.compacted, true);
  assert.equal(result.report.method, 'truncate-fallback');
  assert.match(result.report.error, /LLM接続失敗/);
  assert.equal(result.messages.length, messages.length);
  assert.ok(result.report.afterTokens < result.report.beforeTokens);
  assert.deepEqual(result.messages.slice(-2), messages.slice(-2));
  assert.match(formatCompactionReport(result.report), /切り詰めで代替/);
});

test('アーカイブ上限: 件数と文字数で古い分が落ちる', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-context-'));
  const file = path.join(dir, 'archive.json');
  for (let i = 0; i < 5; i += 1) {
    appendContextArchive(file, {
      id: String(i), at: new Date().toISOString(), method: 'summary',
      summarizedCount: 1, summary: long(1000),
      messages: [{ role: 'user', content: long(1000) }],
    }, { archiveMaxEntries: 3, archiveMaxChars: 100000 });
  }
  const loaded = loadContextArchive(file);
  assert.equal(loaded.entries.length, 3);
  assert.equal(loaded.entries[0].id, '4');
});

test('エージェント自動圧縮: 雑談履歴がしきい値を超えたら要約して送信する', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-context-'));
  const archiveFile = path.join(dir, 'archive.json');
  const sent = [];
  let call = 0;
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body.messages);
    call += 1;
    const content = call === 1
      ? '決定事項: 圧縮テスト。未完了: 返答。制約: push禁止'
      : '圧縮後の返答です';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }),
    };
  };
  const past = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `履歴${i} ${long(600)}`,
  }));
  const events = [];
  const state = await runTask({
    instruction: '続きを教えて',
    workspace: dir,
    llm: { baseUrl: 'http://localhost:9/v1', apiKey: '', model: 'mock' },
    fetchImpl,
    route: 'chat',
    history: past,
    contextSettings: { limitTokens: 2000, thresholdPercent: 50, keepRecent: 2 },
    contextArchiveFile: archiveFile,
    onEvent: (e) => events.push(e),
  });
  assert.equal(state.status, 'chat');
  assert.equal(state.result.summary, '圧縮後の返答です');
  assert.equal(state.contextCompactions.length, 1);
  assert.ok(events.some((e) => e.type === 'context-compacted'));
  // 2回目（本送信）には要約が含まれ、古い履歴全文は含まれない
  const mainSend = sent[1].map((m) => m.content || '').join('\n');
  assert.match(mainSend, /コンテキスト圧縮/);
  assert.doesNotMatch(mainSend, /履歴0 /);
  assert.equal(loadContextArchive(archiveFile).entries.length, 1);
});
