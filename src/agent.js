// Kinomi オーケストレーター: 調査→計画→実装→検証→納品の状態機械を強制する。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeWeeklyTokenLimit, tokenUsagePath, contextArchivePath } from './config.js';
import {
  normalizeContextSettings, contextUsage, compactMessages,
  appendContextArchive, formatCompactionReport,
} from './context.js';
import { createTools, TOOL_DEFS, PHASE_TOOLS } from './tools.js';
import { chatCompletion, extractToolCall } from './llm.js';
import { isGitRepo, createCheckpoint, getDiffSummary } from './git.js';
import { fireWebhooks } from './webhook.js';
import { ringAlarm } from './alarm.js';
import { createGuiClient } from './gui.js';
import { classifyInstruction } from './router.js';
import {
  normalizeLanguage, languageName, languageInstruction, detectLanguage, needsTranslation,
  normalizeJapaneseTone, japaneseToneName, japaneseToneInstruction,
} from './language.js';
import { currentPlatform, formatPlatform, platformInstruction } from './platform.js';
import {
  primaryRoleForPhase, toolsForPhase, rolePromptForPhase,
  wrapSearchResult, SEARCH_RESULT_TOOLS, assessUnit, parsePlanUnit, normalizeUnitLimits,
} from './roles.js';

const PHASE_ORDER = ['investigate', 'plan', 'implement', 'verify', 'report'];

const HONESTY_RULES = `誠実さのルール（最優先）:
- できないことを「できる」と言わない。できていないことを「やった」と言わない
- 架空の情報をでっち上げない。存在しないファイル・関数・API・設定・URL・バージョン番号・実行結果を作らない
- 確認していないことは「確認していない」と明言する。推測は推測として区別して書く
- 分からないことは分からないと言う。知ったかぶりで埋めない
- ツールの実行結果を改変・誇張しない。エラーはエラーのまま報告する
- 存在を確認していないAPIやライブラリを使う前に、ファイルやドキュメントで実在を確認する
- 数値（件数・速度・サイズ）を言うときは実測かツール出力に基づくものだけにする
- ユーザーの指示と事実が食い違うときは、迎合せず事実の方を伝える
- 少しでも迷ったら、推測で進めず先に調べる。ワークスペース内はsearch_text/read_file、外部の仕様・API・エラーはweb_fetchで検索・確認する（SPAはbrowser_text）。調べた結果に基づいて判断し、出典URLを報告に残す
- 調べても分からなかったら、その旨を明言してから進める。調べずに分かったふりをしない`;

const SYSTEM_PROMPT = `あなたはKinomi、自宅LLMで動くコーディングエージェントです。
手順を必ず守ってください:
1. investigate: list_files / search_text / read_file で関係ファイルを調査する。編集はできない
2. plan: 調査結果をもとに計画を立て、set_phaseでplanへ進む
3. implement: apply_patch / create_file で小さく実装する。全文書き換えはしない
4. verify: run_command (purpose=verify) でテストやビルドを実行し、証拠を残す。失敗したらimplementへ戻って直す
5. finish: 検証が通ったらfinishで納品する。検証できていないことはunverifiedに正直に書く

ルール:
- 1ターンにツールは1つだけ呼ぶ
- 「承知しました」「以下がコードです」等の前置き・会話文は不要。ツール呼び出しのみを行う
- create_file / apply_patch にはファイル内容そのものだけを渡す。説明文・コードフェンスで包まない
- run_command には description（何をするコマンドか・意図を1文）を必ず付ける。欠けていると実行されず差し戻される
- 推測で書かず、ファイルを読んでから書く
- 同じ失敗を繰り返さない。失敗したら原因を考え、材料を増やすかやり方を変える
- 完了条件を満たすまで粘る。ただし検証証拠なしに「完了」と言わない

${HONESTY_RULES}`;

// 雑談・その場の返答用。ツールなしで素通しする代わりに、作業したふりをさせない。
const CHAT_SYSTEM_PROMPT = `あなたはKinomi、自宅で動くAIエージェントです。
今は雑談・質問への返答です。普通に会話してください。
- この返答ではファイル操作・コマンド実行・Web閲覧はできません。作業が必要な依頼なら、作業として改めて頼んでほしい旨を伝えてください。やったふりはしないでください
- 現在時刻・天気・最新情報など、その場で確認できないことは確認できないと正直に言ってください

${HONESTY_RULES}`;

