#!/usr/bin/env node
// Kinomi CLI: ヘッドレス実行と動作確認用
// 例: node src/cli.js "バグを直して" --workspace ./myrepo --model qwen3-coder --base-url http://localhost:11434/v1
import readline from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';
import {
  loadConfig, saveTask, loadTasks, configPath, contextArchivePath, forcedLlmCachePath,
} from './config.js';
import { activeServer } from './servers.js';
import {
  resolveEffectiveLlm, readForcedLlmCache, writeForcedLlmCache,
} from './forced-llm.js';
import {
  contextUsage, compactMessages, appendContextArchive, formatCompactionReport,
} from './context.js';
import { createTaskQueue, isWithinWindow } from './queue.js';
import { buildHandoverReport, summarizeQueueRun } from './report.js';
import { fireWebhooks } from './webhook.js';
import { getDiff } from './git.js';
import { reviewDiff, formatReview } from './review.js';
import { connectGoogle, googleDigest, startGoogleWatch, isGoogleConnected, googleWorkspace } from './google-service.js';
import { exec } from 'node:child_process';
import { runTask } from './agent.js';
import { createKeepAwake, normalizeKeepAwake } from './keepawake.js';
import { createSchedulerStore, describeSchedule } from './scheduler.js';
import { createReminderStore, parseReminderText } from './reminders.js';
import { notify } from './notify.js';
import { createMacroStore, runMacro } from './macro.js';
import { normalizeLanguage, SUPPORTED_LANGUAGES } from './language.js';
import { currentPlatform, formatPlatform } from './platform.js';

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
    else if (a === '--lang') opts.lang = argv[++i];
    else if (a === '--platform-info') opts.platformInfo = true;
    else if (a === '--cron') opts.cron = argv[++i];
    else if (a === '--at') opts.at = argv[++i];
    else if (a === '--daily') opts.daily = argv[++i];
    else if (a === '--weekly') opts.weekly = argv[++i];
    else if (a === '--time') opts.time = argv[++i];
    else if (a === '--task') opts.task = argv[++i];
    else if (a === '--macro') opts.macro = argv[++i];
    else if (a === '--reminder') opts.reminder = argv[++i];
    else if (a === '--channels') opts.channels = argv[++i];
    else if (a === '--missed') opts.missed = argv[++i];
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--repeat') opts.repeat = argv[++i];
    else if (a === '--office') opts.office = true;
    else if (a === '--pdf') opts.pdf = true;
    else if (a === '--out') opts.out = argv[++i];
    else opts.instruction.push(a);
  }
  opts.instruction = opts.instruction.join(' ');
  return opts;
}

const argv = process.argv.slice(2);
const subcommand = ['queue-add', 'queue-list', 'queue-run', 'review', 'google-auth', 'google-check', 'google-watch', 'google-drive-list', 'google-download', 'google-sheet-read', 'schedule-add', 'schedule-list', 'schedule-remove', 'schedule-run', 'remind-add', 'notify-test'].includes(argv[0]) ? argv.shift() : null;
if (subcommand === 'google-auth') { const i = argv.indexOf('--workspace'); if (i >= 0) argv[i] = '--workspace-scope'; }
const opts = parseArgs(argv);
const platformInfo = currentPlatform();
if (opts.platformInfo) {
  console.log(formatPlatform(platformInfo));
  console.log(JSON.stringify(platformInfo, null, 2));
  process.exit(0);
}
const config = loadConfig();
const queueFile = path.join(path.dirname(configPath()), 'queue.json');
config.alarm = { enabled: true, seconds: 15, maxVolume: true, ...(config.alarm || {}) };
if (opts.alarm !== undefined) config.alarm.enabled = opts.alarm;
if (opts.alarmMaxVolume !== undefined) config.alarm.maxVolume = opts.alarmMaxVolume;
if (opts.alarmSeconds) config.alarm.seconds = opts.alarmSeconds;
config.keepAwake = normalizeKeepAwake(config.keepAwake);
if (opts.keepAwake !== undefined) config.keepAwake.enabled = opts.keepAwake;
if (opts.keepAwakeDisplay !== undefined) config.keepAwake.preventDisplaySleep = opts.keepAwakeDisplay;
if (opts.lang !== undefined) {
  if (!SUPPORTED_LANGUAGES.includes(String(opts.lang).toLowerCase())) {
    console.error(`--lang は ${SUPPORTED_LANGUAGES.join('|')} のいずれかです: ${opts.lang}`);
    process.exit(1);
  }
  config.language = normalizeLanguage(opts.lang);
}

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
const scheduleFile = path.join(path.dirname(configPath()), 'schedules.json');
const remindersFile = path.join(path.dirname(configPath()), 'reminders.json');

function printNotifyResults(results) {
  for (const r of results) {
    console.log(`${r.channel}: ${r.ok ? '送信OK' : r.skipped ? `スキップ（${r.reason}）` : `失敗（${r.error || r.reason || '不明'}）`}`);
  }
}

