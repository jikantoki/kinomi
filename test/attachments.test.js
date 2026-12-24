import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import {
  classifyAttachment,
  extractContext,
  parseWavHeader,
  MAX_ATTACHMENT_BYTES,
} from '../src/attachments.js';

// 最小zipをテスト内で組み立てる（excel-web.test.jsと同方式）
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content, deflate } of entries) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const comp = deflate ? zlib.deflateRawSync(data) : data;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function buildXlsx() {
  return buildZip([
    {
      name: 'xl/workbook.xml',
      content: '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="見積" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<?xml version="1.0"?><Relationships>' +
        '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      content: '<?xml version="1.0"?><sst><si><t>品目</t></si><si><t>単価</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      deflate: true,
      content: '<?xml version="1.0"?><worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>りんご</t></is></c><c r="B2"><v>150</v></c></row>' +
        '</sheetData></worksheet>',
    },
  ]);
}

function buildDocx() {
  return buildZip([
    {
      name: 'word/document.xml',
      deflate: true,
      content: '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        '<w:p><w:r><w:t>見出し &amp; 概要</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>本文です。</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>タブ後</w:t></w:r></w:p>' +
        '<w:p/>' +
        '<w:p><w:r><w:t>最終段落</w:t></w:r></w:p>' +
        '</w:body></w:document>',
    },
  ]);
}

function buildPptx() {
  const slide = (title, body) =>
    '<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    `<a:p><a:r><a:t>${title}</a:t></a:r></a:p>` +
    `<a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:sld>`;
  return buildZip([
    { name: 'ppt/slides/slide2.xml', content: slide('2枚目', 'まとめ') },
    { name: 'ppt/slides/slide1.xml', deflate: true, content: slide('表紙', 'Kinomi紹介') },
    { name: 'ppt/slides/_rels/slide1.xml.rels', content: '<Relationships/>' },
  ]);
}

function buildPdf() {
  const content = 'BT /F1 12 Tf (Hello PDF) Tj T* [(Kinomi) -300 (context)] TJ ET';
  const compressed = zlib.deflateSync(Buffer.from(content, 'latin1'));
  const head = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Length ' + compressed.length + ' /Filter /FlateDecode >>\nstream\n',
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  return Buffer.concat([head, compressed, tail]);
}

function buildWav({ sampleRate = 16000, channels = 1, bitsPerSample = 16, seconds = 2 } = {}) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const dataBytes = byteRate * seconds;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const MP3 = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.from([0xff, 0xfb, 0x90, 0x00]),
  Buffer.alloc(100),
]);

test('分類: office/text/source/audio/pdf/image/unknown', () => {
  assert.equal(classifyAttachment('a.xlsx', buildXlsx()).kind, 'office');
  assert.equal(classifyAttachment('a.docx', buildDocx()).kind, 'office');
  assert.equal(classifyAttachment('a.pptx', buildPptx()).kind, 'office');
  assert.equal(classifyAttachment('a.pdf', buildPdf()).kind, 'pdf');
  assert.equal(classifyAttachment('a.wav', buildWav()).kind, 'audio');
  assert.equal(classifyAttachment('a.mp3', MP3).kind, 'audio');
  assert.equal(classifyAttachment('memo.md', Buffer.from('# hi')).kind, 'text');
  assert.equal(classifyAttachment('data.csv', Buffer.from('a,b')).kind, 'text');
  const js = classifyAttachment('main.ts', Buffer.from('const x = 1;'));
  assert.equal(js.kind, 'source');
  assert.equal(js.language, 'typescript');
  assert.equal(classifyAttachment('Dockerfile', Buffer.from('FROM node')).language, 'dockerfile');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.equal(classifyAttachment('shot.png', png).kind, 'image');
  // 拡張子と実形式の不一致・バイナリはunknown（理由付き）
  const fake = classifyAttachment('fake.docx', Buffer.from('ただのテキスト'));
  assert.equal(fake.kind, 'unknown');
  assert.match(fake.reason, /zip/);
  const binary = classifyAttachment('a.js', Buffer.from([0x00, 0x01, 0x02, 0x00]));
  assert.equal(binary.kind, 'unknown');
  assert.match(binary.reason, /バイナリ/);
  assert.equal(classifyAttachment('a.exe', Buffer.from('MZ')).kind, 'unknown');
});