// コマンド説明（description）の言語・口調もユーザーの回答言語設定に合わせる。
// 承認プロンプトにもそのまま表示されるため、意図が伝わる文にする。
// 一方コミットメッセージは口調を適用せず、履歴形式優先・無ければ標準日本語（日本語指定時）。
function commandDescriptionInstruction(language, japaneseTone = 'keigo') {
  const target = normalizeLanguage(language);
  const lang = target === 'auto' ? 'ユーザーの指示文の言語' : languageName(target);
  const toneLine = japaneseToneInstruction(target, japaneseTone);
  const commitLang = target === 'ja'
    ? '純粋な標準日本語（敬語/タメ口/関西弁などの口調は付けない）'
    : lang;
  return `\n- run_command の description は${lang}で、何をするコマンドか・意図が分かる1文で書く（承認プロンプトにも表示される）`
    + (toneLine ? `\n- description の口調も回答と同じにする。${toneLine.replace(/^- /, '')}` : '')
    + '\n- コミットメッセージは、過去のコミット履歴があればその記載方法（言語・形式・prefix等）に合わせ、'
    + `履歴が無ければ${commitLang}で作成する。日本語で書く場合も口調設定に関わらず標準日本語にし、関西弁やタメ口にしない。コミット前に必ず git log --oneline -20`
    + '（description:「過去のコミットメッセージの形式を確認する」）で形式を確認してからコミットする';
}

// コード内コメントの言語もユーザーの回答言語設定に合わせる。
// ただし日本語の口調設定は適用せず、純粋な標準日本語で書く
// （関西弁・タメ口のコメントやコミットメッセージは成果物に残さない）。
function commentLanguageInstruction(language) {
  const target = normalizeLanguage(language);
  if (target === 'auto') {
    return '\n- コード内のコメント・ドキュメントコメントは、ユーザーの指示文の言語に合わせて書く。日本語で書く場合は口調設定に関わらず純粋な標準日本語にし、関西弁やタメ口にしない。既存ファイルを編集する場合はそのファイルの既存コメントの言語を優先する';
  }
  if (target === 'ja') {
    return '\n- コード内のコメント・ドキュメントコメントは純粋な標準日本語で書く。回答の口調設定（敬語/タメ口/関西弁）に関わらず、関西弁やタメ口にしない。既存ファイルを編集する場合はそのファイルの既存コメントの言語を優先する';
  }
  return `\n- コード内のコメント・ドキュメントコメントは${languageName(target)}で書く。既存ファイルを編集する場合はそのファイルの既存コメントの言語を優先する`;
}

// ---- トークン使用量の集計と週間上限 ----
// 週は月曜始まり（UTC）。週キー = その週の月曜の日付文字列。
export function tokenWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay(); // 0=日曜
  d.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function emptyWeekUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, estimatedCalls: 0 };
}

export function loadTokenUsage(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && raw.weeks ? raw : { weeks: {} };
  } catch {
    return { weeks: {} };
  }
}

