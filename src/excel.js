// .xlsx を依存なしで読む（zip自前パース + zlib inflateRaw + XML簡易パース）
// Excel方眼紙設計書の「構造」側: セル値・結合セル・列幅・行高を取り出す。
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---- zip ----
function parseZip(buffer) {
  // End of Central Directory を末尾から探す
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('xlsxとして読めません: zipの終端が見つかりません');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    // ローカルヘッダから実データ位置を求める
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + compSize);
    files.set(name, { method, comp });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: () => [...files.keys()],
    read(name) {
      const entry = files.get(name);
      if (!entry) return null;
      if (entry.method === 0) return Buffer.from(entry.comp);
      if (entry.method === 8) return zlib.inflateRawSync(entry.comp);
      throw new Error(`未対応のzip圧縮方式: ${entry.method} (${name})`);
    },
    text(name) {
      const buf = this.read(name);
      return buf ? buf.toString('utf8') : null;
    },
  };
}

// ---- XML簡易ヘルパー ----
export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function attrs(tag) {
  const out = {};
  const re = /([\w:.-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(tag))) out[m[1]] = decodeEntities(m[2]);
  return out;
}

function colLettersToNumber(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function parseCellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(ref || '');
  if (!m) return { row: 0, col: 0 };
  return { col: colLettersToNumber(m[1]), row: Number(m[2]) };
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    const texts = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeEntities(t[1]));
    strings.push(texts.join(''));
  }
  return strings;
}

function parseSheet(xml, sharedStrings) {
  const cells = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g;
  const rows = {};
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const rowAttrs = attrs(rm[1] || rm[3] || '');
    const rowNum = Number(rowAttrs.r || 0);
    if (rowAttrs.ht) rows[rowNum] = { height: Number(rowAttrs.ht) };
    const inner = rm[2] || '';
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(inner))) {
      const a = attrs(cm[1]);
      const body = cm[2] || '';
      const ref = a.r || '';
      const { row, col } = parseCellRef(ref);
      let value = '';
      const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
      const isMatch = /<is>([\s\S]*?)<\/is>/.exec(body);
      if (a.t === 's' && vMatch) {
        value = sharedStrings[Number(vMatch[1])] ?? '';
      } else if (a.t === 'inlineStr' && isMatch) {
        value = [...isMatch[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeEntities(t[1])).join('');
      } else if (vMatch) {
        value = decodeEntities(vMatch[1]);
        if (a.t === 'b') value = value === '1' ? 'TRUE' : 'FALSE';
      }
      if (value !== '' || ref) cells.push({ ref, row: row || rowNum, col, value });
    }
  }
  const merged = [...xml.matchAll(/<mergeCell\b([^>]*)\/>/g)]
    .map((m) => attrs(m[1]).ref).filter(Boolean);
  const cols = {};
  for (const m of xml.matchAll(/<col\b([^>]*)\/>/g)) {
    const a = attrs(m[1]);
    const min = Number(a.min || 0);
    const max = Number(a.max || min);
    const width = Number(a.width || 0);
    for (let c = min; c <= max && c > 0; c++) cols[c] = { width };
  }
  return { cells: cells.filter((c) => c.value !== ''), merged, cols, rows };
}

// buffer | path -> { sheets: [{ name, cells, merged, cols, rows }] }
export function readXlsx(input) {
  const buffer = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const zip = parseZip(buffer);
  const sharedStrings = parseSharedStrings(zip.text('xl/sharedStrings.xml'));
  const workbook = zip.text('xl/workbook.xml');
  if (!workbook) throw new Error('xlsxとして読めません: xl/workbook.xml がありません');
  const relsXml = zip.text('xl/_rels/workbook.xml.rels') || '';
  const rels = {};
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
    const a = attrs(m[1]);
    if (a.Id && a.Target) rels[a.Id] = a.Target;
  }
  const sheets = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*)\/>/g)) {
    const a = attrs(m[1]);
    const target = rels[a['r:id']] || `worksheets/sheet${sheets.length + 1}.xml`;
    const pathInZip = target.startsWith('/') ? target.slice(1)
      : target.startsWith('xl/') ? target : `xl/${target.replace(/^\.\//, '')}`;
    const xml = zip.text(pathInZip);
    if (!xml) continue;
    sheets.push({ name: a.name || `Sheet${sheets.length + 1}`, ...parseSheet(xml, sharedStrings) });
  }
  return { sheets };
}