if (subcommand === 'schedule-add') {
  const schedule = opts.cron ? { type: 'cron', expr: opts.cron }
    : opts.at ? { type: 'once', at: opts.at }
      : opts.daily ? { type: 'daily', time: opts.daily }
        : opts.weekly ? { type: 'weekly', time: opts.time || '09:00', days: opts.weekly.split(',').map(Number) }
          : null;
  const target = opts.task ? { kind: 'task', instruction: opts.task, workspace: opts.workspace || config.workspace || '' }
    : opts.macro ? { kind: 'macro', macroName: opts.macro }
      : opts.reminder ? { kind: 'reminder', title: opts.reminder, channels: opts.channels }
        : null;
  if (!schedule || !target) {
    console.error('使い方: schedule-add (--cron "0 9 * * 1-5" | --at ISO日時 | --daily HH:MM | --weekly 1,3,5 --time HH:MM)');
    console.error('                    (--task "指示文" | --macro 名前 | --reminder "タイトル" [--channels push,email,webhook,alarm])');
    console.error('                    [--name 名前] [--missed skip|run-once]');
    process.exit(1);
  }
  try {
    const item = createSchedulerStore(scheduleFile).add({
      name: opts.name || '', target, schedule, missed: opts.missed || 'skip',
    });
    console.log(`スケジュール登録: ${item.id} ${describeSchedule(item.schedule)} 次回 ${new Date(item.nextRunAt).toLocaleString('ja-JP')}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  process.exit(0);
}
if (subcommand === 'schedule-list') {
  for (const s of createSchedulerStore(scheduleFile).list()) {
    const label = s.name || s.target.instruction || s.target.macroName || s.target.title;
    console.log(`${s.enabled ? '有効' : '無効'}\t${s.id}\t${describeSchedule(s.schedule)}\t次回 ${s.nextRunAt ? new Date(s.nextRunAt).toLocaleString('ja-JP') : '-'}\t${s.target.kind}: ${label}`);
  }
  process.exit(0);
}
if (subcommand === 'schedule-remove') {
  const id = opts.instruction.split(' ')[0];
  if (!id) { console.error('使い方: schedule-remove <id>'); process.exit(1); }
  console.log(createSchedulerStore(scheduleFile).remove(id) ? `削除: ${id}` : `見つかりません: ${id}`);
  process.exit(0);
}
if (subcommand === 'schedule-run') {
  // due分を1回だけ処理する（常駐ポーラーは別途）。taskはキューへ投入、macroは即実行、reminderは通知。
  const store = createSchedulerStore(scheduleFile);
  const results = await store.processDue({
    execute: async (schedule) => {
      const t = schedule.target;
      if (t.kind === 'task') {
        const item = createTaskQueue(queueFile).enqueue({
          instruction: t.instruction,
          workspace: t.workspace || config.workspace || process.cwd(),
        });
        console.log(`キュー投入: ${item.id} ${t.instruction}`);
      } else if (t.kind === 'macro') {
        const macroFile = path.join(path.dirname(configPath()), 'macros.json');
        const macro = createMacroStore(macroFile).get(t.macroName);
        if (!macro) throw new Error(`マクロが見つかりません: ${t.macroName}`);
        const result = await runMacro(macro, { params: t.params || {} });
        if (!result.ok) throw new Error(result.error || 'マクロ実行失敗');
      } else {
        printNotifyResults(await notify(
          { title: `リマインド: ${t.title}`, body: t.body || '', channels: t.channels, event: 'reminder.due' },
          config));
      }
    },
  });
  if (!results.length) console.log('実行対象はありません');
  for (const r of results) console.log(`${r.status}\t${r.id}${r.missed ? '（取りこぼし分）' : ''}${r.error ? `\t${r.error}` : ''}`);
  process.exit(results.some((r) => r.status === 'failed') ? 2 : 0);
}
if (subcommand === 'remind-add') {
  // 例: remind-add "明日9時に免許更新" [--channels push,email] / remind-add "免許更新" --at 2026-12-26T09:00 [--repeat daily|weekly]
  let title = opts.instruction;
  let dueAt = opts.at;
  if (!dueAt) {
    const parsed = parseReminderText(opts.instruction);
    if (!parsed) {
      console.error('使い方: remind-add "明日9時に免許更新" [--channels push,email,webhook,alarm]');
      console.error('       remind-add "タイトル" --at ISO日時 [--repeat daily|weekly] [--channels ...]');
      process.exit(1);
    }
    ({ title, dueAt } = parsed);
  }
  if (!title) { console.error('タイトルが必要です'); process.exit(1); }
  const store = createReminderStore(remindersFile);
  const item = store.add({ title, dueAt, repeat: opts.repeat || 'none' });
  if (opts.channels) {
    // reminders.js の add は channels を保持しないため、保存済みJSONへ直接紐付ける。
    // 注意: 繰り返し完了時に生成される次回分へは channels が引き継がれない。
    const { normalizeChannels } = await import('./notify.js');
    const items = JSON.parse(fs.readFileSync(remindersFile, 'utf8'));
    const saved = items.find((r) => r.id === item.id);
    if (saved) {
      saved.channels = normalizeChannels(opts.channels);
      fs.writeFileSync(remindersFile, JSON.stringify(items, null, 2));
    }
  }
  console.log(`リマインド登録: ${item.id} ${item.title} ${new Date(item.dueAt).toLocaleString('ja-JP')}${opts.channels ? ` [${opts.channels}]` : ''}`);
  process.exit(0);
}
if (subcommand === 'notify-test') {
  const results = await notify({
    title: 'Kinomiテスト通知',
    body: opts.instruction || '通知チャネルの動作確認です。',
    channels: opts.channels,
    event: 'notify.test',
  }, config);
  printNotifyResults(results);
  process.exit(results.some((r) => r.ok) ? 0 : 2);
}
const workspace = opts.workspace || config.workspace || process.cwd();
let llm = {
  baseUrl: opts.baseUrl || config.llm.baseUrl,
  apiKey: opts.apiKey || config.llm.apiKey,
  model: opts.model || config.llm.model,
};
// admin強制LLM（v0.29）: 選択中サーバーから強制設定を取得し、あれば
// CLI引数（--model/--base-url/--api-key）より優先して上書きする。
// トークンが無くても取得を試みる（allowGuestUse=true のサーバーでは
// 未認証でも取得できる。401等で失敗すればキャッシュ／ローカルへ戻る）。
// /compact・review・queue-run・通常実行はすべてこの llm を使う。
// LLMを使わない google-* と使い方表示のみの場合は取得しない。
const needsLlm = !subcommand?.startsWith('google-')
  && Boolean(opts.instruction || subcommand === 'queue-run' || subcommand === 'review');
if (needsLlm) {
  const server = activeServer(config.servers);
  const resolved = await resolveEffectiveLlm({
    localLlm: llm,
    server,
    cache: readForcedLlmCache(forcedLlmCachePath()),
    saveCache: (entry) => writeForcedLlmCache(forcedLlmCachePath(), entry),
    timeoutMs: 5000,
  });
  llm = resolved.llm;
  // source と notice を表示する（apiKeyは表示しない）。
  console.log(`LLM設定: ${resolved.source}（モデル: ${llm.model || '未設定'}）`);
  if (resolved.notice) console.log(resolved.notice);
}
// /compact: 保存済みタスク履歴を会話履歴として手動圧縮する。
if (opts.instruction.trim() === '/compact') {
  if (!llm.model) { console.error('モデル名が必要です（--model か設定ファイル）'); process.exit(1); }
  const history = loadTasks().slice().reverse().flatMap((t) => [
    ...(t.instruction ? [{ role: 'user', content: t.instruction }] : []),
    ...(t.result?.summary ? [{ role: 'assistant', content: t.result.summary }] : []),
  ]);
  const usage = contextUsage(history, config.context);
  console.log(`コンテキスト: 推定 ${usage.usedTokens} / ${usage.limitTokens} トークン（${usage.percent}%、履歴${usage.messageCount}件）`);
  const result = await compactMessages({ messages: history, settings: config.context, llm, force: true });
  if (result.compacted) {
    try { appendContextArchive(contextArchivePath(), result.archiveEntry, config.context); } catch { /* 保存失敗でも結果は表示する */ }
  }
  console.log(formatCompactionReport(result.report));
  if (result.archiveEntry?.summary) console.log(`\n要約:\n${result.archiveEntry.summary}`);
  process.exit(0);
}
if (!opts.instruction && subcommand !== 'queue-run' && subcommand !== 'review' && !subcommand?.startsWith('google-')) {
  console.error('使い方: node src/cli.js "タスク内容" [--workspace DIR] [--model NAME] [--base-url URL]');
  console.error('       node src/cli.js --platform-info（OS/シェル判定を表示）');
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
    const cmd = platformInfo.os === 'windows' ? `start "" "${url}"`
      : platformInfo.os === 'macos' ? `open "${url}"` : `xdg-open "${url}"`;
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
  const diffResult = await getDiff(workspace);
  const diff = typeof diffResult === 'string' ? diffResult : (diffResult?.diff || '');
  if (!diff.trim()) { console.log('diffがありません'); process.exit(0); }
  const result = await reviewDiff({ diff, llm: llm.model ? llm : null });
  console.log(formatReview(result));
  process.exit(result.findings?.some((f) => f.severity === 'high') ? 2 : 0);
}
if (subcommand === 'queue-run') {
  console.log(`実行環境: ${formatPlatform(platformInfo)}`);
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
        contextSettings: config.context,
        unitLimits: config.unitLimits,
        language: config.language,
        platformInfo,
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

console.log(`実行環境: ${formatPlatform(platformInfo)}`);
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
  contextSettings: config.context,
  unitLimits: config.unitLimits,
  language: config.language,
  platformInfo,
  onEvent: (e) => {
    if (e.type === 'phase') console.log(`\n== フェーズ: ${e.phase} == ${e.summary || ''}`);
    else if (e.type === 'tool') console.log(`[${e.ok ? 'ok' : 'ng'}] ${e.name}`);
    else if (e.type === 'stagnation') console.log('[停滞検出] やり方の変更を促しました');
    else if (e.type === 'context-compacted') console.log(`[圧縮] ${e.text}`);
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