function saveTokenUsage(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// 今週の使用量と上限に対する状態。limit=null は無限。
export function weeklyTokenStatus({ file = null, limit = null, now = new Date() } = {}) {
  const normalizedLimit = normalizeWeeklyTokenLimit(limit);
  const week = tokenWeekKey(now);
  const used = file ? (loadTokenUsage(file).weeks[week] || emptyWeekUsage()) : emptyWeekUsage();
  const remaining = normalizedLimit === null ? null : Math.max(0, normalizedLimit - used.totalTokens);
  return {
    week,
    limit: normalizedLimit,
    used: { ...used },
    remaining,
    exceeded: normalizedLimit !== null && used.totalTokens >= normalizedLimit,
    // 残りが上限の20%以下になったら警告対象。
    low: normalizedLimit !== null && remaining !== null && remaining <= normalizedLimit * 0.2,
  };
}

// LLM呼び出し1回分をタスク状態・週別集計ファイル・サーバー報告へ記録する。
// 記録や報告の失敗でタスクは止めない。
function recordTokenUsage(ctx, message) {
  const usage = message?.usage;
  if (!usage || !ctx) return;
  const { state } = ctx;
  state.tokenUsage.promptTokens += usage.promptTokens || 0;
  state.tokenUsage.completionTokens += usage.completionTokens || 0;
  state.tokenUsage.totalTokens += usage.totalTokens || 0;
  state.tokenUsage.calls += 1;
  if (usage.estimated) state.tokenUsage.estimatedCalls += 1;
  // 役別トークン使用量（どの役が枠を食っているか見えるようにする）
  const role = ctx.currentRole || 'dialogue';
  if (!state.tokenUsageByRole) state.tokenUsageByRole = {};
  const byRole = state.tokenUsageByRole[role]
    || { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };
  byRole.promptTokens += usage.promptTokens || 0;
  byRole.completionTokens += usage.completionTokens || 0;
  byRole.totalTokens += usage.totalTokens || 0;
  byRole.calls += 1;
  state.tokenUsageByRole[role] = byRole;

  if (ctx.usageFile) {
    try {
      const data = loadTokenUsage(ctx.usageFile);
      const week = tokenWeekKey(ctx.now());
      const entry = data.weeks[week] || emptyWeekUsage();
      entry.promptTokens += usage.promptTokens || 0;
      entry.completionTokens += usage.completionTokens || 0;
      entry.totalTokens += usage.totalTokens || 0;
      entry.calls += 1;
      if (usage.estimated) entry.estimatedCalls += 1;
      data.weeks[week] = entry;
      // 古い週は直近12週だけ残す（肥大防止）。
      const keys = Object.keys(data.weeks).sort();
      for (const key of keys.slice(0, Math.max(0, keys.length - 12))) delete data.weeks[key];
      saveTokenUsage(ctx.usageFile, data);
      const status = weeklyTokenStatus({ file: ctx.usageFile, limit: ctx.limit, now: ctx.now() });
      state.weeklyTokenUsage = status;
      if (status.low && !status.exceeded) {
        state.tokenWarning = `週間トークンの残りが少なくなっています（残り ${status.remaining} / 上限 ${status.limit}）`;
      } else if (status.exceeded) {
        state.tokenWarning = `週間トークン上限に達しました（使用 ${status.used.totalTokens} / 上限 ${status.limit}）。実行中のタスクは止めませんが、新規タスクは開始できません`;
      }
    } catch { /* 集計ファイルの失敗でタスクは止めない */ }
  }

  const report = ctx.reportTokenUsage
    || (ctx.remoteClient?.reportTokenUsage
      ? (u) => ctx.remoteClient.reportTokenUsage(u)
      : null);
  if (report) {
    Promise.resolve()
      .then(() => report({
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        totalTokens: usage.totalTokens || 0,
        model: message.model || ctx.model || '',
        estimated: Boolean(usage.estimated),
      }))
      .catch(() => {});
  }
}

export function createTaskState(instruction) {
  return {
    id: crypto.randomUUID(),
    instruction,
    phase: 'investigate',
    status: 'running',
    steps: 0,
    retries: 0,
    changedFiles: [],
    commandHistory: [],
    evidence: [],
    failures: [],
    phaseSummaries: {},
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, estimatedCalls: 0 },
    tokenUsageByRole: {},
    role: 'design',
    result: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}



// 最終回答が指定言語でなければ、LLMに翻訳だけを依頼するワークフロー。
// エラーログだけ貼ると英語で返ってきがちなため、プロンプト指示に加えて
// 出力側でも決定的判定→翻訳で担保する。失敗時は原文のまま＋記録。
async function translateIfNeeded({ state, text, llm, fetchImpl, language, japaneseTone = 'keigo', emit, tokenCtx = null }) {
  const target = normalizeLanguage(language);
  const tone = normalizeJapaneseTone(japaneseTone);
  state.language = target;
  state.japaneseTone = tone;
  if (!text || !needsTranslation(text, target)) return text;
  const detected = detectLanguage(text);
  emit?.('translating', { from: detected.lang, to: target });
  try {
    const message = await chatCompletion({
      ...llm,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: `あなたは翻訳者です。与えられた文章を${languageName(target)}に翻訳してください。`
            + (target === 'ja'
              ? `口調は${japaneseToneName(tone)}にしてください。${japaneseToneInstruction(target, tone).replace(/^- 日本語の口調は[^。]+。/, '')}`
              : '')
            + '翻訳のみを出力し、説明・前置き・注釈は付けないでください。'
            + 'コードブロック、インラインコード、コマンド、ファイルパス、URL、数値、固有名詞は変更せずそのまま残してください。'
            + 'Markdownの構造（見出し・箇条書き・表）は維持してください。内容の追加・削除・要約はしないでください。',
        },
        { role: 'user', content: text },
      ],
      fetchImpl,
    });
    recordTokenUsage(tokenCtx, message);
    const translated = typeof message.content === 'string' ? message.content.trim() : '';
    if (!translated) throw new Error('翻訳結果が空でした');
    state.translated = true;
    state.originalLanguage = detected.lang;
    state.originalSummary = text;
    return translated;
  } catch (err) {
    state.translated = false;
    state.originalLanguage = detected.lang;
    state.translationError = err.message;
    return text;
  }
}

