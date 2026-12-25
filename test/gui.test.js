import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createGuiClient, GuiError } from '../src/gui.js';

// ヘルパープロセスのモック。handler(cmd, args) が result を返すか、
// {error, code} を返すとエラー応答、'hang' を返すと無応答になる。
function mockSpawn(handler) {
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.stdin = {
      ended: false,
      write(line) {
        const req = JSON.parse(line);
        child.requests.push(req);
        const out = handler(req.cmd, req.args);
        if (out === 'hang') return true;
        const msg = out && out.error
          ? { id: req.id, ok: false, error: out.error, code: out.code }
          : { id: req.id, ok: true, result: out };
        // 分割送信でも壊れないよう2チャンクに分けて返す
        const text = `${JSON.stringify(msg)}\n`;
        const half = Math.floor(text.length / 2);
        queueMicrotask(() => {
          child.stdout.emit('data', text.slice(0, half));
          child.stdout.emit('data', text.slice(half));
        });
        return true;
      },
      end() { this.ended = true; },
    };
    child.requests = [];
    child.kill = () => { child.killed = true; };
    children.push(child);
    return child;
  };
  spawnImpl.children = children;
  return spawnImpl;
}

test('プロトコル往復: ping/foreground/click/type/key', async () => {
  const spawnImpl = mockSpawn((cmd, args) => {
    if (cmd === 'ping') return { pong: true, version: '0.3.0' };
    if (cmd === 'foreground') return { title: 'メモ帳', className: 'Notepad', process: 'notepad.exe', pid: 123 };
    return { done: cmd, args };
  });
  const gui = createGuiClient({ spawnImpl });
  assert.deepEqual(await gui.ping(), { pong: true, version: '0.3.0' });
  const fg = await gui.foreground();
  assert.equal(fg.title, 'メモ帳');
  const clicked = await gui.click({ x: 10, y: 20, expectTitle: 'メモ帳' });
  assert.deepEqual(clicked.args, { x: 10, y: 20, button: 'left', double: false, expectTitle: 'メモ帳' });
  await gui.type({ text: 'こんにちは' });
  await gui.key({ keys: ['ctrl', 's'] });
  // プロセスは1つだけ起動され、idが連番になっている
  assert.equal(spawnImpl.children.length, 1);
  assert.deepEqual(spawnImpl.children[0].requests.map((r) => r.id), [1, 2, 3, 4, 5]);
  gui.stop();
  assert.equal(spawnImpl.children[0].killed, true);
});

test('ヘルパーのエラー応答はGuiErrorになる（前面不一致など）', async () => {
  const spawnImpl = mockSpawn(() => ({ error: '前面ウィンドウが一致しません', code: 'foreground_mismatch' }));
  const gui = createGuiClient({ spawnImpl });
  await assert.rejects(gui.click({ x: 1, y: 2, expectTitle: 'Excel' }), (err) => {
    assert.ok(err instanceof GuiError);
    assert.equal(err.code, 'foreground_mismatch');
    return true;
  });
  gui.stop();
});

test('タイムアウトでプロセスを落とし、次の呼び出しで再起動する', async () => {
  let calls = 0;
  const spawnImpl = mockSpawn(() => (++calls === 1 ? 'hang' : { pong: true }));
  const gui = createGuiClient({ spawnImpl, timeoutMs: 50 });
  await assert.rejects(gui.ping(), (err) => err.code === 'timeout');
  assert.equal(spawnImpl.children[0].killed, true);
  assert.deepEqual(await gui.ping(), { pong: true });
  assert.equal(spawnImpl.children.length, 2);
  gui.stop();
});

test('ヘルパーが異常終了したら待機中の呼び出しが失敗し、再起動できる', async () => {
  let first = true;
  const spawnImpl = mockSpawn(() => {
    if (first) { first = false; return 'hang'; }
    return { pong: true };
  });
  const gui = createGuiClient({ spawnImpl });
  const p = gui.ping();
  const rejection = assert.rejects(p, (err) => err.code === 'helper_exited');
  spawnImpl.children[0].stderr.emit('data', 'boom\n');
  spawnImpl.children[0].emit('exit', 1, null);
  await rejection;
  assert.deepEqual(await gui.ping(), { pong: true });
  assert.equal(spawnImpl.children.length, 2);
  gui.stop();
});

