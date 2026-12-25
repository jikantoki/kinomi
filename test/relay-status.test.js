// 実行中タスクの状態可視化・滞留検知・宛先制限のテスト。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/server.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const appJs = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const appHtml = fs.readFileSync(path.join(root, 'web/app.html'), 'utf8');

function loadRelayHelpers() {
  const start = appJs.indexOf('// ---- 実行デバイス経路の状態可視化・滞留検知 ----');
  const end = appJs.indexOf('function pendingHtml(item) {', start);
  assert.ok(start >= 0 && end > start);
  const code = appJs.slice(start, end);
  return new Function(`${code}; return {
    RELAY_STALL_MS, deviceCanExecute, relayIsStalled,
    relayStageLabel, targetDeviceOptions,
  };`)();
}

test('relay状態: 送信→受信待ち→実行中（フェーズ）→完了を段階表示できる', () => {
  const { relayStageLabel } = loadRelayHelpers();
  assert.equal(relayStageLabel({ kind: 'relay', state: 'sending' }), '送信中');
  assert.equal(
    relayStageLabel({ kind: 'relay', state: 'waiting', online: true }),
    '実行デバイス受信待ち',
  );
  assert.equal(
    relayStageLabel({ kind: 'relay', state: 'waiting', online: false }),
    '実行デバイス待ち（オフライン）',
  );
  assert.equal(
    relayStageLabel({ kind: 'relay', state: 'running', phase: 'implement' }),
    '実行中（実装）',
  );
  assert.equal(relayStageLabel({ kind: 'relay', state: 'done' }), '完了');
  assert.equal(relayStageLabel({ kind: 'relay', state: 'failed' }), '失敗');
  assert.equal(relayStageLabel({ kind: 'relay', state: 'cancelled' }), 'キャンセル済み');
  // 状態吹き出しには段階・直近イベント・滞留警告・操作ボタンが含まれる
  for (const marker of ['relay-stages', '直近イベント', '応答がありません',
    'data-relay-cancel', 'data-relay-resend', 'data-relay-direct',
    '実行デバイスがオフラインか、処理が止まっている可能性があります']) {
    assert.ok(appJs.includes(marker), marker);
  }
  assert.match(appHtml, /\.relay-stages/);
  assert.match(appHtml, /\.relay-stall-warning/);
});

test('relay滞留: 2分イベントが無ければ警告対象、進捗で解消する', () => {
  const { RELAY_STALL_MS, relayIsStalled } = loadRelayHelpers();
  const startedAt = 1_000_000;
  const item = {
    kind: 'relay', state: 'waiting', startedAt, lastEventAt: startedAt,
  };
  assert.equal(RELAY_STALL_MS, 120_000);
  assert.equal(relayIsStalled(item, startedAt + RELAY_STALL_MS - 1), false);
  assert.equal(relayIsStalled(item, startedAt + RELAY_STALL_MS), true);
  item.state = 'running';
  item.lastEventAt = startedAt + RELAY_STALL_MS;
  assert.equal(relayIsStalled(item, item.lastEventAt + 1000), false);
  item.state = 'done';
  assert.equal(relayIsStalled(item, item.lastEventAt + RELAY_STALL_MS), false);
  // 1秒タイマーで滞留遷移を再描画し、デバイスのオンライン状態も更新する
  assert.match(appJs, /item\.stallWarned = stalled/);
  assert.match(appJs, /lastRelayDeviceRefreshAt/);
});

test('宛先候補: Browser/Android（operator）は実行先にせず理由付きで無効化', () => {
  const { deviceCanExecute, targetDeviceOptions } = loadRelayHelpers();
  assert.equal(deviceCanExecute({ role: 'execution' }), true);
  assert.equal(deviceCanExecute({ role: 'operator' }), false);

  const onlyBrowser = targetDeviceOptions([
    { id: 'browser1', name: 'Browser (Kinomi Remote)', role: 'operator', online: true },
  ]);
  assert.equal(onlyBrowser[0].value, '');
  assert.equal(onlyBrowser[0].disabled, true);
  assert.match(onlyBrowser[0].label, /実行デバイスがありません/);
  assert.equal(onlyBrowser[1].disabled, true);
  assert.match(onlyBrowser[1].label, /操作用・実行できません/);

  const mixed = targetDeviceOptions([
    { id: 'browser1', name: 'Browser (Kinomi Remote)', role: 'operator', online: true },
    { id: 'win1', name: 'ENOMAIN', role: 'execution', online: false },
  ]);
  assert.deepEqual(mixed, [
    { value: 'win1', label: 'ENOMAIN（オフライン）', disabled: false },
  ]);

  // 実行デバイスが無い場合は強制LLM直接生成へ回し、operatorへ積まない
  assert.match(appJs, /実行デバイスが無いため、LLMで直接生成します/);
  assert.doesNotMatch(appJs, /executors\.length \? executors : list/);
});

test('relayイベント: 開始/進捗/完了で直近イベントとフェーズを更新する配線', () => {
  assert.match(appJs, /function applyRelayEvent\(message, type\)/);
  assert.match(appJs, /task\\\.\(started\|progress\|phase\|tool\|completed\|failed\)/);
  assert.match(appJs, /item\.lastEventLabel = detail/);
  assert.match(appJs, /実行能力のないこのデバイス宛のタスクを受信しました/);
  assert.match(appJs, /function cancelRelay\(item\)/);
  assert.match(appJs, /async function resendRelay\(item\)/);
  assert.match(appJs, /async function directGenerateRelay\(item\)/);
});

test('server relay: operator宛のtaskは422で止め、execution宛は通る', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-relay-status-'));
  const server = createServer({ dataDir, allowSignup: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, token, body) => {
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    const signup = await call('POST', '/api/signup', '', {
      username: 'enoki', password: 'password-123',
    });
    assert.equal(signup.status, 201);
    const token = signup.json.token;
    const browser = await call('POST', '/api/devices', token, {
      name: 'Browser (Kinomi Remote)', platform: 'browser', role: 'operator',
    });
    const windows = await call('POST', '/api/devices', token, {
      name: 'ENOMAIN', platform: 'win32', role: 'execution',
    });
    assert.equal(browser.status, 201);
    assert.equal(windows.status, 201);

    const blocked = await call('POST', '/api/relay', token, {
      toDeviceId: browser.json.device.id,
      type: 'task',
      payload: { instruction: '500文字程度のマークダウン原稿を作って' },
    });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.json.code, 'device_not_executable');
    assert.match(blocked.json.error, /Browser\/Androidは操作用/);

    const allowed = await call('POST', '/api/relay', token, {
      toDeviceId: windows.json.device.id,
      type: 'task',
      payload: { instruction: '500文字程度のマークダウン原稿を作って' },
    });
    assert.equal(allowed.status, 201);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