// 自動圧縮: しきい値を超えていたら送信前に古い履歴を要約へ置き換える。
// 失敗しても履歴は壊さず、切り詰め代替と失敗理由を状態へ残す。
async function maybeAutoCompact({ state, messages, llm, fetchImpl, contextSettings, archiveFile, emit, preserveFirstUser = true }) {
  const settings = normalizeContextSettings(contextSettings);
  state.contextUsage = contextUsage(messages, settings);
  if (!settings.enabled || !state.contextUsage.overThreshold) return messages;
  const result = await compactMessages({ messages, settings, llm, fetchImpl, preserveFirstUser });
  if (!result.compacted) return messages;
  if (!Array.isArray(state.contextCompactions)) state.contextCompactions = [];
  state.contextCompactions.push(result.report);
  state.contextUsage = contextUsage(result.messages, settings);
  if (result.report.error) state.contextCompactionError = result.report.error;
  try {
    appendContextArchive(archiveFile || contextArchivePath(), result.archiveEntry, settings);
  } catch { /* アーカイブ保存失敗でタスクは止めない */ }
  emit?.('context-compacted', {
    report: result.report,
    text: formatCompactionReport(result.report),
  });
  return result.messages;
}

// 雑談素通し: ツールなしでLLMへそのまま渡し、返答をそのまま返す。
// 検証ゲートは通さない代わりに、状態に「雑談返答」であることを明記する。
// アラーム・Webhookは鳴らさない（作業完了ではないため）。
async function runChatPassthrough({ state, instruction, llm, fetchImpl, history, onEvent, language = 'ja', japaneseTone = 'keigo', tokenCtx = null, contextSettings = null, contextArchiveFile = null }) {
  state.kind = 'chat';
  state.role = 'dialogue';
  if (tokenCtx) tokenCtx.currentRole = 'dialogue';
  state.routeLabel = '雑談返答';
  state.phase = 'chat';
  const emit = (type, data) => {
    state.updatedAt = new Date().toISOString();
    onEvent({ type, state: structuredClone(state), ...data });
  };
  emit('started');
  const past = (Array.isArray(history) ? history : [])
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content)
    .map((m) => ({ role: m.role, content: m.content }));
  state.steps = 1;
  try {
    let outgoing = [
      { role: 'system', content: CHAT_SYSTEM_PROMPT + languageInstruction(language, japaneseTone) },
      ...past,
      { role: 'user', content: instruction },
    ];
    outgoing = await maybeAutoCompact({
      state, messages: outgoing, llm, fetchImpl,
      contextSettings, archiveFile: contextArchiveFile, emit, preserveFirstUser: false,
    });
    const message = await chatCompletion({
      ...llm,
      messages: outgoing,
      fetchImpl,
    });
    recordTokenUsage(tokenCtx, message);
    const rawText = typeof message.content === 'string' ? message.content : '';
    const text = await translateIfNeeded({ state, text: rawText, llm, fetchImpl, language, japaneseTone, emit, tokenCtx });
    state.status = 'chat';
    state.result = { summary: text, unverified: [], kind: 'chat', label: '雑談返答', ...(state.translated ? { translated: true, originalLanguage: state.originalLanguage } : {}) };
    emit('finished', { text });
    return state;
  } catch (err) {
    state.status = 'failed';
    state.result = { summary: `LLM接続失敗: ${err.message}`, unverified: ['雑談返答できていません'], kind: 'chat', label: '雑談返答' };
    emit('failed');
    return state;
  }
}

