import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readXlsx, sheetsToChecklist, sheetToHtml } from '../src/excel.js';
import { fetchWebPage } from '../src/web.js';
import { listTargets } from '../src/cdp.js';

// 最小xlsxをテスト内で組み立てる（stored + deflate混在）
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
        '<sheets><sheet name="画面設計" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<?xml version="1.0"?><Relationships>' +
        '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      content: '<?xml version="1.0"?><sst><si><t>ログイン画面</t></si><si><t>ユーザーID</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      deflate: true,
      content: '<?xml version="1.0"?><worksheet>' +
        '<cols><col min="1" max="2" width="18.5"/></cols>' +
        '<sheetData>' +
        '<row r="1" ht="30"><c r="A1" t="s"><v>0</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><t>入力欄</t></is></c><c r="C2"><v>42</v></c></row>' +
        '</sheetData>' +
        '<mergeCells><mergeCell ref="A1:B1"/></mergeCells>' +
        '</worksheet>',
    },
  ]);
}

test('xlsx: セル値・結合・列幅・行高が読める', () => {
  const { sheets } = readXlsx(buildXlsx());
  assert.equal(sheets.length, 1);
  const sheet = sheets[0];
  assert.equal(sheet.name, '画面設計');
  const byRef = Object.fromEntries(sheet.cells.map((c) => [c.ref, c]));
  assert.equal(byRef.A1.value, 'ログイン画面');
  assert.equal(byRef.A2.value, 'ユーザーID');
  assert.equal(byRef.B2.value, '入力欄');
  assert.equal(byRef.C2.value, '42');
  assert.deepEqual({ row: byRef.B2.row, col: byRef.B2.col }, { row: 2, col: 2 });
  assert.deepEqual(sheet.merged, ['A1:B1']);
  assert.equal(sheet.cols[1].width, 18.5);
  assert.equal(sheet.cols[2].width, 18.5);
  assert.equal(sheet.rows[1].height, 30);
});

test('xlsx: チェックリストとグリッドHTML生成', () => {
  const { sheets } = readXlsx(buildXlsx());
  const checklist = sheetsToChecklist(sheets);
  assert.match(checklist, /## 画面設計/);
  assert.match(checklist, /- \[ \] 画面設計!A1: ログイン画面/);
  assert.match(checklist, /ユーザーID \| 入力欄 \| 42/);
  const html = sheetToHtml(sheets[0]);
  assert.match(html, /colspan="2"/);
  assert.match(html, /ログイン画面/);
  assert.match(html, /width:130px/);
});

test('web: 静的取得でタイトル・本文・リンク抽出', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    url: 'https://example.com/page',
    text: async () => '<html><head><title>テスト &amp; ページ</title><style>x{}</style></head>' +
      '<body><script>var a=1;</script><h1>見出し</h1><p>本文です。</p>' +
      '<a href="/next">次へ</a><a href="https://other.example/x">外部</a></body></html>',
  });
  const page = await fetchWebPage('https://example.com/page', { fetchImpl });
  assert.equal(page.title, 'テスト & ページ');
  assert.match(page.text, /見出し/);
  assert.match(page.text, /本文です。/);
  assert.doesNotMatch(page.text, /var a/);
  assert.deepEqual(page.links.map((l) => l.href),
    ['https://example.com/next', 'https://other.example/x']);
  assert.equal(page.spaLikely, false);
  assert.ok(page.fetchedAt);
});

test('web: SPA判定とエラー', async () => {
  const spaFetch = async () => ({
    ok: true, status: 200, url: 'https://spa.example/',
    text: async () => '<html><head><title>App</title></head><body><div id="root"></div>' +
      '<script src="a.js"></script><script src="b.js"></script><script src="c.js"></script></body></html>',
  });
  const page = await fetchWebPage('https://spa.example/', { fetchImpl: spaFetch });
  assert.equal(page.spaLikely, true);
  await assert.rejects(
    fetchWebPage('file:///etc/passwd', { fetchImpl: spaFetch }), /http\/https/);
  await assert.rejects(
    fetchWebPage('https://example.com/', {
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }),
    }), /404/);
});

test('cdp: 接続失敗は分かりやすいエラー', async () => {
  await assert.rejects(listTargets(59999), /--remote-debugging-port=59999/);
});
