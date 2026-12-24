// コードレビュー: 決定的な静的チェック + LLMレビュー（構造化JSON）。
// 静的チェックはLLMを通さずローカルで判定し、LLM指摘と合わせて返す。
import { chatCompletion } from './llm.js';

const SEVERITIES = ['high', 'medium', 'low'];

// unified diffを解析して、追加行にファイル名と新側行番号を付ける
function parseDiff(diff) {
  const files = [];
  const addedLines = [];
  let currentFile = null;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      currentFile = p === '/dev/null' ? null : p.replace(/^b\//, '');
      if (currentFile && !files.includes(currentFile)) files.push(currentFile);
      continue;
    }
    if (line.startsWith('--- ')) continue;
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith('+')) {
      additions += 1;
      addedLines.push({ file: currentFile, line: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith('-')) {
      deletions += 1;
    } else if (!line.startsWith('\\')) {
      newLine += 1;
    }
  }
  return { files, addedLines, additions, deletions };
}

const SECRET_PATTERNS = [
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, label: '秘密鍵' },
  { re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/, label: 'APIトークンらしき文字列' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{16,}/, label: 'Bearerトークンらしき文字列' },
  { re: /(?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*['"][^'"]{8,}['"]/i, label: '秘密情報らしき代入' },
];

function isTestFile(file) {
  return /(^|\/)(test|tests|__tests__|spec)\//.test(file)
    || /\.(test|spec)\.[a-z]+$/i.test(file)
    || /(^|\/)test_[^/]+\.py$/.test(file);
}

function isSourceFile(file) {
  return /\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|cpp|h|cs|php)$/i.test(file)
    && !isTestFile(file);
}

