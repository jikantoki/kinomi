import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTask } from '../src/agent.js';
import { TOOL_DEFS } from '../src/tools.js';

// 台本通りにツール呼び出しを返すモックLLM（fetch注入）。送られたbodyを記録する。
function mockFetch(script, captured = []) {
  let i = 0;
  return async (url, init) => {
    captured.push(JSON.parse(init.body));
    const step = script[Math.min(i++, script.length - 1)];
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `call_${i}`,
              type: 'function',
              function: { name: step.name, arguments: JSON.stringify(step.args) },
            }],
          },
        }],
      }),
    };
  };
}

function tempWs() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-cmdhist-'));
}

test('run_commandツール定義でdescriptionが必須', () => {
  const def = TOOL_DEFS.run_command.function;
  assert.ok(def.parameters.required.includes('description'));
  assert.ok(def.parameters.properties.description);
});

test('description欠落は実行せず差し戻し、付け直すと実行されて履歴に残る', async () => {
  const ws = tempWs();
  const captured = [];
  const events = [];
  try {
    const state = await runTask({
      instruction: 'バージョンを確認して',
      workspace: ws,
      llm: { baseUrl: 'http://mock/v1', apiKey: '', model: 'mock' },
      fetchImpl: mockFetch([
        { name: 'set_phase', args: { phase: 'plan', summary: 'x' } },
        { name: 'set_phase', args: { phase: 'implement', summary: 'x' } },
        // description無し: 実行されず差し戻されるはず
        { name: 'run_command', args: { command: 'node --version', purpose: 'verify' } },
        {
          name: 'run_command',
          args: { command: 'node --version', purpose: 'verify', description: 'Nodeのバージョンを確認する' },
        },
        { name: 'set_phase', args: { phase: 'verify', summary: 'x' } },
        { name: 'finish', args: { summary: '確認した', unverified: [] } },
      ], captured),
      requestApproval: async () => true,
      onEvent: (e) => events.push(e),
    });
    assert.equal(state.status, 'completed');
    // 差し戻し理由がツール結果としてLLMへ返っている
    const toolMsgs = captured.flatMap((b) => b.messages.filter((m) => m.role === 'tool'));
    assert.ok(toolMsgs.some((m) => /description.*必須/.test(m.content)
      && /実行していません/.test(m.content)));
    // 履歴: 1件目は拒否（未実行）、2件目は完了＋説明付き
    assert.equal(state.commandHistory.length, 2);
    assert.equal(state.commandHistory[0].status, 'denied');
    assert.equal(state.commandHistory[0].exitCode, null);
    assert.equal(state.commandHistory[1].status, 'done');
    assert.equal(state.commandHistory[1].description, 'Nodeのバージョンを確認する');
    assert.equal(state.commandHistory[1].exitCode, 0);
    assert.match(state.commandHistory[1].output, /v\d+\./);
    assert.ok(state.commandHistory[1].startedAt && state.commandHistory[1].finishedAt);
    // 検証証拠にも説明が残る
    assert.equal(state.evidence.length, 1);
    assert.equal(state.evidence[0].description, 'Nodeのバージョンを確認する');
    // プロンプトに説明言語とコミットメッセージ手順が含まれる
    const system = captured[0].messages[0].content;
    assert.match(system, /description は日本語で/);
    assert.match(system, /コミットメッセージは、過去のコミット履歴があれば/);
    assert.match(system, /git log --oneline -20/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('失敗・承認拒否が履歴に残り、承認リクエストに意図が渡る', async () => {
  const ws = tempWs();
  const approvals = [];
  try {
    const state = await runTask({
      instruction: 'コマンドを試して',
      workspace: ws,
      llm: { baseUrl: 'http://mock/v1', apiKey: '', model: 'mock' },
      fetchImpl: mockFetch([
        { name: 'set_phase', args: { phase: 'plan', summary: 'x' } },
        { name: 'set_phase', args: { phase: 'implement', summary: 'x' } },
        {
          name: 'run_command',
          args: {
            command: 'node -e "process.exit(3)"', purpose: 'other',
            description: '失敗するコマンドの挙動を確認する',
          },
        },
        {
          name: 'run_command',
          args: {
            command: 'node -e "console.log(1)"', purpose: 'other',
            description: '承認されないコマンドを試す',
          },
        },
        { name: 'set_phase', args: { phase: 'verify', summary: 'x' } },
        { name: 'finish', args: { summary: '試した', unverified: ['承認されなかった分'] } },
      ]),
      // 1回目だけ許可、2回目は拒否
      requestApproval: async (req) => {
        approvals.push(req);
        return approvals.length === 1;
      },
    });
    assert.equal(state.commandHistory.length, 2);
    assert.equal(state.commandHistory[0].status, 'failed');
    assert.equal(state.commandHistory[0].exitCode, 3);
    assert.equal(state.commandHistory[0].description, '失敗するコマンドの挙動を確認する');
    assert.equal(state.commandHistory[1].status, 'denied');
    assert.equal(state.commandHistory[1].exitCode, null);
    // 承認プロンプトに意図（description）が表示用に渡っている
    assert.equal(approvals.length, 2);
    assert.equal(approvals[0].description, '失敗するコマンドの挙動を確認する');
    assert.equal(approvals[1].description, '承認されないコマンドを試す');
    assert.ok(approvals[0].command.includes('process.exit(3)'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('実行中はstatus=runningでイベントが飛び、終了でdoneになる', async () => {
  const ws = tempWs();
  const commandEvents = [];
  try {
    const state = await runTask({
      instruction: '少し待って',
      workspace: ws,
      llm: { baseUrl: 'http://mock/v1', apiKey: '', model: 'mock' },
      fetchImpl: mockFetch([
        { name: 'set_phase', args: { phase: 'plan', summary: 'x' } },
        { name: 'set_phase', args: { phase: 'implement', summary: 'x' } },
        {
          name: 'run_command',
          args: {
            command: 'node -e "setTimeout(() => console.log(\'done\'), 300)"',
            purpose: 'verify',
            description: '少し待ってから完了する処理を確認する',
          },
        },
        { name: 'set_phase', args: { phase: 'verify', summary: 'x' } },
        { name: 'finish', args: { summary: '待った', unverified: [] } },
      ]),
      requestApproval: async () => true,
      onEvent: (e) => { if (e.type === 'command') commandEvents.push(e); },
    });
    assert.equal(state.status, 'completed');
    assert.deepEqual(commandEvents.map((e) => e.command.status), ['running', 'done']);
    // running時点の状態スナップショットでも実行中と分かる
    const runningState = commandEvents[0].state;
    assert.equal(runningState.commandHistory.length, 1);
    assert.equal(runningState.commandHistory[0].status, 'running');
    assert.equal(runningState.commandHistory[0].finishedAt, null);
    assert.equal(runningState.commandHistory[0].description, '少し待ってから完了する処理を確認する');
    assert.equal(state.commandHistory[0].status, 'done');
    assert.match(state.commandHistory[0].output, /done/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
