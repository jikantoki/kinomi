// LLMの前置き・会話文が成果物ファイルに混じるのを防ぐ決定的サニタイザ。
// 方針: 自信のあるパターンだけ剥がす。判定に自信が無いものはそのまま通す
// （正当なコメントや文章を誤って消す方が事故るため）。

const CODE_EXTS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
  'py', 'java', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'go', 'rs',
  'php', 'rb', 'swift', 'kt', 'kts', 'scala', 'pl', 'lua', 'r',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'svg',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'sql',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
]);

const TEXT_EXTS = new Set(['md', 'markdown', 'txt', 'rst', 'adoc', 'text']);

// 強い前置きパターン（会話文としてほぼ確定するもの）
const PREAMBLE_PATTERNS = [
  /^(承知しました|承知いたしました|了解しました|了解です|かしこまりました|わかりました|分かりました)/,
  /^(はい[、,！!]|もちろんです|もちろん[、,！!]|いいですね|任せてください|お任せください)/,
  /^(以下が|以下に|こちらが|こちらに|次の|下記が|下記に).{0,40}(です|になります|を作成|を実装|のコード|のファイル|となります)/,
  /^(作成しました|実装しました|修正しました|変更しました|追加しました|書きました|用意しました)([。．.！!]|$)/,
  /^(コード|ファイル|実装|修正版|完成版)(は|を|が).{0,30}(以下|こちら|次のとおり|次の通り)/,
  /^(それでは|では|さて)[、,].{0,40}(作成|実装|書い|始め|進め)/,
  /^(sure|certainly|of course|absolutely|great|okay|ok)[!,.]/i,
  /^here('s| is| are)\b/i,
  /^(the following|below is|this is the (code|file|implementation))/i,
  /^i('ll| will| have|ve) (create|implement|write|fix|add|update|made|created|implemented|written)/i,
  /^let me (create|implement|write|fix|show)/i,
];

// 強い締めパターン（コードの後ろに付く説明文）
const CLOSING_PATTERNS = [
  /^(以上です|以上となります|以上が|これで完了|完了しました|できました)([。．.！!]|$)/,
  /^(ご確認ください|確認してみてください|お試しください|使ってみてください)/,
  /^(他に|ほかに|何か).{0,30}(あれば|ありましたら).{0,20}(教えて|お知らせ|声をかけ)/,
  /^(hope this helps|let me know|feel free to|this (code|implementation|file) (does|will|should))/i,
  /^(in summary|to summarize|note that|please note)/i,
];

// コメント行・コードとして成立しそうな行は会話文とみなさない
function looksLikeCodeLine(line) {
  const t = line.trim();
  if (!t) return true;
  if (/^(\/\/|#|\/\*|\*|<!--|--|;|%|\/\*\*)/.test(t)) return true; // コメント
  if (/^(import|export|from|const|let|var|function|class|def|return|if|for|while|switch|case|try|catch|public|private|protected|static|void|int|string|bool|package|using|namespace|fn|func|impl|struct|enum|interface|type|async|await|new|throw|raise|print|console\.|System\.|SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|<!DOCTYPE|<html|<head|<body|<div|<template|<script|<style|\{|\}|\[|\]|\(|\)|;|\.|@|<\?php|#!)/i.test(t)) return true;
  if (/[;{}()=<>]/.test(t) && !/[。．]$/.test(t)) return true;
  return false;
}

function isConversationalLine(line) {
  const t = line.trim();
  if (!t) return false;
  if (looksLikeCodeLine(t)) return false;
  return PREAMBLE_PATTERNS.some((p) => p.test(t)) || CLOSING_PATTERNS.some((p) => p.test(t));
}

function extOf(filePath) {
  const base = String(filePath || '').split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

// フェンスブロックを探す。戻り値: [{startLine, endLine, body}]（行index）
function findFences(lines) {
  const fences = [];
  let i = 0;
  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      const start = i;
      i += 1;
      const body = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        fences.push({ startLine: start, endLine: i, body: body.join('\n') });
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  return fences;
}

/**
 * ファイル内容からLLMの前置き・会話文・コードフェンス包みを剥がす。
 * @returns {{content: string, stripped: string[], rejected?: string}}
 */
export function sanitizeFileContent(filePath, content) {
  const original = String(content ?? '');
  const ext = extOf(filePath);
  const isCode = CODE_EXTS.has(ext);
  const isText = TEXT_EXTS.has(ext);
  if (!isCode && !isText) return { content: original, stripped: [] };
  if (!original.trim()) return { content: original, stripped: [] };

  const stripped = [];
  let text = original;
  const lines = text.split('\n');
  const fences = findFences(lines);

  if (fences.length >= 1) {
    const first = fences[0];
    const before = lines.slice(0, first.startLine).filter((l) => l.trim());
    const after = lines.slice(first.endLine + 1).filter((l) => l.trim());
    const wholeWrapped = before.length === 0 && after.length === 0 && fences.length === 1;

    if (wholeWrapped) {
      // 全体がフェンス包み（コード/テキスト共通で剥がす）
      text = first.body.endsWith('\n') || first.body === '' ? first.body : `${first.body}\n`;
      stripped.push('全体を包むコードフェンスを剥がしました');
      return finish(filePath, text, stripped, original, isCode);
    }

    if (isCode) {
      // フェンス前後が会話文（または空）なら、フェンス中身だけを採用する。
      // 前後にコードらしい行がある場合は正当な内容の可能性があるので触らない。
      const beforeOk = before.every((l) => isConversationalLine(l));
      const afterOk = after.every((l) => isConversationalLine(l) || CLOSING_PATTERNS.some((p) => p.test(l.trim())));
      if (beforeOk && afterOk && fences.length === 1) {
        if (before.length) stripped.push(`フェンス前の前置き${before.length}行を剥がしました`);
        if (after.length) stripped.push(`フェンス後の説明文${after.length}行を剥がしました`);
        stripped.push('コードフェンスを剥がしました');
        text = first.body.endsWith('\n') || first.body === '' ? first.body : `${first.body}\n`;
        return finish(filePath, text, stripped, original, isCode);
      }
      return { content: original, stripped: [] };
    }
    // テキスト系で部分フェンスは正当な内容。触らない。
    return { content: original, stripped: [] };
  }

  if (!isCode) return { content: original, stripped: [] };

  // フェンス無し: 先頭の強い前置き行だけ剥がす（コード行に当たったら止まる）
  const work = text.split('\n');
  let headStripped = 0;
  while (work.length > 1) {
    const idx = work.findIndex((l) => l.trim());
    if (idx === -1) break;
    if (PREAMBLE_PATTERNS.some((p) => p.test(work[idx].trim())) && !looksLikeCodeLine(work[idx])) {
      work.splice(0, idx + 1);
      headStripped += 1;
    } else break;
  }
  if (headStripped) stripped.push(`先頭の前置き${headStripped}行を剥がしました`);

  // 末尾の強い締め行だけ剥がす
  let tailStripped = 0;
  while (work.length > 1) {
    let idx = work.length - 1;
    while (idx >= 0 && !work[idx].trim()) idx -= 1;
    if (idx <= 0) break;
    if (CLOSING_PATTERNS.some((p) => p.test(work[idx].trim())) && !looksLikeCodeLine(work[idx])) {
      work.splice(idx);
      tailStripped += 1;
    } else break;
  }
  if (tailStripped) stripped.push(`末尾の説明文${tailStripped}行を剥がしました`);

  text = work.join('\n');
  return finish(filePath, text, stripped, original, isCode);
}

function finish(filePath, text, stripped, original, isCode) {
  // コードファイルなのに中身が会話文だけ（コードらしい行が無い）なら書き込みを拒否する。
  // 「承知しました。作りますね」だけのファイルを作らせないための最後の門。
  if (isCode && original.trim()) {
    const meaningful = text.split('\n').filter((l) => l.trim());
    const hasCode = meaningful.some((l) => looksLikeCodeLine(l) && !isConversationalLine(l));
    if (!hasCode && meaningful.length > 0 && meaningful.every((l) => isConversationalLine(l))) {
      return {
        content: text,
        stripped,
        rejected: '内容が会話文のみでコードが含まれていないため書き込みを拒否しました。ファイル内容そのものだけを渡してください',
      };
    }
    if (!text.trim()) {
      return {
        content: text,
        stripped,
        rejected: '前置きを剥がした結果、内容が空になったため書き込みを拒否しました。ファイル内容そのものだけを渡してください',
      };
    }
  }
  return { content: text, stripped };
}
