#!/usr/bin/env node
// Kinomi CLI: ヘッドレス実行と動作確認用
// 例: node src/cli.js "バグを直して" --workspace ./myrepo --model qwen3-coder --base-url http://localhost:11434/v1
import readline from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, saveTask, configPath } from './config.js';
import { createTaskQueue, isWithinWindow } from './queue.js';
import { buildHandoverReport, summarizeQueueRun } from './report.js';
import { fireWebhooks } from './webhook.js';
import { getDiff } from './git.js';
import { reviewDiff, formatReview } from './review.js';
import { connectGoogle, googleDigest, startGoogleWatch, isGoogleConnected, googleWorkspace } from './google-service.js';
import { exec } from 'node:child_process';
import { runTask } from './agent.js';
import { createKeepAwake, normalizeKeepAwake } from './keepawake.js';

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
    else if (a === '--alarm') opts.alarm = true;
    else if (a === '--no-alarm') opts.alarm = false;
    else if (a === '--alarm-max-volume') opts.alarmMaxVolume = true;
    else if (a === '--no-alarm-max-volume') opts.alarmMaxVolume = false;
    else if (a === '--alarm-seconds') opts.alarmSeconds = Number(argv[++i]);
    else if (a === '--keep-awake') opts.keepAwake = true;
    else if (a === '--no-keep-awake') opts.keepAwake = false;
    else if (a === '--keep-awake-display') opts.keepAwakeDisplay = true;
    else if (a === '--no-keep-awake-display') opts.keepAwakeDisplay = false;
    else if (a === '--workspace-google' || a === '--workspace-scope') opts.googleWorkspace = true;
    else if (a === '--chat') opts.route = 'chat';
    else if (a === '--workflow') opts.route = 'workflow';
    else if (a === '--no-chat') opts.noChat = true;
    else if (a === '--office') opts.office = true;
    else if (a === '--pdf') opts.pdf = true;
    else if (a === '--out') opts.out = argv[++i];
    else opts.instruction.push(a);
  }
  opts.instruction = opts.instruction.join(' ');
  return opts;
}

const argv = process.argv.slice(2);
const subcommand = ['queue-add', 'queue-list', 'queue-run', 'review', 'google-auth', 'google-check', 'google-watch', 'google-drive-list', 'google-download', 'google-sheet-read'].includes(argv[0]) ? argv.shift() : null;
if (subcommand === 'google-auth') { const i = argv.indexOf('--workspace'); if (i >= 0) argv[i] = '--workspace-scope'; }
const opts = parseArgs(argv);
const config = loadConfig();
const queueFile = path.join(path.dirname(configPath()), 'queue.json');
config.alarm = { enabled: true, seconds: 15, maxVolume: true, ...(config.alarm || {}) };
if (opts.alarm !== undefined) config.alarm.enabled = opts.alarm;
if (opts.alarmMaxVolume !== undefined) config.alarm.maxVolume = opts.alarmMaxVolume;
if (opts.alarmSeconds) config.alarm.seconds = opts.alarmSeconds;
config.keepAwake = normalizeKeepAwake(config.keepAwake);
if (opts.keepAwake !== undefined) config.keepAwake.enabled = opts.keepAwake;
if (opts.keepAwakeDisplay !== undefined) config.keepAwake.preventDisplaySleep = opts.keepAwakeDisplay;

// CLIプロセスはタスク実行のためだけに存在するので、enabled なら実行中ずっと回避する
// （onlyDuringTask の区別はElectron常駐時のみ意味を持つ）。失敗してもタスクは止めない。
function startKeepAwakeForRun() {
  if (!config.keepAwake.enabled) return null;
  const ka = createKeepAwake({ preventDisplaySleep: config.keepAwake.preventDisplaySleep });
  const result = ka.start();
  if (result.ok) {
    console.log(`スリープ回避: 有効（${result.method}${config.keepAwake.preventDisplaySleep ? '、画面オフも防止' : '、画面は消えます'}）`);
  } else {
    console.log(`スリープ回避: 有効化できませんでした（${result.reason}）。タスクは続行します`);
  }
  return ka;
}