test('xlsx: シート毎にテキスト化', async () => {
  const result = await extractContext({ name: '見積.xlsx', buffer: buildXlsx() });
  assert.equal(result.kind, 'office');
  assert.match(result.text, /## シート: 見積/);
  assert.match(result.text, /品目\t単価/);
  assert.match(result.text, /りんご\t150/);
  assert.deepEqual(result.meta.sheets, ['見積']);
  assert.equal(result.truncated, false);
});

test('docx: 段落テキスト抽出', async () => {
  const result = await extractContext({ name: 'doc.docx', buffer: buildDocx() });
  assert.equal(result.kind, 'office');
  assert.match(result.text, /見出し & 概要/);
  assert.match(result.text, /本文です。\tタブ後/);
  assert.match(result.text, /最終段落/);
  assert.equal(result.meta.paragraphs, 4);
});

test('pptx: スライド順にテキスト抽出', async () => {
  const result = await extractContext({ name: 'deck.pptx', buffer: buildPptx() });
  assert.equal(result.kind, 'office');
  assert.equal(result.meta.slides, 2);
  assert.ok(result.text.indexOf('表紙') < result.text.indexOf('2枚目'));
  assert.match(result.text, /## スライド 1\n表紙\nKinomi紹介/);
  assert.match(result.text, /## スライド 2\n2枚目\nまとめ/);
});

test('pdf: FlateDecodeストリームからTj/TJ抽出、取れなければnote', async () => {
  const result = await extractContext({ name: 'a.pdf', buffer: buildPdf() });
  assert.equal(result.kind, 'pdf');
  assert.match(result.text, /Hello PDF/);
  assert.match(result.text, /Kinomi context/);

  const empty = await extractContext({
    name: 'scan.pdf',
    buffer: Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'),
  });
  assert.equal(empty.text, '');
  assert.match(empty.meta.note, /抽出できませんでした/);
});

test('text/source: BOM・Shift_JIS・行数・切り詰め', async () => {
  const bom = await extractContext({
    name: 'a.txt',
    buffer: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('一行目\n二行目')]),
  });
  assert.equal(bom.text, '一行目\n二行目');
  assert.equal(bom.meta.encoding, 'utf-8');
  assert.equal(bom.meta.lines, 2);

  // 「こんにちは」のShift_JISバイト列
  const sjis = await extractContext({
    name: 'a.txt',
    buffer: Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]),
  });
  assert.equal(sjis.text, 'こんにちは');
  assert.equal(sjis.meta.encoding, 'shift_jis');

  const long = await extractContext(
    { name: 'main.py', buffer: Buffer.from('x'.repeat(100)) },
    { maxChars: 10 },
  );
  assert.equal(long.kind, 'source');
  assert.equal(long.meta.language, 'python');
  assert.equal(long.text.length, 10);
  assert.equal(long.totalChars, 100);
  assert.equal(long.truncated, true);
});

test('wav: ヘッダ解析（時間・サンプルレート）', async () => {
  const wav = buildWav({ sampleRate: 16000, seconds: 2 });
  const header = parseWavHeader(wav);
  assert.equal(header.sampleRate, 16000);
  assert.equal(header.channels, 1);
  assert.equal(header.bitsPerSample, 16);
  assert.equal(header.durationSec, 2);

  const result = await extractContext({ name: 'voice.wav', buffer: wav });
  assert.equal(result.kind, 'audio');
  assert.equal(result.meta.durationSec, 2);
  assert.equal(result.meta.sampleRate, 16000);
  assert.equal(result.text, '');
  assert.equal(result.meta.note, '文字起こし未設定');
});

test('audio: STTモックで文字起こし（wav/mp3）', async () => {
  const seen = [];
  const stt = {
    recognize: async (file) => {
      seen.push({ file, size: fs.statSync(file).size });
      return '文字起こし結果です';
    },
  };
  const wav = buildWav();
  const fromWav = await extractContext({ name: 'voice.wav', buffer: wav }, { stt });
  assert.equal(fromWav.text, '文字起こし結果です');
  assert.equal(fromWav.meta.transcribed, true);
  assert.match(seen[0].file, /\.wav$/);
  assert.equal(seen[0].size, wav.length);
  assert.equal(fs.existsSync(seen[0].file), false, '一時ファイルは削除される');

  const fromMp3 = await extractContext({ name: 'song.mp3', buffer: MP3 }, { stt });
  assert.equal(fromMp3.text, '文字起こし結果です');
  assert.match(seen[1].file, /\.mp3$/);

  const noStt = await extractContext({ name: 'song.mp3', buffer: MP3 });
  assert.equal(noStt.meta.note, '文字起こし未設定');
  assert.equal(noStt.meta.sizeBytes, MP3.length);
});

test('上限・空・未対応はエラー理由付き', async () => {
  assert.equal(MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024);
  await assert.rejects(
    extractContext({ name: 'a.txt', buffer: Buffer.alloc(1024) }, { maxBytes: 512 }),
    /大きすぎます/,
  );
  await assert.rejects(extractContext({ name: 'a.txt', buffer: Buffer.alloc(0) }), /空です/);
  await assert.rejects(
    extractContext({ name: 'a.bin', buffer: Buffer.from([0x00, 0x01, 0x02]) }),
    /対応していない拡張子/,
  );
});