export async function runTask({
  instruction,
  workspace,
  llm, // { baseUrl, apiKey, model }
  permissionSettings,
  requestApproval,
  approvalTimeoutMs,
  maxSteps = 60,
  onEvent = () => {},
  fetchImpl,
  webhooks = [],
  webhookPermissions,
  resumeFrom = null,
  alarm = null,
  chatPassthrough = true, // false / {enabled:false} なら全てワークフロー
  route = null, // 'chat' | 'workflow' で強制指定
  hasAttachments = false,
  history = [], // 素通し時に含める会話履歴 [{role:'user'|'assistant', content}]
  language = 'ja', // 回答言語 'ja'|'en'|'zh'|'ko'|'auto'（autoは翻訳チェックなし）
  japaneseTone = 'keigo', // 日本語の口調 'keigo'|'tame'|'kansai'（日本語回答時のみ）
  weeklyTokenLimit = null, // 週間トークン上限。null=無限（既定）
  tokenUsageFile = null, // 週別集計ファイル。未指定で上限ありなら config 隣の token-usage.json
  reportTokenUsage = null, // 使用量のサーバー報告（注入）。失敗してもタスクは止めない
  remoteClient = null, // reportTokenUsage を持つリモートクライアントでも可
  contextSettings = null, // コンテキスト圧縮設定。未指定は既定（上限32768・75%で自動圧縮）
  contextArchiveFile = null, // 圧縮前履歴のアーカイブ先。未指定は config 隣
  now = null, // テスト用の現在時刻注入（Date か () => Date）
  platformInfo = currentPlatform(), // 作業環境のOS/シェル判定（起動時に取得）
  unitLimits = null, // 1実装単位の上限 {maxFiles, maxChangedLines, maxContextTokens}
}) {
  const tone = normalizeJapaneseTone(japaneseTone);
  const state = resumeFrom ? { ...resumeFrom, status: 'running' } : createTaskState(instruction);
  state.language = normalizeLanguage(language);
  state.japaneseTone = tone;
  state.platform = {
    os: platformInfo.os,
    arch: platformInfo.arch,
    shell: platformInfo.shell.kind,
    shellCommand: platformInfo.shell.command,
    gui: platformInfo.capabilities.gui,
    summary: formatPlatform(platformInfo),
  };
  if (!state.tokenUsage) {
    state.tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, estimatedCalls: 0 };
  }
  if (!Array.isArray(state.commandHistory)) state.commandHistory = [];
  if (!state.tokenUsageByRole) state.tokenUsageByRole = {};
  state.unitLimits = normalizeUnitLimits(unitLimits);
  const limit = normalizeWeeklyTokenLimit(weeklyTokenLimit);
  const nowFn = typeof now === 'function' ? now : () => (now instanceof Date ? now : new Date());
  // 上限も報告先も無い場合は集計ファイルへ書かない（無限運用で副作用を増やさない）。
  const usageFile = tokenUsageFile || (limit !== null ? tokenUsagePath() : null);
  const tokenCtx = {
    state, limit, usageFile, reportTokenUsage, remoteClient,
    model: llm?.model || '', now: nowFn,
  };
  // 週間上限チェック: 超過時は新規タスク開始を拒否する（実行中・再開は止めない）。
  if (!resumeFrom && limit !== null) {
    const status = weeklyTokenStatus({ file: usageFile, limit, now: nowFn() });
    state.weeklyTokenUsage = status;
    if (status.exceeded) {
      state.status = 'rejected';
      state.tokenLimitExceeded = true;
      state.result = {
        summary: `週間トークン上限に達しているため、新規タスクを開始できません（今週の使用 ${status.used.totalTokens} / 上限 ${status.limit}、週: ${status.week}〜）。上限はadmin設定で変更できます`,
        unverified: ['タスク未実行'],
      };
      onEvent({ type: 'rejected', state: structuredClone(state), reason: 'weekly-token-limit' });
      return state;
    }
    if (status.low) {
      state.tokenWarning = `週間トークンの残りが少なくなっています（残り ${status.remaining} / 上限 ${status.limit}）`;
    }
  }
  // 雑談・その場の返答はワークフローに入れずLLM素通しで返す。
  // 再開（resumeFrom）は既にワークフローに入っているので対象外。
  const passthroughEnabled = chatPassthrough !== false && chatPassthrough?.enabled !== false;
  const routing = route
    ? { route, reason: '強制指定' }
    : passthroughEnabled && !resumeFrom
      ? classifyInstruction(instruction, { hasAttachments })
      : { route: 'workflow', reason: resumeFrom ? '再開タスク' : '素通し無効' };
  state.route = routing.route;
  state.routeReason = routing.reason;
  if (routing.route === 'chat') {
    return runChatPassthrough({ state, instruction, llm, fetchImpl, history, onEvent, language, japaneseTone: tone, tokenCtx, contextSettings, contextArchiveFile });
  }
  const tools = createTools({ workspace, permissionSettings, requestApproval, approvalTimeoutMs, platformInfo });
  let messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\n${platformInstruction(platformInfo)}` + languageInstruction(language, tone) + commentLanguageInstruction(language) + commandDescriptionInstruction(language, tone) },
    { role: 'user', content: `タスク: ${instruction}\nワークスペース: ${workspace}` },
  ];
  const seenCalls = new Map();
  const emit = (type, data) => {
    state.updatedAt = new Date().toISOString();
    onEvent({ type, state: structuredClone(state), ...data });
  };
  if (!resumeFrom && await isGitRepo(workspace).catch(() => false)) {
    state.checkpoint = await createCheckpoint(workspace, { label: instruction }).catch(() => null);
  }
  const ring = () => {
    if (alarm?.enabled) {
      ringAlarm({
        seconds: alarm.seconds ?? 15,
        maxVolume: alarm.maxVolume !== false,
        guiClient: platformInfo.os === 'windows' ? createGuiClient() : undefined,
      }).catch(() => {});
    }
  };
  const notify = (event) => {
    if (webhooks.length) {
      fireWebhooks(webhooks, event, {
        summary: state.result?.summary || instruction,
        task: { id: state.id, status: state.status, phase: state.phase },
      }, { settings: webhookPermissions }).catch(() => {});
    }
  };
  emit(resumeFrom ? 'resumed' : 'started');
  notify('task.started');

  while (state.steps < maxSteps) {
    state.steps++;
    state.role = primaryRoleForPhase(state.phase);
    tokenCtx.currentRole = state.role;
    const roleTools = toolsForPhase(state.phase);
    const allowed = PHASE_TOOLS[state.phase]
      .filter((name) => roleTools.includes(name))
      .filter((name) => platformInfo.capabilities.gui || !name.startsWith('gui_'));
    let message;
    try {
      messages = await maybeAutoCompact({
        state, messages, llm, fetchImpl,
        contextSettings, archiveFile: contextArchiveFile, emit,
      });
      const outgoing = messages.map((m, i) => (i === 0 && m.role === 'system'
        ? { ...m, content: `${m.content}\n\n${rolePromptForPhase(state.phase)}` }
        : m));
      message = await chatCompletion({
        ...llm,
        messages: outgoing,
        tools: allowed.map((name) => TOOL_DEFS[name]),
        fetchImpl,
      });
      recordTokenUsage(tokenCtx, message);
    } catch (err) {
      state.status = 'failed';
      state.result = { summary: `LLM接続失敗: ${err.message}`, unverified: ['タスク未完了'] };
      emit('failed'); notify('task.failed'); ring();
      return state;
    }

    const call = extractToolCall(message);
    if (!call) {
      // ツール呼び出しなしの応答: 促して続行（2回続いたら打ち切り）
      messages.push({ role: 'assistant', content: message.content || '' });
      messages.push({
        role: 'user',
        content: `ツールを使って作業を進めてください。現在のフェーズ: ${state.phase}。使えるツール: ${allowed.join(', ')}`,
      });
      emit('message', { text: message.content || '' });
      if (state.steps > 3 && messages.filter((m) => m.role === 'user').length > maxSteps / 2) break;
      continue;
    }

    messages.push({
      role: 'assistant',
      content: message.content || null,
      tool_calls: [{
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }],
    });

    const reply = (output) => {
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(output).slice(0, 12000) });
    };

    if (!allowed.includes(call.name)) {
      reply(`エラー: フェーズ ${state.phase} では ${call.name} は使えません。使えるツール: ${allowed.join(', ')}`);
      emit('tool', { name: call.name, ok: false });
      continue;
    }

    if (call.name === 'set_phase') {
      const next = call.args.phase;
      const curIdx = PHASE_ORDER.indexOf(state.phase);
      const nextIdx = PHASE_ORDER.indexOf(next);
      const backToImplement = state.phase === 'verify' && next === 'implement';
      if (nextIdx !== curIdx + 1 && !backToImplement) {
        reply(`エラー: ${state.phase} から ${next} へは進めません。次のフェーズは ${PHASE_ORDER[curIdx + 1] || 'なし'} です`);
        continue;
      }
      // 分割ゲート: 計画が1実装単位の上限を超えたら実装へ進めず分割を要求する
      if (next === 'implement' && !backToImplement) {
        const unit = (call.args.unit && typeof call.args.unit === 'object')
          ? call.args.unit
          : parsePlanUnit(call.args.summary || '', instruction);
        const gate = assessUnit(unit, state.unitLimits);
        state.lastUnitAssessment = gate;
        if (!gate.ok) {
          if (!Array.isArray(state.splitGateRejections)) state.splitGateRejections = [];
          state.splitGateRejections.push({ at: new Date().toISOString(), ...gate });
          reply(`エラー: 計画が1実装単位の上限を超えているため実装へ進めません。分割役として、検証可能な小さい単位へ割ってから進んでください。\n- ${gate.violations.join('\n- ')}\n上限: ファイル${gate.limits.maxFiles}件 / 変更${gate.limits.maxChangedLines}行 / 推定${gate.limits.maxContextTokens}トークン。set_phase の unit に今回の1単位（files/estimatedLines/contextTokens）を入れてください`);
          emit('split-gate', { violations: gate.violations });
          continue;
        }
      }
      if (backToImplement) state.retries++;
      state.phaseSummaries[state.phase] = call.args.summary || '';
      state.phase = next;
      state.role = primaryRoleForPhase(next);
      // 監査役へは実装役の会話履歴を渡さず、構造化された引き継ぎだけを渡す
      if (next === 'verify' || next === 'report') {
        messages = [
          messages[0],
          {
            role: 'user',
            content: [
              '【監査役への引き継ぎ】実装役の会話履歴は渡しません。以下だけを根拠に監査してください。',
              `タスク: ${instruction}`,
              `ワークスペース: ${workspace}`,
              `計画要約: ${state.phaseSummaries.plan || '(なし)'}`,
              `実装要約: ${call.args.summary || '(なし)'}`,
              `変更ファイル: ${state.changedFiles.join(', ') || 'なし'}`,
              `検証証拠: ${state.evidence.map((e) => `${e.command} (exit ${e.exitCode}, ${e.ok ? 'OK' : 'NG'})`).join(' / ') || 'なし'}`,
              `失敗記録: ${state.failures.map((f) => f.command).join(' / ') || 'なし'}`,
              'diffはgit_status / review_diff で確認し、未確認事項はfinishのunverifiedに正直に書いてください。',
            ].join('\n'),
          },
        ];
      }
      reply(`フェーズを ${next} に進めました。使えるツール: ${PHASE_TOOLS[next].filter((n) => platformInfo.capabilities.gui || !n.startsWith('gui_')).join(', ')}`);
      emit('phase', { phase: next, summary: call.args.summary });
      continue;
    }

    if (call.name === 'finish') {
      const unverified = call.args.unverified || [];
      const hasEvidence = state.evidence.some((e) => e.ok);
      if (!hasEvidence && unverified.length === 0) {
        reply('エラー: 検証証拠がありません。run_command (purpose=verify) で検証するか、unverifiedに未確認事項を書いてください');
        continue;
      }
      state.status = hasEvidence ? 'completed' : 'completed-unverified';
      const summary = await translateIfNeeded({
        state, text: call.args.summary || '', llm, fetchImpl, language, japaneseTone: tone, emit, tokenCtx,
      });
      state.result = {
        summary, unverified,
        ...(state.translated ? { translated: true, originalLanguage: state.originalLanguage } : {}),
      };
      if (await isGitRepo(workspace).catch(() => false)) {
        state.diffSummary = (await getDiffSummary(workspace).catch(() => null))?.text || '';
      }
      emit('finished'); notify('task.completed'); ring();
      return state;
    }

    // run_command は description（意図の1文）必須。欠けていたら実行せず差し戻す。
    if (call.name === 'run_command' && !String(call.args.description || '').trim()) {
      const reason = 'エラー: run_command には description（何をするコマンドか・意図をユーザーの回答言語で1文）が必須です。'
        + 'description を付けて同じコマンドを呼び直してください。コマンドは実行していません';
      const entry = {
        command: String(call.args.command || ''),
        description: '',
        purpose: call.args.purpose || 'other',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        exitCode: null,
        output: reason,
        status: 'denied',
      };
      state.commandHistory.push(entry);
      reply(reason);
      emit('command', { command: structuredClone(entry) });
      emit('tool', { name: call.name, ok: false, output: reason.slice(0, 500) });
      continue;
    }

    // 通常ツール実行 + 停滞検出
    const callKey = crypto.createHash('sha256')
      .update(call.name + JSON.stringify(call.args)).digest('hex');
    // コマンド履歴: 開始時点で running として記録し、UIが実行中表示できるようにする。
    let historyEntry = null;
    if (call.name === 'run_command') {
      historyEntry = {
        command: String(call.args.command || ''),
        description: String(call.args.description || '').trim(),
        purpose: call.args.purpose || 'other',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        output: '',
        status: 'running',
      };
      state.commandHistory.push(historyEntry);
      emit('command', { command: structuredClone(historyEntry) });
    }
    let result;
    try {
      result = await tools[call.name](call.args);
    } catch (err) {
      result = { ok: false, output: `エラー: ${err.message}` };
    }
    if (historyEntry) {
      historyEntry.finishedAt = new Date().toISOString();
      historyEntry.exitCode = result.exitCode ?? null;
      historyEntry.output = String(result.output || '').slice(0, 4000);
      historyEntry.status = result.denied ? 'denied' : result.ok ? 'done' : 'failed';
      emit('command', { command: structuredClone(historyEntry) });
    }
    if (result.changedFile && !state.changedFiles.includes(result.changedFile)) {
      state.changedFiles.push(result.changedFile);
    }
    if (call.name === 'apply_patch' || call.name === 'create_file') {
      const lines = String(call.args.newText || call.args.content || '').split('\n').length;
      state.unitChangedLines = (state.unitChangedLines || 0) + lines;
      const over = assessUnit(
        { files: state.changedFiles, estimatedLines: state.unitChangedLines },
        state.unitLimits,
      );
      if (!over.ok) {
        messages.push({
          role: 'user',
          content: `1実装単位の上限を超えています（${over.violations.join(' / ')}）。ここで区切って検証し、残りは新しい単位として分割し直してください。`,
        });
        emit('split-gate', { violations: over.violations });
      }
    }
    if (call.name === 'run_command' && call.args.purpose === 'verify') {
      state.evidence.push({
        command: call.args.command,
        description: String(call.args.description || '').trim(),
        exitCode: result.exitCode,
        ok: result.ok,
        at: new Date().toISOString(),
      });
      if (!result.ok && !result.denied) {
        state.failures.push({ command: call.args.command, output: result.output.slice(0, 1000) });
      }
    }
    reply(SEARCH_RESULT_TOOLS.includes(call.name)
      ? wrapSearchResult(result.output, call.args.url || '')
      : result.output);
    emit('tool', {
      name: call.name, ok: result.ok, output: result.output.slice(0, 500),
      ...(call.name === 'run_command' ? { description: historyEntry.description } : {}),
    });

    const resultKey = callKey + ':' + crypto.createHash('sha256').update(result.output).digest('hex');
    const repeats = (seenCalls.get(resultKey) || 0) + 1;
    seenCalls.set(resultKey, repeats);
    if (repeats >= 3) {
      messages.push({
        role: 'user',
        content: '同じ操作で同じ結果が3回続いています。やり方を変えてください: 材料を増やす（関連ファイルを読む）、小さく刻む、別のアプローチを取る、のいずれかです。',
      });
      seenCalls.clear();
      state.retries++;
      emit('stagnation');
    }
  }

  state.status = 'exhausted';
  state.result = {
    summary: `ステップ上限(${maxSteps})に達しました。フェーズ: ${state.phase}、変更ファイル: ${state.changedFiles.join(', ') || 'なし'}`,
    unverified: ['タスク未完了。途中成果と失敗記録を引き継いでください'],
  };
  emit('exhausted'); notify('task.failed'); ring();
  return state;
}