// 機械的に判定できる指摘。LLMの有無によらず常に返す。
export function staticReviewChecks(diff, { hugeLineThreshold = 1000, hugeFileThreshold = 30 } = {}) {
  const { files, addedLines, additions, deletions } = parseDiff(diff);
  const findings = [];
  const push = (file, line, severity, title, detail) =>
    findings.push({ file: file || null, line: line ?? null, severity, title, detail, source: 'static' });

  for (const { file, line, text } of addedLines) {
    for (const { re, label } of SECRET_PATTERNS) {
      if (re.test(text)) {
        // 値そのものは指摘に含めない
        push(file, line, 'high', `${label}が含まれている可能性`,
          '秘密情報をコードに直接書かず、環境変数や設定ファイル（gitignore対象）へ移してください。既にpush済みならローテーションが必要です。');
        break;
      }
    }
    if (file && !isTestFile(file) && /\bconsole\.(log|debug|trace)\s*\(/.test(text)) {
      push(file, line, 'low', 'console.log の残し', 'デバッグ出力が残っています。意図的ならロガー経由にするか、削除してください。');
    }
    if (/\bdebugger\s*;/.test(text)) {
      push(file, line, 'medium', 'debugger 文の残し', 'デバッガ停止文が残っています。');
    }
    const todo = text.match(/\b(TODO|FIXME|XXX|HACK)\b[:\s]*(.*)/);
    if (todo) {
      push(file, line, 'low', `${todo[1]} の追加`, todo[2] ? `内容: ${todo[2].slice(0, 120)}` : '未完了事項が追加されています。Issue化するか、対応してからマージしてください。');
    }
    if (/\beval\s*\(|new Function\s*\(/.test(text)) {
      push(file, line, 'medium', 'eval / new Function の使用', '任意コード実行につながるため、入力の出所と必要性を確認してください。');
    }
  }

  for (const file of files) {
    if (/(^|\/)\.env($|\.)/.test(file) && !/\.example$/.test(file)) {
      push(file, null, 'high', '.env ファイルの変更', '秘密情報を含む可能性のあるファイルがdiffに含まれています。gitignore対象か確認してください。');
    }
  }

  const changedLines = additions + deletions;
  if (changedLines > hugeLineThreshold || files.length > hugeFileThreshold) {
    push(null, null, 'medium', '巨大なdiff',
      `${files.length}ファイル / +${additions} -${deletions}行。レビュー漏れを防ぐため、分割できないか検討してください。`);
  }

  const sourceChanged = files.filter(isSourceFile);
  const testChanged = files.some(isTestFile);
  if (sourceChanged.length > 0 && !testChanged) {
    push(null, null, 'medium', 'テスト変更なしでソースを変更',
      `ソース ${sourceChanged.length}ファイルが変更されていますが、テストの追加・変更がありません。既存テストで担保できるか確認してください。`);
  }

  return findings;
}

function normalizeFinding(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const severity = SEVERITIES.includes(raw.severity) ? raw.severity : 'medium';
  const title = String(raw.title || raw.message || '').trim();
  if (!title) return null;
  const line = Number(raw.line);
  return {
    file: raw.file ? String(raw.file) : null,
    line: Number.isFinite(line) && line > 0 ? Math.trunc(line) : null,
    severity,
    title,
    detail: String(raw.detail || raw.description || '').trim(),
    source: 'llm',
  };
}

// LLM応答からJSONを取り出す。コードフェンス・前後の説明文・{findings:[...]}形式に対応。
export function extractReviewJson(content) {
  const text = String(content || '');
  const candidates = [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidates.push(fence[1]);
  // {summary, findings} 形式を先に試す（中の [] を先に拾わないため）
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(text.slice(firstBracket, lastBracket + 1));
  }
  candidates.push(text);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return { findings: parsed, summary: '' };
      if (parsed && Array.isArray(parsed.findings)) {
        return { findings: parsed.findings, summary: String(parsed.summary || '') };
      }
    } catch { /* 次の候補へ */ }
  }
  return null;
}

const REVIEW_SYSTEM_PROMPT = `あなたはコードレビュアーです。渡されたdiffをレビューし、指摘をJSONだけ で返してください。
形式: [{"file":"パス","line":行番号またはnull,"severity":"high|medium|low","title":"短い題名","detail":"理由と直し方"}]
- バグ、セキュリティ、競合状態、例外処理漏れ、仕様との食い違いを優先する
- スタイルの好みだけの指摘はしない。確信が持てない指摘は severity を下げ、detail に不確かさを示す
- 指摘が無ければ [] を返す
- JSON以外の文章を書かない`;

// diffをレビューする。llm は {baseUrl, apiKey, model} か、messagesを受け取る関数。
// llm未指定なら静的チェックのみ。LLM応答がJSONとして読めなければ生テキストをsummaryに入れる。
export async function reviewDiff({ diff, llm, fetchImpl, instructions, maxDiffChars = 60_000 } = {}) {
  const staticFindings = staticReviewChecks(diff || '');
  if (!llm) {
    return {
      findings: staticFindings,
      staticFindings,
      llmFindings: [],
      summary: 'LLM未指定のため静的チェックのみ実施しました。',
    };
  }
  const truncated = String(diff || '').length > maxDiffChars;
  const diffText = truncated ? String(diff).slice(0, maxDiffChars) : String(diff || '');
  const messages = [
    { role: 'system', content: REVIEW_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        instructions ? `追加の観点: ${instructions}` : '',
        truncated ? `（diffは先頭${maxDiffChars}文字に切り詰められています）` : '',
        '```diff',
        diffText,
        '```',
      ].filter(Boolean).join('\n'),
    },
  ];
  const message = typeof llm === 'function'
    ? await llm(messages)
    : await chatCompletion({ ...llm, messages, fetchImpl });
  const content = typeof message === 'string' ? message : (message?.content || '');
  const extracted = extractReviewJson(content);
  if (!extracted) {
    return {
      findings: staticFindings,
      staticFindings,
      llmFindings: [],
      summary: content.trim(),
      parseFailed: true,
    };
  }
  const llmFindings = extracted.findings.map(normalizeFinding).filter(Boolean);
  return {
    findings: [...staticFindings, ...llmFindings],
    staticFindings,
    llmFindings,
    summary: extracted.summary || '',
  };
}

const SEVERITY_LABEL = { high: '🔴 high', medium: '🟡 medium', low: '🔵 low' };

// findings配列、またはreviewDiffの戻り値をMarkdown化する（PRコメント等にそのまま貼れる形）。
export function formatReview(input) {
  const findings = Array.isArray(input) ? input : (input?.findings || []);
  const summary = Array.isArray(input) ? '' : (input?.summary || '');
  const lines = ['## コードレビュー', ''];
  if (summary) lines.push(summary, '');
  if (findings.length === 0) {
    lines.push('指摘はありません。');
    return lines.join('\n');
  }
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
  lines.push(`指摘 ${findings.length}件（high ${counts.high} / medium ${counts.medium} / low ${counts.low}）`, '');
  const sorted = [...findings].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  for (const f of sorted) {
    const place = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : '（全体）';
    lines.push(`- ${SEVERITY_LABEL[f.severity] || f.severity} ${place} **${f.title}**${f.source === 'static' ? '（静的チェック）' : ''}`);
    if (f.detail) lines.push(`  - ${f.detail}`);
  }
  return lines.join('\n');
}
