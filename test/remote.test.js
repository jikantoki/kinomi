import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRemoteClient,
  ApprovalWaiter,
  RemoteError,
  DEFAULT_APPROVAL_TIMEOUT_MS,
} from '../src/remote.js';

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const result = handler(String(url), init, calls.length);
    const status = result?.status ?? 200;
    const body = result?.body ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: result?.statusText || '',
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { calls, fetchImpl };
}

test('login: トークンを保持し以降のリクエストに付ける', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.endsWith('/api/login')) return { body: { token: 'tok-1', user: { name: 'enoki' } } };
    return { body: [] };
  });
  const client = createRemoteClient({ baseUrl: 'https://kinomi.example.com/', fetchImpl });
  const result = await client.login({ username: 'enoki', password: 'secret' });
  assert.equal(result.user.name, 'enoki');
  assert.equal(client.token, 'tok-1');
  assert.equal(calls[0].url, 'https://kinomi.example.com/api/login');
  assert.equal(calls[0].init.headers.Authorization, undefined);

  await client.listDevices();
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok-1');
});

test('registerDevice / sendTask / pollRelay', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.endsWith('/api/devices')) return { body: { data: { id: 'dev-win', name: 'ENOMAIN' } } };
    if (url.endsWith('/api/relay')) return { body: { id: 'task-1', status: 'queued' } };
    if (url.includes('/api/relay?')) return { body: { messages: [{ type: 'task.done' }], cursor: '42' } };
    return { body: {} };
  });
  const client = createRemoteClient({ baseUrl: 'https://kinomi.example.com', token: 't', fetchImpl });

  const device = await client.registerDevice({ name: 'ENOMAIN', platform: 'windows', role: 'executor' });
  assert.equal(device.id, 'dev-win'); // { data } ラップを剥がす
  assert.equal(client.deviceId, 'dev-win');

  const task = await client.sendTask('ビルドを通して', { targetDeviceId: 'dev-win' });
  assert.equal(task.id, 'task-1');
  const sent = JSON.parse(calls[1].init.body);
  assert.equal(sent.type, 'task');
  assert.equal(sent.toDeviceId, 'dev-win');
  assert.equal(sent.payload.instruction, 'ビルドを通して');

  const relay = await client.pollRelay({ since: '40' });
  assert.equal(relay.cursor, '42');
  assert.ok(calls[2].url.includes('deviceId=dev-win'));
  assert.ok(calls[2].url.includes('markRead=true'));
});

test('respondApproval / notifyAll / knowhow', async () => {
  const { calls, fetchImpl } = mockFetch((url, init) => {
    if (url.endsWith('/api/notify')) return { body: { ok: true, delivered: 3 } };
    if (url.endsWith('/api/knowhow') && init.method === 'POST') return { body: { id: 'kh-1' } };
    if (url.endsWith('/api/knowhow')) return { body: [{ id: 'kh-1', title: '手順' }] };
    if (url.includes('/api/knowhow/')) return { body: { id: 'kh-1', title: '手順', body: '本文' } };
    return { body: {} };
  });
  const client = createRemoteClient({
    baseUrl: 'https://kinomi.example.com', token: 't', deviceId: 'dev-phone', fetchImpl,
  });

  await client.respondApproval('ap 1', true);
  assert.ok(calls[0].url.endsWith('/api/notify'));
  assert.deepEqual(JSON.parse(calls[0].init.body), { type: 'approval-response', payload: { approvalId: 'ap 1', decision: 'allow', deviceId: 'dev-phone' } });

  const notified = await client.notifyAll({ type: 'approval.requested', title: '承認要求', body: 'rm を実行？' });
  assert.equal(notified.delivered, 3);
  assert.equal(JSON.parse(calls[1].init.body).payload.fromDeviceId, 'dev-phone');

  const shared = await client.shareKnowhow({ title: '手順', body: '本文', tags: ['shutoko'] });
  assert.equal(shared.id, 'kh-1');
  assert.equal((await client.listKnowhow())[0].title, '手順');
  assert.equal((await client.getKnowhow('kh-1')).body, '本文');
});