// 仕様チェックリスト文字列（機械判定できる条件へ落とす前段）
export function sheetsToChecklist(sheets, { maxItemsPerSheet = 500 } = {}) {
  const lines = [];
  for (const sheet of sheets) {
    lines.push(`## ${sheet.name}`);
    const byRow = new Map();
    for (const cell of sheet.cells) {
      if (!byRow.has(cell.row)) byRow.set(cell.row, []);
      byRow.get(cell.row).push(cell);
    }
    let count = 0;
    for (const row of [...byRow.keys()].sort((a, b) => a - b)) {
      const rowCells = byRow.get(row).sort((a, b) => a.col - b.col);
      const text = rowCells.map((c) => String(c.value).trim()).filter(Boolean).join(' | ');
      if (!text) continue;
      lines.push(`- [ ] ${sheet.name}!${rowCells[0].ref}: ${text}`);
      if (++count >= maxItemsPerSheet) {
        lines.push(`- （以降省略: ${sheet.name} は項目数が多い）`);
        break;
      }
    }
    if (sheet.merged.length) lines.push(`- 結合セル: ${sheet.merged.join(', ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// モック照合用のグリッドHTML（列幅・行高・結合を反映した表）
export function sheetToHtml(sheet) {
  const maxRow = Math.max(1, ...sheet.cells.map((c) => c.row));
  const maxCol = Math.max(1, ...sheet.cells.map((c) => c.col));
  const cellMap = new Map(sheet.cells.map((c) => [`${c.row},${c.col}`, c]));
  const spans = new Map();
  const covered = new Set();
  for (const ref of sheet.merged) {
    const [start, end] = ref.split(':');
    if (!end) continue;
    const s = parseCellRef(start);
    const e = parseCellRef(end);
    spans.set(`${s.row},${s.col}`, { colspan: e.col - s.col + 1, rowspan: e.row - s.row + 1 });
    for (let r = s.row; r <= e.row; r++) {
      for (let c = s.col; c <= e.col; c++) {
        if (r !== s.row || c !== s.col) covered.add(`${r},${c}`);
      }
    }
  }
  const colGroup = Array.from({ length: maxCol }, (_, i) => {
    const w = sheet.cols[i + 1]?.width;
    return `<col${w ? ` style="width:${Math.round(w * 7)}px"` : ''}>`;
  }).join('');
  const bodyRows = [];
  for (let r = 1; r <= maxRow; r++) {
    const h = sheet.rows[r]?.height;
    const tds = [];
    for (let c = 1; c <= maxCol; c++) {
      if (covered.has(`${r},${c}`)) continue;
      const cell = cellMap.get(`${r},${c}`);
      const span = spans.get(`${r},${c}`);
      const spanAttrs = span ? ` colspan="${span.colspan}" rowspan="${span.rowspan}"` : '';
      tds.push(`<td${spanAttrs}>${cell ? escapeHtml(cell.value) : ''}</td>`);
    }
    bodyRows.push(`<tr${h ? ` style="height:${Math.round(h * 1.33)}px"` : ''}>${tds.join('')}</tr>`);
  }
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><title>${escapeHtml(sheet.name)}</title>` +
    '<style>table{border-collapse:collapse;font-family:sans-serif;font-size:13px}td{border:1px solid #ccc;padding:2px 6px;white-space:pre-wrap;vertical-align:top}</style></head>' +
    `<body><table><colgroup>${colGroup}</colgroup>${bodyRows.join('')}</table></body></html>`;
}