test('Windows以外・ヘルパー不在は分かりやすいエラー', async () => {
  const linux = createGuiClient({ platform: 'linux' });
  await assert.rejects(linux.ping(), (err) => err.code === 'unsupported_platform');

  const missing = createGuiClient({ platform: 'win32', helperPath: 'C:\\nonexistent\\kinomi-helper.exe' });
  await assert.rejects(missing.ping(), (err) => {
    assert.equal(err.code, 'helper_not_found');
    assert.match(err.message, /build\.ps1/);
    return true;
  });
});

test('引数検証: 座標・button・keys', async () => {
  const gui = createGuiClient({ spawnImpl: mockSpawn(() => ({})) });
  assert.throws(() => gui.click({ x: 'a', y: 1 }), (err) => err.code === 'invalid_args');
  assert.throws(() => gui.click({ x: 1, y: 1, button: 'side' }), (err) => err.code === 'invalid_args');
  assert.throws(() => gui.key({ keys: [] }), (err) => err.code === 'invalid_args');
  assert.throws(() => gui.type({}), (err) => err.code === 'invalid_args');
  gui.stop();
});

test('UI Automation: uiTree/uiFind/uiInvoke/uiSetValue の往復', async () => {
  const spawnImpl = mockSpawn((cmd, args) => {
    if (cmd === 'ui_tree') return { foreground: { title: 'メモ帳' }, scanned: 3, count: 3, truncated: false, elements: [] };
    if (cmd === 'ui_find') return { count: 1, elements: [{ name: '保存', controlType: 'Button' }] };
    if (cmd === 'ui_invoke') return { done: true, method: 'invoke', element: { name: args.name, controlType: 'Button' } };
    if (cmd === 'ui_set_value') return { done: true, method: 'value', element: { name: args.name, controlType: 'Edit' } };
    return {};
  });
  const gui = createGuiClient({ spawnImpl });
  assert.equal((await gui.uiTree({ maxElements: 50 })).count, 3);
  assert.equal((await gui.uiFind({ name: '保存', controlType: 'Button' })).count, 1);
  assert.equal((await gui.uiInvoke({ name: '保存', expectTitle: 'メモ帳' })).method, 'invoke');
  assert.equal((await gui.uiSetValue({ name: 'ファイル名', text: 'a.txt' })).method, 'value');
  const reqs = spawnImpl.children[0].requests;
  assert.deepEqual(reqs.map((r) => r.cmd), ['ui_tree', 'ui_find', 'ui_invoke', 'ui_set_value']);
  assert.deepEqual(reqs[2].args, { name: '保存', expectTitle: 'メモ帳' });
  assert.deepEqual(reqs[3].args, { name: 'ファイル名', text: 'a.txt' });
  gui.stop();
});

test('UI Automation: 引数検証と未検出エラー', async () => {
  const spawnImpl = mockSpawn(() => ({ error: 'UI要素が見つかりません', code: 'ui_not_found' }));
  const gui = createGuiClient({ spawnImpl });
  assert.throws(() => gui.uiFind({}), (err) => err.code === 'invalid_args');
  assert.throws(() => gui.uiInvoke({}), (err) => err.code === 'invalid_args');
  assert.throws(() => gui.uiSetValue({ name: 'x' }), (err) => err.code === 'invalid_args');
  await assert.rejects(gui.uiInvoke({ name: '無いボタン' }), (err) => err.code === 'ui_not_found');
  gui.stop();
});

test('UI Automationツール定義が実装フェーズで使える', async () => {
  const { TOOL_DEFS, PHASE_TOOLS, createTools } = await import('../src/tools.js');
  for (const name of ['gui_ui_tree', 'gui_ui_find', 'gui_ui_invoke', 'gui_ui_set_value']) {
    assert.ok(TOOL_DEFS[name], name);
    assert.ok(PHASE_TOOLS.implement.includes(name), name);
  }
  assert.match(TOOL_DEFS.gui_ui_tree.function.description, /座標クリックの前/);
  const tools = createTools({
    workspace: process.cwd(),
    platformInfo: { capabilities: { gui: true }, shell: { kind: 'bash' } },
    guiClient: {
      uiTree: async () => ({
        foreground: { title: 'メモ帳' }, scanned: 1, count: 1, truncated: false,
        elements: [{ name: '保存', controlType: 'Button', rect: { left: 10, top: 20, right: 110, bottom: 50 }, center: { x: 60, y: 35 }, invoke: true, value: false, enabled: true, offscreen: false, depth: 1 }],
      }),
      uiFind: async () => ({ count: 0, elements: [] }),
    },
  });
  const tree = await tools.gui_ui_tree({});
  assert.match(tree.output, /\[Button\] 「保存」.*invoke可/);
  const find = await tools.gui_ui_find({ name: '無い' });
  assert.equal(find.ok, false);
});
