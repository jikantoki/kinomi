import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runTask } from '../src/agent.js';
import { resolveInWorkspace } from '../src/tools.js';

// 台本通りにツール呼び出しを返すモックLLM（OpenAI互換）
function mockLlm(script) {
  let i = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const step = script[Math.min(i++, script.length - 1)];
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({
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
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

test('ワークスペース外パスは拒否', () => {
  assert.throws(() => resolveInWorkspace('/tmp/ws', '../secret.txt'));
  assert.equal(resolveInWorkspace('/tmp/ws', 'a/b.txt'), path.resolve('/tmp/ws/a/b.txt'));
});

test('E2E: 調査→計画→実装→検証→納品', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-test-'));
  fs.writeFileSync(path.join(ws, 'calc.js'), 'export function add(a, b) {\n  return a - b;\n}\n');
  fs.writeFileSync(path.join(ws, 'check.mjs'),
    "import { add } from './calc.js';\nif (add(2, 3) !== 5) { console.error('NG'); process.exit(1); }\nconsole.log('OK');\n");

  const { server, baseUrl } = await mockLlm([
    { name: 'list_files', args: {} },
    { name: 'read_file', args: { path: 'calc.js' } },
    { name: 'set_phase', args: { phase: 'plan', summary: 'addが引き算になっている' } },
    { name: 'set_phase', args: { phase: 'implement', summary: 'return a + b に直す' } },
    { name: 'apply_patch', args: { path: 'calc.js', oldText: 'return a - b;', newText: 'return a + b;' } },
    { name: 'set_phase', args: { phase: 'verify', summary: 'check.mjsで検証' } },
    { name: 'run_command', args: { command: 'node check.mjs', purpose: 'verify', description: 'check.mjsで検証する' } },
    { name: 'finish', args: { summary: 'addを足し算に修正し、検証OK', unverified: [] } },
  ]);

  try {
    const state = await runTask({
      instruction: 'add関数のバグを直して',
      workspace: ws,
      llm: { baseUrl, apiKey: '', model: 'mock' },
      requestApproval: async () => true,
    });
    assert.equal(state.status, 'completed');
    assert.deepEqual(state.changedFiles, ['calc.js']);
    assert.equal(state.evidence.length, 1);
    assert.equal(state.evidence[0].ok, true);
    assert.match(fs.readFileSync(path.join(ws, 'calc.js'), 'utf8'), /return a \+ b;/);
  } finally {
    server.close(); server.closeAllConnections?.();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('調査フェーズでは編集ツールが使えない', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-test-'));
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n');
  const { server, baseUrl } = await mockLlm([
    { name: 'apply_patch', args: { path: 'a.txt', oldText: 'hello', newText: 'bye' } },
    { name: 'set_phase', args: { phase: 'plan', summary: 'x' } },
    { name: 'set_phase', args: { phase: 'implement', summary: 'x' } },
    { name: 'set_phase', args: { phase: 'verify', summary: 'x' } },
    { name: 'finish', args: { summary: '何もしていない', unverified: ['全部未確認'] } },
  ]);
  try {
    const state = await runTask({
      instruction: 'テスト',
      workspace: ws,
      llm: { baseUrl, apiKey: '', model: 'mock' },
      requestApproval: async () => true,
    });
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'hello\n');
    assert.equal(state.status, 'completed-unverified');
  } finally {
    server.close(); server.closeAllConnections?.();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('承認拒否でコマンドは実行されない', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-test-'));
  const { server, baseUrl } = await mockLlm([
    { name: 'set_phase', args: { phase: 'plan', summary: 'x' } },
    { name: 'set_phase', args: { phase: 'implement', summary: 'x' } },
    { name: 'run_command', args: { command: 'node -e "require(\'fs\').writeFileSync(\'pwned.txt\',\'x\')"', purpose: 'other' } },
    { name: 'set_phase', args: { phase: 'verify', summary: 'x' } },
    { name: 'finish', args: { summary: '承認されなかった', unverified: ['コマンド未実行'] } },
  ]);
  try {
    const state = await runTask({
      instruction: 'テスト',
      workspace: ws,
      llm: { baseUrl, apiKey: '', model: 'mock' },
      requestApproval: async () => false,
    });
    assert.equal(fs.existsSync(path.join(ws, 'pwned.txt')), false);
    assert.equal(state.status, 'completed-unverified');
  } finally {
    server.close(); server.closeAllConnections?.();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
