// ファイル添付のコンテキスト化。
// Office / PDF / テキスト / ソース / 音声(wav・mp3) を、LLMへ渡せるテキストへ変換する。
// 依存追加なし: zipは自前パース（excel.jsと同方式）、PDFは簡易抽出、
// 音声の文字起こしは voice.js 互換のSTTアダプタ（{recognize(file)}）を注入する。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readXlsx, decodeEntities } from './excel.js';
import { detectImageType } from './uploads.js';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_CONTEXT_CHARS = 20000;

export class AttachmentError extends Error {
  constructor(message, { code = 'invalid_attachment' } = {}) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

const OFFICE_EXTS = new Set(['xlsx', 'docx', 'pptx']);
const AUDIO_EXTS = new Set(['wav', 'mp3']);
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml',
  'toml', 'xml', 'html', 'htm', 'ini', 'cfg', 'conf', 'log', 'srt', 'vtt',
  'text', 'rst', 'tex',
]);
const SOURCE_LANGUAGES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', pyw: 'python',
  java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', groovy: 'groovy',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp', go: 'go', rs: 'rust', php: 'php', vue: 'vue',
  css: 'css', scss: 'scss', sass: 'sass', less: 'less',
  sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', bat: 'batch', cmd: 'batch',
  sql: 'sql', rb: 'ruby', swift: 'swift', lua: 'lua', r: 'r', pl: 'perl',
  hs: 'haskell', ex: 'elixir', exs: 'elixir', erl: 'erlang', dart: 'dart',
  jl: 'julia', ml: 'ocaml', fs: 'fsharp', vb: 'vbnet', asm: 'assembly', s: 'assembly',
};
const SPECIAL_SOURCE_NAMES = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  'cmakelists.txt': 'cmake',
};

function extensionOf(name) {
  return path.extname(String(name || '')).slice(1).toLowerCase();
}

function toBuffer(buffer) {
  if (Buffer.isBuffer(buffer)) return buffer;
  if (buffer instanceof Uint8Array) return Buffer.from(buffer);
  if (buffer == null) return Buffer.alloc(0);
  return Buffer.from(buffer);
}

/** NULバイトや制御文字の割合からバイナリらしいか判定する。 */
export function looksBinary(buffer) {
  const buf = toBuffer(buffer);
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.length === 0) return false;
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) suspicious++;
  }
  return suspicious / sample.length > 0.05;
}

function startsWithAscii(buffer, text, offset = 0) {
  return buffer.subarray(offset, offset + text.length).toString('ascii') === text;
}

function isZip(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
}

function isWav(buffer) {
  return buffer.length >= 12 && startsWithAscii(buffer, 'RIFF') && startsWithAscii(buffer, 'WAVE', 8);
}

function isMp3(buffer) {
  if (buffer.length >= 3 && startsWithAscii(buffer, 'ID3')) return true;
  // MPEGオーディオフレーム同期（11bit）+ レイヤー非予約
  return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 &&
    ((buffer[1] >> 1) & 0x03) !== 0;
}

/**
 * 添付ファイルの種類を判定する。拡張子を主とし、マジックバイトで裏を取る。
 * @returns {{kind: string, ext: string, language?: string, reason?: string}}
 */
