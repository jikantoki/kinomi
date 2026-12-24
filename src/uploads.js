// 画像アップロードの検証・保存。
// Rendererから受け取った画像をワークスペース配下 .kinomi/uploads/ に保存し、
// エージェントへは保存パスを渡す。拡張子・MIMEだけでなくマジックバイトも確認する。
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const UPLOAD_RELATIVE_DIR = '.kinomi/uploads';

const TYPES = {
  png: { ext: 'png', mime: 'image/png' },
  jpeg: { ext: 'jpg', mime: 'image/jpeg' },
  gif: { ext: 'gif', mime: 'image/gif' },
  webp: { ext: 'webp', mime: 'image/webp' },
  bmp: { ext: 'bmp', mime: 'image/bmp' },
};

const EXT_TO_TYPE = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
};

const MIME_TO_TYPE = Object.fromEntries(
  Object.entries(TYPES).map(([type, info]) => [info.mime, type]),
);

export class UploadError extends Error {
  constructor(message, { code = 'invalid_upload' } = {}) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
  }
}

function startsWith(buffer, bytes, offset = 0) {
  return bytes.every((byte, i) => buffer[offset + i] === byte);
}

function ascii(buffer, start, end) {
  return buffer.subarray(start, end).toString('ascii');
}

/** バッファ先頭のマジックバイトから画像形式を判定する。 */
export function detectImageType(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  if (buffer.length >= 8 && startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { type: 'png', ...TYPES.png };
  }
  if (buffer.length >= 3 && startsWith(buffer, [0xff, 0xd8, 0xff])) {
    return { type: 'jpeg', ...TYPES.jpeg };
  }
  if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(buffer, 0, 6))) {
    return { type: 'gif', ...TYPES.gif };
  }
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'WEBP') {
    return { type: 'webp', ...TYPES.webp };
  }
  if (buffer.length >= 2 && ascii(buffer, 0, 2) === 'BM') {
    return { type: 'bmp', ...TYPES.bmp };
  }
  return null;
}

function toBuffer(data, dataBase64) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof dataBase64 === 'string') {
    const base64 = dataBase64.includes(',')
      ? dataBase64.slice(dataBase64.indexOf(',') + 1)
      : dataBase64;
    return Buffer.from(base64, 'base64');
  }
  if (typeof data === 'string') return Buffer.from(data, 'base64');
  return Buffer.alloc(0);
}

function extensionOf(name) {
  return path.extname(String(name || '')).slice(1).toLowerCase();
}

/**
 * 画像アップロードを検証する。
 * @returns {{buffer: Buffer, type: string, ext: string, mime: string, size: number}}
 */
export function validateImageUpload({ name = '', mime = '', data, dataBase64, maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const buffer = toBuffer(data, dataBase64);
  if (buffer.length === 0) {
    throw new UploadError('画像データが空です', { code: 'empty_upload' });
  }
  if (buffer.length > maxBytes) {
    throw new UploadError(
      `画像が大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB、受信 ${(buffer.length / 1024 / 1024).toFixed(1)}MB）`,
      { code: 'upload_too_large' },
    );
  }

  const detected = detectImageType(buffer);
  if (!detected) {
    throw new UploadError('対応していない画像形式です（PNG/JPEG/GIF/WebP/BMPのみ）', {
      code: 'unsupported_image_type',
    });
  }

  const ext = extensionOf(name);
  if (ext) {
    const extType = EXT_TO_TYPE[ext];
    if (!extType) {
      throw new UploadError(`対応していない拡張子です: .${ext}`, { code: 'unsupported_extension' });
    }
    if (extType !== detected.type) {
      throw new UploadError(
        `拡張子（.${ext}）と画像の実形式（${detected.mime}）が一致しません`,
        { code: 'image_type_mismatch' },
      );
    }
  }

  const declaredMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (declaredMime && declaredMime !== 'application/octet-stream') {
    const mimeType = MIME_TO_TYPE[declaredMime];
    if (!mimeType) {
      throw new UploadError(`対応していないMIMEタイプです: ${declaredMime}`, {
        code: 'unsupported_mime_type',
      });
    }
    if (mimeType !== detected.type) {
      throw new UploadError(
        `MIMEタイプ（${declaredMime}）と画像の実形式（${detected.mime}）が一致しません`,
        { code: 'image_type_mismatch' },
      );
    }
  }

  return { buffer, type: detected.type, ext: detected.ext, mime: detected.mime, size: buffer.length };
}

export function uploadDir(workspace) {
  if (!workspace) throw new UploadError('ワークスペースが未設定です', { code: 'workspace_required' });
  return path.join(path.resolve(workspace), '.kinomi', 'uploads');
}

function safeBaseName(name) {
  const base = path.basename(String(name || 'image'), path.extname(String(name || '')));
  const cleaned = base
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'image';
}

/**
 * 画像を検証して .kinomi/uploads/ に保存する。
 * 同名でも上書きしないよう、時刻＋ランダム値をファイル名に含める。
 */
export async function saveUpload({ workspace, name = 'image', mime = '', data, dataBase64, maxBytes } = {}) {
  const validated = validateImageUpload({ name, mime, data, dataBase64, maxBytes });
  const dir = uploadDir(workspace);
  await fs.mkdir(dir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const fileName = `${stamp}-${suffix}-${safeBaseName(name)}.${validated.ext}`;
  const absolutePath = path.join(dir, fileName);
  await fs.writeFile(absolutePath, validated.buffer, { flag: 'wx' });

  return {
    name: fileName,
    originalName: path.basename(String(name || fileName)),
    path: absolutePath,
    relativePath: `${UPLOAD_RELATIVE_DIR}/${fileName}`,
    mime: validated.mime,
    size: validated.size,
    savedAt: new Date().toISOString(),
  };
}

/** 保存済みアップロードを新しい順に一覧する。壊れた/対象外ファイルは含めない。 */
export async function listUploads({ workspace } = {}) {
  const dir = uploadDir(workspace);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const items = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const type = EXT_TO_TYPE[extensionOf(entry.name)];
    if (!type) continue;
    const absolutePath = path.join(dir, entry.name);
    const stat = await fs.stat(absolutePath);
    items.push({
      name: entry.name,
      path: absolutePath,
      relativePath: `${UPLOAD_RELATIVE_DIR}/${entry.name}`,
      mime: TYPES[type].mime,
      size: stat.size,
      savedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    });
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(({ mtimeMs, ...item }) => item);
}
