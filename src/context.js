// コンテキスト圧縮: 履歴が上限に近づいたら古い分を要約へ置き換える。
// 要約生成は接続中のLLMを使い、失敗時は古いツール出力の切り詰めで安全側に倒す。
// 元の履歴はアーカイブへ残し、件数と文字数に上限を設けて肥大を防ぐ。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chatCompletion, estimateTokens } from './llm.js';

export const DEFAULT_CONTEXT_SETTINGS = {
  enabled: true, // 自動圧縮の有効／無効
  limitTokens: 32768, // コンテキスト上限（推定トークン）
  thresholdPercent: 75, // 上限に対する自動圧縮しきい値（%）
  keepRecent: 6, // 原文のまま保持する直近メッセージ数
  archiveMaxEntries: 20, // アーカイブ保持件数の上限
  archiveMaxChars: 200000, // アーカイブ合計文字数の上限
};

export function normalizeContextSettings(value = {}) {
  const v = value && typeof value === 'object' ? value : {};
  const num = (x, fallback, min, max) => {
    const n = Number(x);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
  };
  return {
    enabled: v.enabled !== false,
    limitTokens: num(v.limitTokens, DEFAULT_CONTEXT_SETTINGS.limitTokens, 1024, 2000000),
    thresholdPercent: num(v.thresholdPercent, DEFAULT_CONTEXT_SETTINGS.thresholdPercent, 10, 100),
    keepRecent: num(v.keepRecent, DEFAULT_CONTEXT_SETTINGS.keepRecent, 0, 100),
    archiveMaxEntries: num(v.archiveMaxEntries, DEFAULT_CONTEXT_SETTINGS.archiveMaxEntries, 0, 200),
    archiveMaxChars: num(v.archiveMaxChars, DEFAULT_CONTEXT_SETTINGS.archiveMaxChars, 0, 5000000),
  };
}

function messageText(message) {
  const content = typeof message?.content === 'string' ? message.content : '';
  const calls = message?.tool_calls ? JSON.stringify(message.tool_calls) : '';
  return content + calls;
}

export function estimateMessagesTokens(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .reduce((sum, m) => sum + estimateTokens(messageText(m)) + 4, 0);
}

export function contextUsage(messages = [], settings = {}) {
  const s = normalizeContextSettings(settings);
  const usedTokens = estimateMessagesTokens(messages);
  const thresholdTokens = Math.floor(s.limitTokens * s.thresholdPercent / 100);
  return {
    usedTokens,
    limitTokens: s.limitTokens,
    thresholdPercent: s.thresholdPercent,
    thresholdTokens,
    percent: s.limitTokens > 0 ? Math.round(usedTokens / s.limitTokens * 1000) / 10 : 0,
    messageCount: Array.isArray(messages) ? messages.length : 0,
    overThreshold: usedTokens >= thresholdTokens,
    enabled: s.enabled,
  };
}

export function shouldAutoCompact(messages = [], settings = {}) {
  const s = normalizeContextSettings(settings);
  if (!s.enabled) return false;
  return contextUsage(messages, s).overThreshold;
}

// 圧縮対象と保持対象へ分ける。system と最初の user（タスク指示）は保持し、
// 直近 keepRecent 件も原文保持する。tool 結果だけが保持側に残って
// 対応する assistant の tool_calls が要約側へ行く形は避ける。
export function splitForCompaction(messages = [], settings = {}, { preserveFirstUser = true } = {}) {
  const s = normalizeContextSettings(settings);
  const list = Array.isArray(messages) ? messages : [];
  const head = [];
  let start = 0;
  if (list[0]?.role === 'system') { head.push(list[0]); start = 1; }
  if (preserveFirstUser && list[start]?.role === 'user') { head.push(list[start]); start += 1; }
  const rest = list.slice(start);
  let keepCount = Math.min(s.keepRecent, rest.length);
  // 保持側の先頭が tool 結果なら、その呼び出し元も保持側へ寄せる。
  while (keepCount < rest.length && rest[rest.length - keepCount]?.role === 'tool') keepCount += 1;
  const target = rest.slice(0, rest.length - keepCount);
  const recent = rest.slice(rest.length - keepCount);
  return { head, target, recent };
}

const SUMMARY_PROMPT = `あなたは会話・作業履歴の要約者です。与えられた古い履歴を、後続の作業が続けられる要約に置き換えてください。
必ず残すもの:
- 決定事項とその理由
- 未完了タスクと次の一手
- 対象ファイル／リポジトリ／ブランチ等の識別子
- 重要な制約・禁止事項・承認範囲
- 検証結果（件数・成否）と未確認事項
- 直近の文脈（何をしていて、どこで止まっているか）
不要なもの: 挨拶、重複したツール出力の全文、試行錯誤の細部。
箇条書き中心で簡潔に。要約本文だけを出力してください。`;

function transcriptOf(messages) {
  return messages.map((m) => {
    const role = m.role || 'user';
    const text = messageText(m).slice(0, 6000);
    return `[${role}] ${text}`;
  }).join('\n\n');
}

