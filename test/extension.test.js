import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extDir = path.join(repoRoot, 'extension');

function readExt(name) {
  return fs.readFileSync(path.join(extDir, name), 'utf8');
}

// content.js はブラウザ用クラシックスクリプト。安全判定だけを vm で取り出す。
function loadSafety() {
  const sandbox = { module: { exports: {} }, window: {}, console };
  vm.runInNewContext(readExt('content.js'), sandbox, { filename: 'content.js' });
  return sandbox.module.exports;
}

test('manifest.json が MV3 として妥当で、権限が最小限', () => {
  const manifest = JSON.parse(readExt('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  // 全サイト常時許可は使わない。ホスト権限は任意（サイトごとに付与）。
  assert.equal(manifest.host_permissions, undefined);
  assert.ok(Array.isArray(manifest.optional_host_permissions));
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));
  for (const file of ['background.js', 'content.js', 'popup.html', 'popup.js']) {
    assert.ok(fs.existsSync(path.join(extDir, file)), `${file} が存在する`);
  }
});

test('popup.html が popup.js を読み込む', () => {
  assert.match(readExt('popup.html'), /<script src="popup\.js"><\/script>/);
});

test('生JS実行の入口が無い（eval / Function / scripting の code 実行）', () => {
  for (const file of ['background.js', 'content.js', 'popup.js']) {
    const src = readExt(file);
    assert.ok(!/\beval\s*\(/.test(src), `${file} に eval が無い`);
    assert.ok(!/new Function\s*\(/.test(src), `${file} に Function コンストラクタが無い`);
  }
  // executeScript はファイル注入のみ（code 文字列実行はしない）
  const background = readExt('background.js');
  assert.match(background, /executeScript\(\{[\s\S]*?files:/);
  assert.ok(!background.includes('func:'));
});

test('isSensitiveInput: パスワード・決済系を拒否し、通常欄は通す', () => {
  const { isSensitiveInput } = loadSafety();
  assert.equal(isSensitiveInput({ type: 'password' }), true);
  assert.equal(isSensitiveInput({ type: 'hidden' }), true);
  assert.equal(isSensitiveInput({ type: 'text', autocomplete: 'current-password' }), true);
  assert.equal(isSensitiveInput({ type: 'text', autocomplete: 'section-a cc-number' }), true);
  assert.equal(isSensitiveInput({ type: 'text', autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveInput({ type: 'text', name: 'card_number' }), true);
  assert.equal(isSensitiveInput({ type: 'text', id: 'cvv' }), true);
  assert.equal(isSensitiveInput({ type: 'text', placeholder: 'パスワードを入力' }), true);
  assert.equal(isSensitiveInput({ type: 'text', ariaLabel: 'セキュリティコード' }), true);
  assert.equal(isSensitiveInput(null), true); // 不明なものには入力しない

  assert.equal(isSensitiveInput({ type: 'text', name: 'username' }), false);
  assert.equal(isSensitiveInput({ type: 'email', autocomplete: 'email' }), false);
  assert.equal(isSensitiveInput({ type: 'search', placeholder: '検索キーワード' }), false);
  assert.equal(isSensitiveInput({ type: 'text', name: 'address' }), false);
});

test('isDangerousLabel: 送信・購入・削除系を検出し、通常ラベルは通す', () => {
  const { isDangerousLabel } = loadSafety();
  for (const label of ['送信する', '購入手続きへ', '注文を確定', '削除', '退会する',
    'Send', 'Submit', 'Checkout', 'Place order', 'Delete account']) {
    assert.equal(isDangerousLabel(label), true, label);
  }
  for (const label of ['次へ', '戻る', '検索', '詳細を見る', 'Next', 'Cancel', '']) {
    assert.equal(isDangerousLabel(label), false, label);
  }
});

test('isAllowedAction: 型付き操作だけを通す', () => {
  const { isAllowedAction } = loadSafety();
  for (const type of ['click', 'input', 'select', 'scroll', 'waitFor', 'getText', 'screenshot']) {
    assert.equal(isAllowedAction({ type }), true, type);
  }
  assert.equal(isAllowedAction({ type: 'eval', code: 'alert(1)' }), false);
  assert.equal(isAllowedAction({ type: 'navigate', url: 'https://example.com' }), false);
  assert.equal(isAllowedAction(null), false);
  assert.equal(isAllowedAction('click'), false);
});