test('サーバーエラーと入力検証', async () => {
  const { fetchImpl } = mockFetch(() => ({ status: 401, body: { error: '認証が必要です' } }));
  const client = createRemoteClient({ baseUrl: 'https://kinomi.example.com', fetchImpl });
  await assert.rejects(client.listDevices(), (err) => {
    assert.ok(err instanceof RemoteError);
    assert.equal(err.status, 401);
    assert.match(err.message, /認証が必要です/);
    return true;
  });
  assert.throws(() => client.sendTask(''), /instruction/);
  assert.throws(() => client.shareKnowhow({ title: 'だけ' }), /title と body/);
  assert.throws(() => createRemoteClient({ baseUrl: '' }), /サーバーURL/);
  assert.throws(() => createRemoteClient({ baseUrl: 'ftp://example.com' }), /http\/https/);
});

test('接続失敗は分かりやすいエラー', async () => {
  const client = createRemoteClient({
    baseUrl: 'https://kinomi.example.com',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  await assert.rejects(client.listDevices(), /接続できません.*ECONNREFUSED/);
});

test('ApprovalWaiter: 承認で確定し、二重回答は無視される', async () => {
  const waiter = new ApprovalWaiter({ timeoutMs: 60_000 });
  const promise = waiter.wait({ id: 'a1', title: 'pushしてよい？' });
  assert.deepEqual(waiter.pendingIds(), ['a1']);
  assert.equal(waiter.respond('a1', 'allow', { respondedBy: 'phone' }), true);
  assert.equal(waiter.respond('a1', 'deny', { respondedBy: 'browser' }), false);
  const result = await promise;
  assert.equal(result.decision, 'allow');
  assert.equal(result.approved, true);
  assert.equal(result.reason, 'response');
  assert.equal(result.respondedBy, 'phone');
  assert.deepEqual(waiter.pendingIds(), []);
});

test('ApprovalWaiter: 拒否が先なら拒否で確定する', async () => {
  const waiter = new ApprovalWaiter({ timeoutMs: 60_000 });
  const promise = waiter.wait('a2');
  assert.equal(waiter.respond('a2', false), true);
  assert.equal(waiter.respond('a2', true), false);
  const result = await promise;
  assert.equal(result.decision, 'deny');
  assert.equal(result.approved, false);
});

test('ApprovalWaiter: タイムアウトで自動拒否（既定5分）', async () => {
  assert.equal(DEFAULT_APPROVAL_TIMEOUT_MS, 5 * 60 * 1000);
  let timedOut = null;
  const waiter = new ApprovalWaiter({
    timeoutMs: 20,
    onTimeout: (result) => { timedOut = result; },
  });
  const result = await waiter.wait({ id: 'a3' });
  assert.equal(result.decision, 'deny');
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(timedOut.id, 'a3');
  // タイムアウト後の回答も無視される。
  assert.equal(waiter.respond('a3', 'allow'), false);
});

test('ApprovalWaiter: 複数の承認要求を独立に扱う', async () => {
  const waiter = new ApprovalWaiter({ timeoutMs: 60_000 });
  const p1 = waiter.wait({ id: 'x' });
  const p2 = waiter.wait({ id: 'y' });
  assert.throws(() => waiter.wait({ id: 'x' }), /既に待機中/);
  waiter.respond('y', 'deny');
  waiter.respond('x', 'allow');
  assert.equal((await p1).decision, 'allow');
  assert.equal((await p2).decision, 'deny');
  assert.equal(waiter.respond('unknown', 'allow'), false);
});

test('requestApproval: 全端末通知して回答を待つ', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ body: { delivered: 2 } }));
  const client = createRemoteClient({
    baseUrl: 'https://kinomi.example.com', token: 't', deviceId: 'dev-win', fetchImpl,
  });
  const approval = await client.requestApproval(
    { id: 'ap-9', title: '承認要求', body: 'git push してよい？' },
    { waiter: new ApprovalWaiter({ timeoutMs: 60_000 }) },
  );
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/api/notify'));
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.type, 'approval.requested');
  assert.equal(sent.payload.data.approvalId, 'ap-9');

  assert.equal(approval.respond('allow', { respondedBy: 'phone' }), true);
  assert.equal(approval.respond('deny'), false);
  const result = await approval.promise;
  assert.equal(result.approved, true);
  assert.equal(result.respondedBy, 'phone');
});