if (subcommand === 'queue-add') {
  if (!opts.instruction) { console.error('使い方: node src/cli.js queue-add "タスク内容" [--workspace DIR]'); process.exit(1); }
  const q = createTaskQueue(queueFile);
  const item = q.enqueue({ instruction: opts.instruction, workspace: opts.workspace || config.workspace || process.cwd() });
  console.log(`キューに追加: ${item.id} ${item.instruction}`);
  process.exit(0);
}
if (subcommand === 'queue-list') {
  const q = createTaskQueue(queueFile);
  for (const t of q.list()) console.log(`${t.status}\t${t.id}\t${t.instruction}`);
  process.exit(0);
}
const workspace = opts.workspace || config.workspace || process.cwd();
const llm = {
  baseUrl: opts.baseUrl || config.llm.baseUrl,
  apiKey: opts.apiKey || config.llm.apiKey,
  model: opts.model || config.llm.model,
};
if (!opts.instruction && subcommand !== 'queue-run' && subcommand !== 'review' && !subcommand?.startsWith('google-')) {
  console.error('使い方: node src/cli.js "タスク内容" [--workspace DIR] [--model NAME] [--base-url URL]');
  console.error('       node src/cli.js queue-add "タスク内容" / queue-list / queue-run [--yes]');
  process.exit(1);
}
if (!llm.model && !subcommand?.startsWith('google-')) {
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

const configDir = path.dirname(configPath());
if (subcommand === 'google-auth') {
  const openUrl = (url) => {
    console.log(`ブラウザで開いてください:\n${url}`);
    const cmd = process.platform === 'win32' ? `start "" "${url}"`
      : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd);
  };
  await connectGoogle({ config, configDir, openUrl, workspace: opts.googleWorkspace });
  console.log('Google連携完了');
  process.exit(0);
}
if (subcommand === 'google-check') {
  console.log(await googleDigest({ config, configDir }));
  process.exit(0);
}
if (subcommand === 'google-watch') {
  if (!isGoogleConnected(configDir)) { console.error('Google未連携です。先に google-auth を実行してください'); process.exit(1); }
  console.log(`Google定期確認を開始（${config.google.intervalMinutes}分ごと）。Ctrl+Cで終了`);
  startGoogleWatch({
    config, configDir,
    onEvent: async (e) => {
      console.log(`[${e.type}]`, JSON.stringify(e.items || e.error?.message || '').slice(0, 300));
      if (config.webhooks.length && e.type !== 'error') {
        await fireWebhooks(config.webhooks, e.type, { summary: JSON.stringify(e.items).slice(0, 500) },
          { settings: config.webhookPermissions }).catch(() => {});
      }
    },
  });
  await new Promise(() => {});
}
if (subcommand === 'google-drive-list') {
  const ws = await googleWorkspace({ config, configDir });
  const files = opts.instruction ? await ws.searchFiles({ name: opts.instruction }) : await ws.listFiles({});
  for (const f of files) console.log(`${f.id}\t${f.mimeType}\t${f.name}`);
  process.exit(0);
}
if (subcommand === 'google-download') {
  const fileId = opts.instruction.split(' ')[0];
  if (!fileId) { console.error('使い方: google-download <fileId> [--office|--pdf] [--out path]'); process.exit(1); }
  const ws = await googleWorkspace({ config, configDir });
  let data, fileName;
  if (opts.office || opts.pdf) {
    ({ data, fileName } = await ws.exportAsOffice({ id: fileId, format: opts.pdf ? 'pdf' : undefined }));
  } else {
    const meta = await ws.getFile({ id: fileId });
    data = await ws.downloadFile({ id: fileId }); fileName = meta.name;
  }
  const out = opts.out || fileName;
  fs.writeFileSync(out, data);
  console.log(`保存: ${out} (${data.length} bytes)`);
  process.exit(0);
}
if (subcommand === 'google-sheet-read') {
  const [id, range] = opts.instruction.split(' ');
  if (!id || !range) { console.error('使い方: google-sheet-read <id> <range>'); process.exit(1); }
  const ws = await googleWorkspace({ config, configDir });
  for (const row of await ws.readValues({ id, range })) console.log(row.join('\t'));
  process.exit(0);
}
if (subcommand === 'review') {
  const diff = await getDiff(workspace);
  if (!diff.trim()) { console.log('diffがありません'); process.exit(0); }
  const result = await reviewDiff({ diff, llm: llm.model ? llm : null });
  console.log(formatReview(result));
  process.exit(result.findings?.some((f) => f.severity === 'high') ? 2 : 0);
}
if (subcommand === 'queue-run') {
  const keepAwake = startKeepAwakeForRun();
  const q = createTaskQueue(queueFile);
  q.recover();
  const window = { start: process.env.KINOMI_NIGHT_START || '23:00', end: process.env.KINOMI_NIGHT_END || '07:00' };
  const doneStates = [];
  const result = await q.runQueue({
    shouldStop: () => !isWithinWindow(new Date(), window),
    onEvent: (e) => console.log(`[${e.type}] ${e.task?.instruction || ''}`),
    execute: async (task) => {
      const st = await runTask({
        instruction: task.instruction,
        workspace: task.workspace || workspace,
        llm,
        maxSteps: opts.maxSteps || config.maxSteps,
        permissionSettings: config.permissions,
        approvalTimeoutMs: config.approvalTimeoutMs,
        requestApproval,
        webhooks: config.webhooks,
        webhookPermissions: config.webhookPermissions,
    alarm: config.alarm,
        route: 'workflow',
        onEvent: (e) => { if (e.type === 'tool') console.log(`  [${e.state.phase}] ${e.tool}`); },
      });
      saveTask(st);
      doneStates.push(st);
      if (st.status === 'failed' || st.status === 'exhausted') throw new Error(st.result?.summary || st.status);
      return st;
    },
  });
  const report = buildHandoverReport(doneStates);
  const reportFile = path.join(path.dirname(configPath()), `handover-${new Date().toISOString().slice(0, 10)}.md`);
  fs.writeFileSync(reportFile, report);
  const summary = summarizeQueueRun(doneStates);
  keepAwake?.stop();
  console.log(summary.line);
  console.log(`切り上げ報告: ${reportFile}`);
  if (config.webhooks.length) {
    await fireWebhooks(config.webhooks, 'queue.completed', { summary: summary.line },
      { settings: config.webhookPermissions }).catch(() => {});
  }
  process.exit(result.failed ? 2 : 0);
}