export function classifyAttachment(name, buffer) {
  const buf = toBuffer(buffer);
  const base = path.basename(String(name || '')).toLowerCase();
  const ext = extensionOf(name);

  const image = buf.length ? detectImageType(buf) : null;
  if (image) return { kind: 'image', ext: image.ext, mime: image.mime };

  if (OFFICE_EXTS.has(ext)) {
    if (buf.length && !isZip(buf)) {
      return { kind: 'unknown', ext, reason: `.${ext} ですがOfficeファイル（zip形式）として読めません` };
    }
    return { kind: 'office', ext };
  }
  if (ext === 'pdf') {
    if (buf.length && !startsWithAscii(buf, '%PDF-')) {
      return { kind: 'unknown', ext, reason: '.pdf ですがPDFヘッダがありません' };
    }
    return { kind: 'pdf', ext };
  }
  if (AUDIO_EXTS.has(ext)) {
    if (buf.length && ext === 'wav' && !isWav(buf)) {
      return { kind: 'unknown', ext, reason: '.wav ですがRIFF/WAVEヘッダがありません' };
    }
    if (buf.length && ext === 'mp3' && !isMp3(buf)) {
      return { kind: 'unknown', ext, reason: '.mp3 ですがMP3（ID3/フレーム同期）として読めません' };
    }
    return { kind: 'audio', ext };
  }
  if (SPECIAL_SOURCE_NAMES[base]) {
    if (buf.length && looksBinary(buf)) {
      return { kind: 'unknown', ext, reason: 'バイナリファイルのようです' };
    }
    return { kind: 'source', ext, language: SPECIAL_SOURCE_NAMES[base] };
  }
  if (SOURCE_LANGUAGES[ext]) {
    if (buf.length && looksBinary(buf)) {
      return { kind: 'unknown', ext, reason: `.${ext} ですがバイナリデータを含んでいます` };
    }
    return { kind: 'source', ext, language: SOURCE_LANGUAGES[ext] };
  }
  if (TEXT_EXTS.has(ext)) {
    if (buf.length && looksBinary(buf)) {
      return { kind: 'unknown', ext, reason: `.${ext} ですがバイナリデータを含んでいます` };
    }
    return { kind: 'text', ext };
  }
  if (!ext && buf.length && !looksBinary(buf)) {
    return { kind: 'text', ext };
  }
  return {
    kind: 'unknown',
    ext,
    reason: ext
      ? `対応していない拡張子です: .${ext}`
      : '拡張子がなく、テキストとも判定できません',
  };
}

// ---- zip（docx/pptx用。excel.jsと同方式の自前パース） ----
function parseZip(buffer, label) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new AttachmentError(`${label}として読めません: zipの終端が見つかりません`, { code: 'broken_office' });
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    files.set(name, { method, comp: buffer.subarray(dataStart, dataStart + compSize) });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: () => [...files.keys()],
    text(name) {
      const entry = files.get(name);
      if (!entry) return null;
      if (entry.method === 0) return Buffer.from(entry.comp).toString('utf8');
      if (entry.method === 8) return zlib.inflateRawSync(entry.comp).toString('utf8');
      throw new AttachmentError(`未対応のzip圧縮方式: ${entry.method} (${name})`, { code: 'broken_office' });
    },
  };
}

/** XML断片から指定タグのテキストを順に集める。 */
function collectTagText(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  return [...xml.matchAll(re)].map((m) => decodeEntities(m[1]));
}

function extractDocx(buffer) {
  const zip = parseZip(buffer, 'docx');
  const xml = zip.text('word/document.xml');
  if (!xml) throw new AttachmentError('docxとして読めません: word/document.xml がありません', { code: 'broken_office' });
  const paragraphs = [];
  for (const m of xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g)) {
    const inner = m[1] || '';
    const parts = [];
    // w:t / w:tab / w:br を出現順に処理する
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab(?:\s[^>]*)?\/>|<w:br(?:\s[^>]*)?\/>/g;
    for (const t of inner.matchAll(tokenRe)) {
      if (t[1] !== undefined) parts.push(decodeEntities(t[1]));
      else if (t[0].startsWith('<w:tab')) parts.push('\t');
      else parts.push('\n');
    }
    paragraphs.push(parts.join(''));
  }
  const text = paragraphs.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, meta: { paragraphs: paragraphs.length } };
}

function extractPptx(buffer) {
  const zip = parseZip(buffer, 'pptx');
  const slideNames = zip.names()
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  if (!slideNames.length) {
    throw new AttachmentError('pptxとして読めません: ppt/slides/slide*.xml がありません', { code: 'broken_office' });
  }
  const sections = slideNames.map((name, i) => {
    const xml = zip.text(name) || '';
    const lines = [];
    for (const m of xml.matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g)) {
      const line = collectTagText(m[1], 'a:t').join('');
      if (line.trim()) lines.push(line);
    }
    return `## スライド ${i + 1}\n${lines.join('\n')}`;
  });
  return { text: sections.join('\n\n'), meta: { slides: slideNames.length } };
}

