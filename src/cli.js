#!/usr/bin/env node
// Kinomi CLI: ヘッドレス実行と動作確認用
// 例: node src/cli.js "バグを直して" --workspace ./myrepo --model qwen3-coder --base-url http://localhost:11434/v1
import readline from 'node:readline';
import { loadConfig, saveTask } from './config.js';
import { runTask } from './agent.js';

function parseArgs(argv) {
  const opts = { instruction: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--workspace') opts.workspace = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--base-url') opts.baseUrl = argv[++i];
    else if (a === '--api-key') opts.apiKey = argv[++i];
    else if (a === '--max-steps') opts.maxSteps = Number(argv[++i]);
    else if (a === '--yes') opts.yes = true;
    else opts.instruction.push(a);
  }
  opts.instruction = opts.instruction.join(' ');
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const config = loadConfig();
const workspace = opts.workspace || config.workspace || process.cwd();
const llm = {
  baseUrl: opts.baseUrl || config.llm.baseUrl,
  apiKey: opts.apiKey || config.llm.apiKey,
  model: opts.model || config.llm.model,
};
if (!opts.instruction) {
  console.error('使い方: node src/cli.js "タスク内容" [--workspace DIR] [--model NAME] [--base-url URL]');
  process.exit(1);
}
if (!llm.model) {
  console.error('モデル名が必要です（--model か設定ファイル）');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
async function requestApproval({ command, reasons }) {
  if (opts.yes) return true;
  const answer = await new Promise((resolve) => {
    rl.question(`\n承認が必要です: ${command}\n理由: ${reasons.join(' / ')}\n許可しますか？ [y/N] `, resolve);
  });
  return /^y(es)?$/i.test(answer.trim());
}

const state = await runTask({
  instruction: opts.instruction,
  workspace,
  llm,
  permissionSettings: config.permissions,
  requestApproval,
  approvalTimeoutMs: config.approvalTimeoutMs,
  maxSteps: opts.maxSteps || config.maxSteps,
  onEvent: (e) => {
    if (e.type === 'phase') console.log(`\n== フェーズ: ${e.phase} == ${e.summary || ''}`);
    else if (e.type === 'tool') console.log(`[${e.ok ? 'ok' : 'ng'}] ${e.name}`);
    else if (e.type === 'stagnation') console.log('[停滞検出] やり方の変更を促しました');
  },
});
rl.close();
saveTask(state);
console.log(`\n状態: ${state.status}`);
console.log(`要約: ${state.result?.summary || ''}`);
if (state.changedFiles.length) console.log(`変更ファイル: ${state.changedFiles.join(', ')}`);
for (const ev of state.evidence) console.log(`検証: ${ev.command} -> exit ${ev.exitCode}`);
for (const u of state.result?.unverified || []) console.log(`未確認: ${u}`);
process.exit(state.status === 'completed' ? 0 : 2);
