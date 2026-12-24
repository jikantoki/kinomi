// Google Workspace連携（Drive / Sheets / Docs / Slides）。
// 非公開ファイルも、アカウントに権限がある範囲で閲覧・編集できる（driveスコープ前提）。
// Google形式（スプレッドシート/ドキュメント/プレゼンテーション）はOffice形式へ変換DLできる。
// fetchImpl注入可能、トークンは引数で受ける。依存追加なし。
import { GoogleError } from './google.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const DOCS_API = 'https://docs.googleapis.com/v1/documents';
const SLIDES_API = 'https://slides.googleapis.com/v1/presentations';

export const GOOGLE_MIME = {
  spreadsheet: 'application/vnd.google-apps.spreadsheet',
  document: 'application/vnd.google-apps.document',
  presentation: 'application/vnd.google-apps.presentation',
  folder: 'application/vnd.google-apps.folder',
};
export const OFFICE_EXPORT = {
  [GOOGLE_MIME.spreadsheet]: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' },
  [GOOGLE_MIME.document]: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
  [GOOGLE_MIME.presentation]: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' },
};
export const PDF_MIME = 'application/pdf';

async function request(url, { accessToken, fetchImpl = fetch, method = 'GET', body, raw = false } = {}) {
  if (!accessToken) throw new GoogleError('accessTokenが必要です');
  const headers = { Authorization: `Bearer ${accessToken}` };
  let payload;
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || typeof body === 'string') payload = body;
    else { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  }
  const res = await fetchImpl(url, { method, headers, body: payload });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    const message = data?.error?.message || text.slice(0, 300);
    let hint = '';
    if (res.status === 403) hint = '（アカウントに権限がありません。共有設定と、--workspaceでの再認可を確認してください）';
    else if (res.status === 404) hint = '（ファイルが存在しないか、アカウントに閲覧権限がありません）';
    else if (res.status === 401) hint = '（トークン無効/期限切れ。再認可してください）';
    throw new GoogleError(`Google APIエラー ${res.status}: ${message}${hint}`,
      { status: res.status, body: data, code: data?.error?.status });
  }
  if (raw) return Buffer.from(await res.arrayBuffer());
  const text = await res.text().catch(() => '');
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// --- Drive ---
export async function listFiles({ accessToken, query = '', mimeType, pageSize = 50, fetchImpl } = {}) {
  const q = ['trashed = false'];
  if (query) q.push(query);
  if (mimeType) q.push(`mimeType = '${esc(mimeType)}'`);
  const params = new URLSearchParams({
    q: q.join(' and '), pageSize: String(pageSize), orderBy: 'modifiedTime desc',
    fields: 'files(id,name,mimeType,size,modifiedTime,owners(emailAddress),shared,webViewLink)',
    supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
  });
  const data = await request(`${DRIVE_API}/files?${params}`, { accessToken, fetchImpl });
  return data.files || [];
}
export function searchFiles({ accessToken, name, pageSize, fetchImpl } = {}) {
  return listFiles({ accessToken, query: `name contains '${esc(name)}'`, pageSize, fetchImpl });
}
export async function getFile({ accessToken, id, fetchImpl } = {}) {
  const params = new URLSearchParams({
    fields: 'id,name,mimeType,size,modifiedTime,owners(emailAddress),shared,webViewLink,capabilities(canEdit,canDownload)',
    supportsAllDrives: 'true',
  });
  return request(`${DRIVE_API}/files/${encodeURIComponent(id)}?${params}`, { accessToken, fetchImpl });
}
export function downloadFile({ accessToken, id, fetchImpl } = {}) {
  return request(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`,
    { accessToken, fetchImpl, raw: true });
}
export function exportFile({ accessToken, id, mimeType, fetchImpl } = {}) {
  const params = new URLSearchParams({ mimeType });
  return request(`${DRIVE_API}/files/${encodeURIComponent(id)}/export?${params}`,
    { accessToken, fetchImpl, raw: true });
}
// Google形式→Office変換DL。非Google形式はそのままダウンロード。{data, fileName, mimeType, converted}
export async function exportAsOffice({ accessToken, id, format, fetchImpl } = {}) {
  const meta = await getFile({ accessToken, id, fetchImpl });
  const base = meta.name.replace(/\.[^.]+$/, '');
  if (format === 'pdf' && OFFICE_EXPORT[meta.mimeType]) {
    return { data: await exportFile({ accessToken, id, mimeType: PDF_MIME, fetchImpl }),
      fileName: `${base}.pdf`, mimeType: PDF_MIME, converted: true, source: meta };
  }
  const target = OFFICE_EXPORT[meta.mimeType];
  if (target) {
    return { data: await exportFile({ accessToken, id, mimeType: target.mimeType, fetchImpl }),
      fileName: `${base}.${target.ext}`, mimeType: target.mimeType, converted: true, source: meta };
  }
  return { data: await downloadFile({ accessToken, id, fetchImpl }),
    fileName: meta.name, mimeType: meta.mimeType, converted: false, source: meta };
}
export async function uploadFile({ accessToken, name, mimeType = 'application/octet-stream', data, parents, fetchImpl } = {}) {
  const boundary = 'kinomi-' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, mimeType, ...(parents ? { parents } : {}) });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    Buffer.isBuffer(data) ? data : Buffer.from(data ?? ''),
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  if (!accessToken) throw new GoogleError('accessTokenが必要です');
  const res = await (fetchImpl || fetch)(`${DRIVE_UPLOAD}/files?uploadType=multipart&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  const text = await res.text().catch(() => '');
  let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
  if (!res.ok) throw new GoogleError(`Google APIエラー ${res.status}: ${json?.error?.message || text.slice(0, 200)}`,
    { status: res.status, body: json });
  return json;
}
export function createFolder({ accessToken, name, parents, fetchImpl } = {}) {
  return request(`${DRIVE_API}/files?supportsAllDrives=true`, {
    accessToken, fetchImpl, method: 'POST',
    body: { name, mimeType: GOOGLE_MIME.folder, ...(parents ? { parents } : {}) },
  });
}

// --- Sheets ---
export function getSpreadsheet({ accessToken, id, fetchImpl } = {}) {
  return request(`${SHEETS_API}/${encodeURIComponent(id)}?fields=properties(title),sheets(properties(title,gridProperties))`,
    { accessToken, fetchImpl });
}
export async function readValues({ accessToken, id, range, fetchImpl } = {}) {
  const data = await request(`${SHEETS_API}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`,
    { accessToken, fetchImpl });
  return data.values || [];
}
export function writeValues({ accessToken, id, range, values, fetchImpl } = {}) {
  return request(`${SHEETS_API}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    { accessToken, fetchImpl, method: 'PUT', body: { range, values } });
}
export function appendValues({ accessToken, id, range, values, fetchImpl } = {}) {
  return request(`${SHEETS_API}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`,
    { accessToken, fetchImpl, method: 'POST', body: { range, values } });
}

// --- Docs ---
export function extractDocText(doc) {
  const out = [];
  for (const el of doc?.body?.content || []) {
    for (const run of el.paragraph?.elements || []) {
      if (run.textRun?.content) out.push(run.textRun.content);
    }
    for (const row of el.table?.tableRows || []) {
      for (const cell of row.tableCells || []) {
        for (const p of cell.content || []) {
          for (const run of p.paragraph?.elements || []) {
            if (run.textRun?.content) out.push(run.textRun.content);
          }
        }
      }
    }
  }
  return out.join('');
}
export async function getDocument({ accessToken, id, fetchImpl } = {}) {
  const doc = await request(`${DOCS_API}/${encodeURIComponent(id)}`, { accessToken, fetchImpl });
  return { ...doc, text: extractDocText(doc) };
}
export function appendText({ accessToken, id, text, fetchImpl } = {}) {
  return request(`${DOCS_API}/${encodeURIComponent(id)}:batchUpdate`, {
    accessToken, fetchImpl, method: 'POST',
    body: { requests: [{ insertText: { endOfSegmentLocation: {}, text } }] },
  });
}

// --- Slides ---
export function extractSlideTexts(pres) {
  return (pres?.slides || []).map((slide) => {
    const texts = [];
    for (const el of slide.pageElements || []) {
      for (const run of el.shape?.text?.textElements || []) {
        if (run.textRun?.content) texts.push(run.textRun.content);
      }
    }
    return texts.join('');
  });
}
export async function getPresentation({ accessToken, id, fetchImpl } = {}) {
  const pres = await request(`${SLIDES_API}/${encodeURIComponent(id)}`, { accessToken, fetchImpl });
  const slideTexts = extractSlideTexts(pres);
  return { ...pres, slideCount: slideTexts.length, slideTexts };
}
export async function appendSlideText({ accessToken, id, text, fetchImpl } = {}) {
  const slideId = 'kinomi' + Date.now().toString(36);
  const boxId = slideId + 'box';
  return request(`${SLIDES_API}/${encodeURIComponent(id)}:batchUpdate`, {
    accessToken, fetchImpl, method: 'POST',
    body: { requests: [
      { createSlide: { objectId: slideId, slideLayoutReference: { predefinedLayout: 'BLANK' } } },
      { createShape: { objectId: boxId, shapeType: 'TEXT_BOX', elementProperties: {
        pageObjectId: slideId,
        size: { width: { magnitude: 600, unit: 'PT' }, height: { magnitude: 300, unit: 'PT' } },
        transform: { scaleX: 1, scaleY: 1, translateX: 50, translateY: 50, unit: 'PT' },
      } } },
      { insertText: { objectId: boxId, text } },
    ] },
  });
}