function extractXlsx(buffer) {
  const { sheets } = readXlsx(buffer);
  let cellCount = 0;
  const sections = sheets.map((sheet) => {
    const byRow = new Map();
    for (const cell of sheet.cells) {
      cellCount++;
      if (!byRow.has(cell.row)) byRow.set(cell.row, []);
      byRow.get(cell.row).push(cell);
    }
    const lines = [...byRow.keys()].sort((a, b) => a - b).map((row) =>
      byRow.get(row).sort((a, b) => a.col - b.col).map((c) => String(c.value)).join('\t'));
    return `## シート: ${sheet.name}\n${lines.join('\n')}`;
  });
  return {
    text: sections.join('\n\n'),
    meta: { sheets: sheets.map((s) => s.name), cells: cellCount },
  };
}

// ---- PDF簡易抽出 ----
function decodePdfString(raw) {
  // raw は括弧の中身（エスケープ含む、latin1文字列）
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      const escapes = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (next in escapes) bytes.push(escapes[next]);
      else if (next >= '0' && next <= '7') {
        let oct = next;
        while (oct.length < 3 && raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else if (next !== '\n' && next !== '\r') {
        bytes.push(next.charCodeAt(0) & 0xff);
      }
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  const buf = Buffer.from(bytes);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  return buf.toString('utf8');
}

function decodePdfHex(hex) {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  return buf.toString('utf8');
}

function extractTextFromContentStream(content) {
  const out = [];
  // (文字列) Tj / ' / " 、<hex> Tj 、[ (文字列) 数値 ... ] TJ
  const tokenRe = /\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]+)>\s*Tj|\[((?:\((?:\\.|[^()\\])*\)|<[0-9a-fA-F\s]+>|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ|\bT\*|\bET\b/g;
  for (const m of content.matchAll(tokenRe)) {
    const token = m[0];
    if (token === 'T*' || token === 'ET') {
      out.push('\n');
    } else if (m[2] !== undefined) {
      // TJ配列: 文字列を連結し、大きな負のカーニングで空白を入れる
      const inner = m[2];
      const partRe = /\((?:\\.|[^()\\])*\)|<([0-9a-fA-F\s]+)>|(-?\d+(?:\.\d+)?)/g;
      for (const part of inner.matchAll(partRe)) {
        if (part[0].startsWith('(')) out.push(decodePdfString(part[0].slice(1, -1)));
        else if (part[1] !== undefined) out.push(decodePdfHex(part[1]));
        else if (part[2] !== undefined && Number(part[2]) < -200) out.push(' ');
      }
    } else if (m[1] !== undefined) {
      out.push(decodePdfHex(m[1]));
    } else {
      const str = /\((?:\\.|[^()\\])*\)/.exec(token)[0];
      out.push(decodePdfString(str.slice(1, -1)));
      if (token.endsWith("'") || token.endsWith('"')) out.push('\n');
    }
  }
  return out.join('');
}

/** PDFから簡易テキスト抽出する。取れなければ空文字。 */
export function extractPdfText(buffer) {
  const buf = toBuffer(buffer);
  const latin = buf.toString('latin1');
  const texts = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (const m of latin.matchAll(streamRe)) {
    const raw = Buffer.from(m[1], 'latin1');
    let content = null;
    try {
      content = zlib.inflateSync(raw).toString('latin1');
    } catch {
      // 非圧縮ストリームはそのまま使う（Tj/TJが無ければ後で捨てられる）
      content = m[1];
    }
    if (!/\b(?:Tj|TJ)\b/.test(content)) continue;
    const text = extractTextFromContentStream(content).trim();
    if (text) texts.push(text);
  }
  return texts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---- テキストデコード ----
/** BOM・UTF-8・Shift_JISを判定してデコードする。 */
export function decodeTextBuffer(buffer) {
  const buf = toBuffer(buffer);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('shift_jis').decode(buf), encoding: 'shift_jis' };
  }
}

// ---- 音声メタデータ ----
/** WAVヘッダ（fmt/dataチャンク）を解析する。読めなければ null。 */
export function parseWavHeader(buffer) {
  const buf = toBuffer(buffer);
  if (!isWav(buf)) return null;
  let offset = 12;
  let fmt = null;
  let dataBytes = null;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataBytes = Math.min(size, Math.max(0, buf.length - body));
      if (fmt) break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt) return null;
  const durationSec = fmt.byteRate > 0 && dataBytes != null
    ? Math.round((dataBytes / fmt.byteRate) * 100) / 100
    : null;
  return { ...fmt, dataBytes, durationSec };
}

async function transcribe(buffer, ext, stt) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kinomi-attachment-'));
  const file = path.join(dir, `audio.${ext || 'bin'}`);
  try {
    await fs.writeFile(file, buffer);
    const result = typeof stt === 'function' ? await stt(file) : await stt.recognize(file);
    return String(typeof result === 'string' ? result : result?.text ?? '').trim();
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 添付ファイルをコンテキスト用テキストへ変換する。
 * @param {{name: string, buffer: Buffer|Uint8Array}} input
 * @param {{maxChars?: number, maxBytes?: number, stt?: object|Function}} [options]
 *   stt は voice.js 互換の {recognize(file)}（または関数）。音声の文字起こしに使う。
 * @returns {Promise<{kind: string, name: string, text: string, truncated: boolean,
 *   totalChars: number, meta: object}>}
 */
export async function extractContext({ name = '', buffer } = {}, {
  maxChars = DEFAULT_MAX_CONTEXT_CHARS,
  maxBytes = MAX_ATTACHMENT_BYTES,
  stt = null,
} = {}) {
  const buf = toBuffer(buffer);
  const displayName = path.basename(String(name || 'attachment'));
  if (buf.length === 0) {
    throw new AttachmentError('ファイルが空です', { code: 'empty_attachment' });
  }
  if (buf.length > maxBytes) {
    throw new AttachmentError(
      `ファイルが大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB、受信 ${(buf.length / 1024 / 1024).toFixed(1)}MB）`,
      { code: 'attachment_too_large' },
    );
  }
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new AttachmentError('maxChars は正の数が必要です', { code: 'invalid_option' });
  }

  const classified = classifyAttachment(displayName, buf);
  if (classified.kind === 'unknown') {
    throw new AttachmentError(classified.reason || '対応していないファイルです', {
      code: 'unsupported_attachment',
    });
  }

  const meta = { sizeBytes: buf.length, ext: classified.ext };
  if (classified.language) meta.language = classified.language;
  let text = '';

  switch (classified.kind) {
    case 'image': {
      meta.mime = classified.mime;
      meta.note = '画像はテキスト化せず、保存パスをエージェントへ渡してください';
      break;
    }
    case 'office': {
      const extracted = classified.ext === 'xlsx' ? extractXlsx(buf)
        : classified.ext === 'docx' ? extractDocx(buf)
          : extractPptx(buf);
      text = extracted.text;
      Object.assign(meta, extracted.meta);
      break;
    }
    case 'pdf': {
      text = extractPdfText(buf);
      if (!text) {
        meta.note = 'PDFからテキストを抽出できませんでした（画像PDFや特殊なフォントの可能性があります）';
      }
      break;
    }
    case 'text':
    case 'source': {
      const decoded = decodeTextBuffer(buf);
      text = decoded.text;
      meta.encoding = decoded.encoding;
      meta.lines = text === '' ? 0 : text.split('\n').length;
      break;
    }
    case 'audio': {
      if (classified.ext === 'wav') {
        const wav = parseWavHeader(buf);
        if (wav) Object.assign(meta, wav);
      }
      if (stt && (typeof stt === 'function' || typeof stt.recognize === 'function')) {
        try {
          text = await transcribe(buf, classified.ext, stt);
          meta.transcribed = true;
          if (!text) meta.note = '文字起こし結果が空でした';
        } catch (err) {
          meta.transcribed = false;
          meta.note = `文字起こしに失敗しました: ${err.message}`;
        }
      } else {
        meta.note = '文字起こし未設定';
      }
      break;
    }
    default:
      throw new AttachmentError('対応していないファイルです', { code: 'unsupported_attachment' });
  }

  const totalChars = text.length;
  const truncated = totalChars > maxChars;
  return {
    kind: classified.kind,
    name: displayName,
    text: truncated ? text.slice(0, maxChars) : text,
    truncated,
    totalChars,
    meta,
  };
}
