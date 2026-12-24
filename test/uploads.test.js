import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_UPLOAD_BYTES,
  UploadError,
  detectImageType,
  listUploads,
  saveUpload,
  validateImageUpload,
} from '../src/uploads.js';

// 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const GIF = Buffer.from('GIF89a', 'ascii');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
const BMP = Buffer.from('BMxxxx', 'ascii');

async function tempWorkspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kinomi-uploads-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('detectImageType: マジックバイトで形式を判定する', () => {
  assert.equal(detectImageType(PNG).mime, 'image/png');
  assert.equal(detectImageType(JPEG).mime, 'image/jpeg');
  assert.equal(detectImageType(GIF).mime, 'image/gif');
  assert.equal(detectImageType(WEBP).mime, 'image/webp');
  assert.equal(detectImageType(BMP).mime, 'image/bmp');
  assert.equal(detectImageType(Buffer.from('not an image')), null);
});

test('validateImageUpload: 正常な画像を受け付ける', () => {
  const result = validateImageUpload({ name: 'screen.png', mime: 'image/png', data: PNG });
  assert.equal(result.mime, 'image/png');
  assert.equal(result.size, PNG.length);
});

test('validateImageUpload: base64/data URLでも受け付ける', () => {
  const result = validateImageUpload({
    name: 'pasted.png',
    mime: 'image/png',
    dataBase64: `data:image/png;base64,${PNG.toString('base64')}`,
  });
  assert.equal(result.ext, 'png');
});

test('validateImageUpload: 拡張子・MIMEと実形式の不一致を拒否する', () => {
  assert.throws(
    () => validateImageUpload({ name: 'fake.jpg', mime: 'image/jpeg', data: PNG }),
    (err) => err instanceof UploadError && err.code === 'image_type_mismatch',
  );
  assert.throws(
    () => validateImageUpload({ name: 'fake.png', mime: 'image/gif', data: PNG }),
    /一致しません/,
  );
  assert.throws(
    () => validateImageUpload({ name: 'memo.txt', mime: 'text/plain', data: PNG }),
    /対応していない拡張子/,
  );
});

test('validateImageUpload: 画像でないデータと空データを拒否する', () => {
  assert.throws(
    () => validateImageUpload({ name: 'x.png', mime: 'image/png', data: Buffer.from('hello') }),
    /対応していない画像形式/,
  );
  assert.throws(
    () => validateImageUpload({ name: 'x.png', mime: 'image/png', data: Buffer.alloc(0) }),
    /空です/,
  );
});

test('validateImageUpload: 10MB上限を超えたら拒否する', () => {
  const huge = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
  PNG.copy(huge);
  assert.throws(
    () => validateImageUpload({ name: 'huge.png', mime: 'image/png', data: huge }),
    (err) => err instanceof UploadError && err.code === 'upload_too_large',
  );
});

test('saveUpload/listUploads: .kinomi/uploadsへ保存して一覧できる', async (t) => {
  const workspace = await tempWorkspace(t);
  const saved = await saveUpload({
    workspace,
    name: 'スクリーン ショット.png',
    mime: 'image/png',
    data: PNG,
  });

  assert.match(saved.relativePath, /^\.kinomi\/uploads\/.+\.png$/);
  assert.equal(saved.mime, 'image/png');
  assert.deepEqual(await fs.readFile(saved.path), PNG);

  const second = await saveUpload({ workspace, name: 'photo.jpeg', mime: 'image/jpeg', data: JPEG });
  assert.match(second.name, /\.jpg$/);

  const items = await listUploads({ workspace });
  assert.equal(items.length, 2);
  assert.deepEqual(new Set(items.map((i) => i.mime)), new Set(['image/png', 'image/jpeg']));
});

test('listUploads: 保存先が無ければ空配列', async (t) => {
  const workspace = await tempWorkspace(t);
  assert.deepEqual(await listUploads({ workspace }), []);
});
