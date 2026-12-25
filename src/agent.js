// Kinomi オーケストレーター: 調査→計画→実装→検証→納品の状態機械を強制する。
import crypto from 'node:crypto';
import { createTools, TOOL_DEFS, PHASE_TOOLS } from './tools.js';
import { chatCompletion, extractToolCall } from './llm.js';
import { isGitRepo, createCheckpoint, getDiffSummary } from './git.js';
import { fireWebhooks } from './webhook.js';
import { ringAlarm } from './alarm.js';
import { createGuiClient } from './gui.js';
import { classifyInstruction } from './router.js';
import { normalizeLanguage, languageName, languageInstruction, detectLanguage, needsTranslation } from './language.js';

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

// コード内コメントの言語もユーザーの回答言語設定に合わせる。
function commentLanguageInstruction(language) {
  const target = normalizeLanguage(language);
  if (target === 'auto') {
    return '\n- コード内のコメント・ドキュメントコメントは、ユーザーの指示文の言語に合わせて書く。既存ファイルを編集する場合はそのファイルの既存コメントの言語を優先する';
  }
  return `\n- コード内のコメント・ドキュメントコメントは${languageName(target)}で書く。既存ファイルを編集する場合はそのファイルの既存コメントの言語を優先する`;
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
    evidence: [],
    failures: [],
    phaseSummaries: {},
    result: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}



// 最終回答が指定言語でなければ、LLMに翻訳だけを依頼するワークフロー。
// エラーログだけ貼ると英語で返ってきがちなため、プロンプト指示に加えて
// 出力側でも決定的判定→翻訳で担保する。失敗時は原文のまま＋記録。
async function translateIfNeeded({ state, text, llm, fetchImpl, language, emit }) {
  const target = normalizeLanguage(language);
  state.language = target;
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
            + '翻訳のみを出力し、説明・前置き・注釈は付けないでください。'
            + 'コードブロック、インラインコード、コマンド、ファイルパス、URL、数値、固有名詞は変更せずそのまま残してください。'
            + 'Markdownの構造（見出し・箇条書き・表）は維持してください。内容の追加・削除・要約はしないでください。',
        },
        { role: 'user', content: text },
      ],
      fetchImpl,
    });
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

// 雑談素通し: ツールなしでLLMへそのまま渡し、返答をそのまま返す。
// 検証ゲートは通さない代わりに、状態に「雑談返答」であることを明記する。
// アラーム・Webhookは鳴らさない（作業完了ではないため）。
async function runChatPassthrough({ state, instruction, llm, fetchImpl, history, onEvent, language = 'ja' }) {
  state.kind = 'chat';
  state.routeLabel = '雑談返答';
  state.phase = 'chat';
  const emit = (type, data) => {
    state.updatedAt = new Date().toISOString();
    onEvent({ type, state: structuredClone(state), ...data });
  };
  emit('started');
  const past = (Array.isArray(history) ? history : [])
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content)
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  state.steps = 1;
  try {
    const message = await chatCompletion({
      ...llm,
      messages: [
        { role: 'system', content: CHAT_SYSTEM_PROMPT + languageInstruction(language) },
        ...past,
        { role: 'user', content: instruction },
      ],
      fetchImpl,
    });
    const rawText = typeof message.content === 'string' ? message.content : '';
    const text = await translateIfNeeded({ state, text: rawText, llm, fetchImpl, language, emit });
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
}) {
  const state = resumeFrom ? { ...resumeFrom, status: 'running' } : createTaskState(instruction);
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
    return runChatPassthrough({ state, instruction, llm, fetchImpl, history, onEvent, language });
  }
  const tools = createTools({ workspace, permissionSettings, requestApproval, approvalTimeoutMs });
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT + languageInstruction(language) + commentLanguageInstruction(language) },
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
        guiClient: process.platform === 'win32' ? createGuiClient() : undefined,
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
    const allowed = PHASE_TOOLS[state.phase];
    let message;
    try {
      message = await chatCompletion({
        ...llm,
        messages,
        tools: allowed.map((name) => TOOL_DEFS[name]),
        fetchImpl,
      });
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
      if (backToImplement) state.retries++;
      state.phaseSummaries[state.phase] = call.args.summary || '';
      state.phase = next;
      reply(`フェーズを ${next} に進めました。使えるツール: ${PHASE_TOOLS[next].join(', ')}`);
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
        state, text: call.args.summary || '', llm, fetchImpl, language, emit,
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

    // 通常ツール実行 + 停滞検出
    const callKey = crypto.createHash('sha256')
      .update(call.name + JSON.stringify(call.args)).digest('hex');
    let result;
    try {
      result = await tools[call.name](call.args);
    } catch (err) {
      result = { ok: false, output: `エラー: ${err.message}` };
    }
    if (result.changedFile && !state.changedFiles.includes(result.changedFile)) {
      state.changedFiles.push(result.changedFile);
    }
    if (call.name === 'run_command' && call.args.purpose === 'verify') {
      state.evidence.push({
        command: call.args.command,
        exitCode: result.exitCode,
        ok: result.ok,
        at: new Date().toISOString(),
      });
      if (!result.ok) {
        state.failures.push({ command: call.args.command, output: result.output.slice(0, 1000) });
      }
    }
    reply(result.output);
    emit('tool', { name: call.name, ok: result.ok, output: result.output.slice(0, 500) });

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