async function summarizeWithLlm({ llm, fetchImpl, target, summarize }) {
  if (typeof summarize === 'function') {
    const text = await summarize(target);
    if (!String(text || '').trim()) throw new Error('要約結果が空でした');
    return String(text).trim();
  }
  if (!llm?.model) throw new Error('モデル名が未設定のため要約できません');
  const message = await chatCompletion({
    ...llm,
    temperature: 0,
    messages: [
      { role: 'system', content: SUMMARY_PROMPT },
      { role: 'user', content: transcriptOf(target) },
    ],
    fetchImpl,
  });
  const text = typeof message.content === 'string' ? message.content.trim() : '';
  if (!text) throw new Error('要約結果が空でした');
  return text;
}

// 要約に失敗した場合の安全側フォールバック。履歴の構造は壊さず、
// 古いツール出力と長い本文だけを切り詰める。
export function truncateOldMessages(messages = [], { maxCharsPerMessage = 500 } = {}) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (typeof m?.content !== 'string' || m.content.length <= maxCharsPerMessage) return m;
    const head = m.content.slice(0, Math.floor(maxCharsPerMessage * 0.7));
    const tail = m.content.slice(-Math.floor(maxCharsPerMessage * 0.2));
    return {
      ...m,
      content: `${head}\n…（コンテキスト圧縮のため中略: 元${m.content.length}文字）…\n${tail}`,
    };
  });
}

// 圧縮を実行する。force=false ではしきい値未満なら何もしない。
// 戻り値: { messages, compacted, report, archiveEntry }
export async function compactMessages({
  messages = [],
  settings = {},
  llm = null,
  fetchImpl,
  summarize = null,
  force = false,
  preserveFirstUser = true,
  now = () => new Date(),
} = {}) {
  const s = normalizeContextSettings(settings);
  const before = contextUsage(messages, s);
  const baseReport = {
    beforeTokens: before.usedTokens,
    afterTokens: before.usedTokens,
    limitTokens: s.limitTokens,
    percentBefore: before.percent,
    percentAfter: before.percent,
    summarizedCount: 0,
    keptCount: before.messageCount,
    method: 'none',
    error: null,
  };
  if (!force && !shouldAutoCompact(messages, s)) {
    return { messages, compacted: false, report: baseReport, archiveEntry: null };
  }
  const { head, target, recent } = splitForCompaction(messages, s, { preserveFirstUser });
  if (target.length === 0) {
    return {
      messages, compacted: false,
      report: { ...baseReport, method: 'nothing-to-compact' },
      archiveEntry: null,
    };
  }
  let summaryText = null;
  let error = null;
  try {
    summaryText = await summarizeWithLlm({ llm, fetchImpl, target, summarize });
  } catch (err) {
    error = err.message;
  }
  let next;
  let method;
  if (summaryText) {
    method = 'summary';
    next = [
      ...head,
      {
        role: 'user',
        content: `（コンテキスト圧縮: 古い履歴${target.length}件を要約へ置き換えました。元の履歴はアーカイブに保持されています）\n\n${summaryText}`,
      },
      ...recent,
    ];
  } else {
    method = 'truncate-fallback';
    next = [...head, ...truncateOldMessages(target), ...recent];
  }
  const after = contextUsage(next, s);
  const report = {
    ...baseReport,
    afterTokens: after.usedTokens,
    percentAfter: after.percent,
    summarizedCount: target.length,
    keptCount: head.length + recent.length,
    method,
    error,
  };
  const archiveEntry = {
    id: crypto.randomUUID(),
    at: now().toISOString(),
    method,
    summarizedCount: target.length,
    beforeTokens: before.usedTokens,
    afterTokens: after.usedTokens,
    summary: summaryText,
    messages: target,
  };
  return { messages: next, compacted: true, report, archiveEntry };
}

// ---- アーカイブ保存（上限つき） ----
export function loadContextArchive(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw?.entries) ? raw : { entries: [] };
  } catch {
    return { entries: [] };
  }
}

export function appendContextArchive(file, entry, settings = {}) {
  if (!file || !entry) return null;
  const s = normalizeContextSettings(settings);
  if (s.archiveMaxEntries === 0 || s.archiveMaxChars === 0) return null;
  const data = loadContextArchive(file);
  data.entries.unshift(entry);
  // 件数と合計文字数の両方で古い分から落とす（肥大防止）。
  const totalChars = () => data.entries.reduce(
    (sum, e) => sum + JSON.stringify(e.messages || []).length + String(e.summary || '').length, 0,
  );
  while (data.entries.length > s.archiveMaxEntries) data.entries.pop();
  while (data.entries.length > 1 && totalChars() > s.archiveMaxChars) data.entries.pop();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  return { entries: data.entries.length, totalChars: totalChars() };
}

export function formatCompactionReport(report) {
  if (!report || report.method === 'none') return 'コンテキスト圧縮は不要でした';
  if (report.method === 'nothing-to-compact') return '圧縮できる古い履歴がありませんでした';
  const base = `コンテキスト圧縮（${report.method === 'summary' ? '要約' : '切り詰め'}）: `
    + `${report.summarizedCount}件を置き換え、推定 ${report.beforeTokens} → ${report.afterTokens} トークン`
    + `（上限 ${report.limitTokens} の ${report.percentBefore}% → ${report.percentAfter}%）`;
  return report.error ? `${base}。要約に失敗したため切り詰めで代替しました: ${report.error}` : base;
}
