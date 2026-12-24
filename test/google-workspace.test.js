import test from 'node:test';
import assert from 'node:assert/strict';
import * as ws from '../src/google-workspace.js';
import { WORKSPACE_GOOGLE_SCOPES, DEFAULT_GOOGLE_SCOPES } from '../src/google.js';

const ok = (body, raw) => async () => ({
  ok: true, status: 200,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  arrayBuffer: async () => new TextEncoder().encode(raw ?? '').buffer,
});
const T = 'token';

test('workspaceスコープにdrive等が入り、既定は読み取り専用のまま', () => {
  assert.ok(WORKSPACE_GOOGLE_SCOPES.some((s) => s.endsWith('/drive')));
  assert.ok(WORKSPACE_GOOGLE_SCOPES.some((s) => s.endsWith('/spreadsheets')));
  assert.ok(!DEFAULT_GOOGLE_SCOPES.some((s) => s.endsWith('/drive')));
});

test('Drive一覧・検索クエリ', async () => {
  let url;
  const fetchImpl = async (u) => { url = u; return ok({ files: [{ id: '1', name: 'a' }] })(); };
  const files = await ws.searchFiles({ accessToken: T, name: "o'clock", fetchImpl });
  assert.equal(files[0].name, 'a');
  assert.match(decodeURIComponent(url.replace(/\+/g, ' ')), /name contains 'o\\'clock'/);
});

test('exportAsOffice: スプレッドシート→xlsx、ドキュメント→docx、通常ファイルはそのまま', async () => {
  const mk = (mimeType, name) => async (u) => {
    if (u.includes('/export')) return ok('', 'DATA')();
    if (u.includes('alt=media')) return ok('', 'RAW')();
    return ok({ id: 'x', name, mimeType })();
  };
  let r = await ws.exportAsOffice({ accessToken: T, id: 'x', fetchImpl: mk(ws.GOOGLE_MIME.spreadsheet, '売上') });
  assert.equal(r.fileName, '売上.xlsx'); assert.equal(r.converted, true);
  r = await ws.exportAsOffice({ accessToken: T, id: 'x', fetchImpl: mk(ws.GOOGLE_MIME.document, '議事録') });
  assert.equal(r.fileName, '議事録.docx');
  r = await ws.exportAsOffice({ accessToken: T, id: 'x', format: 'pdf', fetchImpl: mk(ws.GOOGLE_MIME.presentation, '資料') });
  assert.equal(r.fileName, '資料.pdf');
  r = await ws.exportAsOffice({ accessToken: T, id: 'x', fetchImpl: mk('image/png', 'pic.png') });
  assert.equal(r.fileName, 'pic.png'); assert.equal(r.converted, false);
  assert.equal(r.data.toString(), 'RAW');
});

test('Sheets読み書き・Docs抽出・Slides抽出', async () => {
  const calls = [];
  const fetchImpl = async (u, init) => {
    calls.push([u, init?.method]);
    if (u.includes('/values/')) return ok({ values: [['a', '1']] })();
    if (u.includes('docs.googleapis')) return ok({ title: 't', body: { content: [
      { paragraph: { elements: [{ textRun: { content: '本文\n' } }] } }] } })();
    if (u.includes('slides.googleapis')) return ok({ slides: [{ pageElements: [
      { shape: { text: { textElements: [{ textRun: { content: '題' } }] } } }] }] })();
    return ok({})();
  };
  assert.deepEqual(await ws.readValues({ accessToken: T, id: 's', range: 'A1:B2', fetchImpl }), [['a', '1']]);
  await ws.writeValues({ accessToken: T, id: 's', range: 'A1', values: [['x']], fetchImpl });
  assert.equal((await ws.getDocument({ accessToken: T, id: 'd', fetchImpl })).text, '本文\n');
  const pres = await ws.getPresentation({ accessToken: T, id: 'p', fetchImpl });
  assert.equal(pres.slideCount, 1); assert.equal(pres.slideTexts[0], '題');
});

test('403は権限なしと分かる文面', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403,
    text: async () => JSON.stringify({ error: { message: 'insufficientPermissions' } }) });
  await assert.rejects(() => ws.listFiles({ accessToken: T, fetchImpl }), /アカウントに権限がありません/);
});
