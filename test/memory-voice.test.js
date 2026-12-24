import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, looksLikeSecret } from '../src/memory.js';
import {
  createVoiceSession, createCommandStt, createCommandTts,
  approveByVoice, isStopUtterance, isDenyUtterance,
} from '../src/voice.js';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-memory-'));
  return createMemoryStore(path.join(dir, 'memory.json'));
}

test('memory: 3層のadd/listとproject必須', () => {
  const store = tmpStore();
  store.add({ layer: 'account', text: '返信は短く直接的に' });
  store.add({ layer: 'project', project: 'shutoko', text: 'エリア拡大は分割遅延読み込み前提', source: 'thread-1' });
  store.add({ layer: 'thread', text: 'このスレッドではv0.4を実装中' });
  assert.equal(store.list().length, 3);
  assert.equal(store.list({ layer: 'account' }).length, 1);
  assert.equal(store.list({ project: 'shutoko' }).length, 1);
  assert.throws(() => store.add({ layer: 'project', text: '名前なし' }), /project名/);
  assert.throws(() => store.add({ layer: 'unknown', text: 'x' }), /layer/);
});

test('memory: 日本語2gram検索とproject絞り込み（account層は共通）', () => {
  const store = tmpStore();
  store.add({ layer: 'account', text: 'リマインドは数日単位で確認する' });
  store.add({ layer: 'project', project: 'shutoko', text: '起動負荷は普通のパソコン基準にする' });
  store.add({ layer: 'project', project: 'kinomi', text: '常駐モデルは1つだけにする' });
  const hits = store.search('起動負荷の基準', { project: 'shutoko' });
  assert.ok(hits.length >= 1);
  assert.match(hits[0].text, /起動負荷/);
  // 他プロジェクトの記憶は混ざらない
  assert.ok(!store.search('常駐モデル', { project: 'shutoko' }).some((h) => h.project === 'kinomi'));
  // account層はどのprojectからでも引ける
  assert.ok(store.search('リマインド確認', { project: 'kinomi' }).some((h) => h.layer === 'account'));
});

test('memory: supersedeで来歴を残して置き換える', () => {
  const store = tmpStore();
  const old = store.add({ layer: 'project', project: 'kinomi', text: 'モデルは2つ常駐させる' });
  const next = store.supersede(old.id, { text: 'モデルは1つだけ常駐させる', source: 'thread-2' });
  assert.equal(next.supersedes, old.id);
  assert.equal(store.get(old.id).supersededBy, next.id);
  // 既定のlist/searchには古い方が出ない
  assert.equal(store.list({ project: 'kinomi' }).length, 1);
  assert.equal(store.list({ project: 'kinomi', includeSuperseded: true }).length, 2);
  assert.ok(!store.search('モデル常駐').some((h) => h.id === old.id));
});

test('memory: 秘密情報らしい文字列は保存拒否、言及だけは通る', () => {
  const store = tmpStore();
  assert.equal(looksLikeSecret('api_key: abcdef123456'), true);
  assert.equal(looksLikeSecret('Bearer abcdefgh12345678'), true);
  assert.equal(looksLikeSecret('パスワードはhunter2です'), true);
  assert.equal(looksLikeSecret('パスワードを変更した'), false);
  assert.equal(looksLikeSecret('トークンのローテーションが必要'), false);
  assert.throws(() => store.add({ text: 'token=abcdef1234567890' }), /秘密情報/);
  store.add({ text: 'パスワードのローテーションは未確認' });
  assert.equal(store.list().length, 1);
});

test('memory: remove', () => {
  const store = tmpStore();
  const item = store.add({ text: '消す記憶' });
  assert.equal(store.remove(item.id), true);
  assert.equal(store.remove(item.id), false);
  assert.equal(store.list().length, 0);
});

function fakeStt() {
  return {
    handlers: null,
    started: false,
    start(h) { this.handlers = h; this.started = true; },
    stop() { this.started = false; },
    partial(t) { this.handlers.onPartial(t); },
    final(t) { this.handlers.onFinal(t); },
  };
}

test('voice: push-to-talkで部分テキストと確定指示が流れる', () => {
  const stt = fakeStt();
  const partials = [];
  const instructions = [];
  const session = createVoiceSession({
    stt,
    onPartial: (t) => partials.push(t),
    onInstruction: (t) => instructions.push(t),
  });
  session.startTalking();
  assert.equal(session.listening, true);
  stt.partial('テストを');
  stt.final('テストを実行して');
  session.stopTalking();
  assert.equal(session.listening, false);
  assert.deepEqual(partials, ['テストを']);
  assert.deepEqual(instructions, ['テストを実行して']);
});

test('voice: 「止めて」「拒否」は即onStop、指示にはならない', () => {
  const stt = fakeStt();
  const instructions = [];
  const stops = [];
  let ttsStopped = false;
  const session = createVoiceSession({
    stt,
    tts: { speak() {}, stop() { ttsStopped = true; } },
    onInstruction: (t) => instructions.push(t),
    onStop: (t) => stops.push(t),
  });
  session.startTalking();
  stt.final('止めて');
  stt.final('拒否します');
  assert.deepEqual(stops, ['止めて', '拒否します']);
  assert.deepEqual(instructions, []);
  assert.equal(ttsStopped, true);
  assert.equal(isStopUtterance('ストップ'), true);
  assert.equal(isDenyUtterance('だめ'), true);
});

test('voice: 音声承認は常に拒否', () => {
  const result = approveByVoice('許可します');
  assert.equal(result.ok, false);
  assert.match(result.reason, /タップ/);
});

test('voice: コマンドSTT/TTSアダプタ', async () => {
  const calls = [];
  const execImpl = (command, args, _opts, cb) => {
    calls.push({ command, args });
    cb(null, '認識結果テキスト\n');
    return { stdin: { end() {} }, kill() {} };
  };
  const stt = createCommandStt({ command: 'sherpa-onnx', args: ['--file={file}'], execImpl });
  let final = null;
  stt.start({ onFinal: (t) => { final = t; } });
  const text = await stt.recognize('/tmp/voice.wav');
  assert.equal(text, '認識結果テキスト');
  assert.equal(final, '認識結果テキスト');
  assert.deepEqual(calls[0].args, ['--file=/tmp/voice.wav']);

  const tts = createCommandTts({ command: 'say', args: ['{text}'], execImpl });
  await tts.speak('完了しました');
  assert.deepEqual(calls[1].args, ['完了しました']);
});