const keepAwake = startKeepAwakeForRun();
let state;
try {
  state = await runTask({
  instruction: opts.instruction,
  workspace,
  llm,
  permissionSettings: config.permissions,
  requestApproval,
  approvalTimeoutMs: config.approvalTimeoutMs,
  maxSteps: opts.maxSteps || config.maxSteps,
  chatPassthrough: opts.noChat ? { enabled: false } : config.chatPassthrough,
  route: opts.route || null,
  onEvent: (e) => {
    if (e.type === 'phase') console.log(`\n== フェーズ: ${e.phase} == ${e.summary || ''}`);
    else if (e.type === 'tool') console.log(`[${e.ok ? 'ok' : 'ng'}] ${e.name}`);
    else if (e.type === 'stagnation') console.log('[停滞検出] やり方の変更を促しました');
  },
  });
} finally {
  keepAwake?.stop();
}
rl.close();
saveTask(state);
console.log(`\n状態: ${state.status}`);
console.log(`要約: ${state.result?.summary || ''}`);
if (state.changedFiles.length) console.log(`変更ファイル: ${state.changedFiles.join(', ')}`);
for (const ev of state.evidence) console.log(`検証: ${ev.command} -> exit ${ev.exitCode}`);
for (const u of state.result?.unverified || []) console.log(`未確認: ${u}`);
process.exit(state.status === 'completed' || state.status === 'chat' ? 0 : 2);
