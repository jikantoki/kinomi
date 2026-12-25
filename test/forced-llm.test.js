// Kinomi v0.29: 複数サーバー登録簿と admin強制LLM のテスト。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  normalizeServerRegistry,
  addServer,
  updateServer,
  removeServer,
  selectServer,
  activeServer,
  setServerSession,
} from '../src/servers.js';
import {
  fetchForcedLlmSettings,
  resolveEffectiveLlm,
  readForcedLlmCache,
  writeForcedLlmCache,
} from '../src/forced-llm.js';
import { createRemoteClient } from '../src/remote.js';
import { DEFAULT_CONFIG, loadConfig, forcedLlmCachePath } from '../src/config.js';

const LOCAL = { baseUrl: 'http://localhost:11434/v1', apiKey: 'local-key', model: 'local-model' };
const FORCED_LLM = { baseUrl: 'https://llm.example/v1', apiKey: 'forced-key', model: 'forced-model' };

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const result = handler(String(url), init, calls.length);
    if (result instanceof Error) throw result;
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

// ---------- servers: URL検証 ----------

test('servers: normalizeServerUrl は末尾スラッシュを除去し http/https のみ許可', () => {
  assert.equal(normalizeServerUrl('https://kinomi.enoki.xyz/'), DEFAULT_SERVER_URL);
  assert.equal(normalizeServerUrl('  http://localhost:3000/// '), 'http://localhost:3000');
  assert.equal(normalizeServerUrl('https://example.com/kinomi/'), 'https://example.com/kinomi');
  assert.throws(() => normalizeServerUrl(''), /未設定/);
  assert.throws(() => normalizeServerUrl('not-a-url'), /不正/);
  assert.throws(() => normalizeServerUrl('ftp://example.com'), /http\/https/);
  assert.throws(() => normalizeServerUrl('https://user:pass@example.com'), /認証情報/);
});

// ---------- servers: 登録簿 ----------

test('servers: 空なら既定候補（Kinomi）を1件入れてactiveにする', () => {
  for (const raw of [null, undefined, {}, { servers: [], activeServerId: null }]) {
    const registry = normalizeServerRegistry(raw);
    assert.equal(registry.servers.length, 1);
    assert.equal(registry.servers[0].name, 'Kinomi');
    assert.equal(registry.servers[0].url, DEFAULT_SERVER_URL);
    assert.equal(registry.activeServerId, registry.servers[0].id);
    assert.equal(activeServer(registry).url, DEFAULT_SERVER_URL);
  }
  assert.deepEqual(DEFAULT_CONFIG.servers, normalizeServerRegistry(null));
});

test('servers: 追加・切替・編集・削除（純粋関数で入力を破壊しない）', () => {
  const empty = normalizeServerRegistry(null);
  const snapshot = structuredClone(empty);
  const added = addServer(empty, { name: '自宅', url: 'https://home.example/' });
  assert.deepEqual(empty, snapshot);
  assert.equal(added.servers.length, 2);
  assert.equal(activeServer(added).name, '自宅');
  assert.equal(activeServer(added).url, 'https://home.example');

  const defaultId = added.servers[0].id;
  const homeId = added.servers[1].id;
  const selected = selectServer(added, defaultId);
  assert.equal(activeServer(selected).id, defaultId);
  assert.equal(activeServer(added).id, homeId); // 元は変わらない
  assert.throws(() => selectServer(added, 'no-such-id'), /見つかりません/);

  const renamed = updateServer(selected, homeId, { name: '自宅サーバー' });
  assert.equal(renamed.servers.find((s) => s.id === homeId).name, '自宅サーバー');
  assert.equal(renamed.activeServerId, defaultId);

  // activeを削除したら先頭へ切り替わる
  const removedActive = removeServer(added, homeId);
  assert.equal(removedActive.servers.length, 1);
  assert.equal(removedActive.activeServerId, defaultId);
  assert.throws(() => removeServer(added, 'no-such-id'), /見つかりません/);
  assert.throws(() => updateServer(added, 'no-such-id', { name: 'x' }), /見つかりません/);
});

test('servers: 最後の1件を削除したら既定候補に戻す（空にしない）', () => {
  const only = {
    servers: [{
      id: 'only', name: '単独', url: 'https://only.example',
      token: 'tok', deviceId: 'dev', username: 'user',
    }],
    activeServerId: 'only',
  };
  const removed = removeServer(only, 'only');
  assert.equal(removed.servers.length, 1);
  assert.equal(removed.servers[0].url, DEFAULT_SERVER_URL);
  assert.equal(removed.servers[0].token, '');
  assert.equal(removed.activeServerId, removed.servers[0].id);
});

test('servers: 同一URL追加は重複させず既存を更新してactive化する', () => {
  let registry = addServer(normalizeServerRegistry(null),
    { name: '自宅', url: 'https://home.example' });
  const homeId = registry.activeServerId;
  registry = setServerSession(registry, homeId,
    { token: 'tok-home', deviceId: 'dev-1', username: 'enoki' });
  registry = selectServer(registry, registry.servers[0].id);
  const again = addServer(registry, { name: '自宅（改名）', url: 'https://home.example/' });
  assert.equal(again.servers.length, 2);
  assert.equal(again.activeServerId, homeId);
  const home = activeServer(again);
  assert.equal(home.name, '自宅（改名）');
  assert.equal(home.token, 'tok-home'); // セッションは保持
});

test('servers: URL変更でセッションをクリアし、他サーバーとの重複は拒否', () => {
  let registry = addServer(normalizeServerRegistry(null),
    { name: '自宅', url: 'https://home.example' });
  const homeId = registry.activeServerId;
  registry = setServerSession(registry, homeId,
    { token: 'tok-home', deviceId: 'dev-1', username: 'enoki' });
  // 名前だけの変更ではセッションを保持
  const renamed = updateServer(registry, homeId, { name: '自宅2', url: 'https://home.example/' });
  assert.equal(activeServer(renamed).token, 'tok-home');
  // URL変更では旧トークンを新URLへ送らないようクリア
  const moved = updateServer(registry, homeId, { url: 'https://other.example' });
  assert.equal(activeServer(moved).url, 'https://other.example');
  assert.equal(activeServer(moved).token, '');
  assert.equal(activeServer(moved).deviceId, '');
  assert.equal(activeServer(moved).username, '');
  assert.throws(
    () => updateServer(registry, homeId, { url: DEFAULT_SERVER_URL }),
    /既に登録/,
  );
});

test('servers: legacy引き継ぎ（既定候補と重複なら統合しトークン保持）', () => {
  const merged = normalizeServerRegistry(null, {
    url: `${DEFAULT_SERVER_URL}/`, token: 'legacy-tok', deviceId: 'dev-9', username: 'enoki',
  });
  assert.equal(merged.servers.length, 1);
  assert.equal(activeServer(merged).name, 'Kinomi');
  assert.equal(activeServer(merged).token, 'legacy-tok');
  assert.equal(activeServer(merged).deviceId, 'dev-9');
  assert.equal(activeServer(merged).username, 'enoki');

  // 既定と違うURLなら legacy を登録済みとして active にし、既定候補も残す
  const migrated = normalizeServerRegistry(null, {
    url: 'https://old.example', token: 'legacy-tok', deviceId: 'dev-9', username: 'enoki',
  });
  assert.equal(migrated.servers.length, 2);
  assert.equal(activeServer(migrated).url, 'https://old.example');
  assert.equal(activeServer(migrated).token, 'legacy-tok');
  assert.ok(migrated.servers.some((s) => s.url === DEFAULT_SERVER_URL));

  // 登録簿がある場合は active を変えずに統合する
  const existing = addServer(normalizeServerRegistry(null),
    { name: '自宅', url: 'https://home.example' });
  const withLegacy = normalizeServerRegistry(existing, {
    url: 'https://home.example', token: 'legacy-tok', deviceId: '', username: '',
  });
  assert.equal(withLegacy.servers.length, 2);
  assert.equal(withLegacy.activeServerId, existing.activeServerId);
  assert.equal(activeServer(withLegacy).token, 'legacy-tok');
});

test('servers: 不正な登録は読み飛ばし、activeが不正なら先頭へ', () => {
  const registry = normalizeServerRegistry({
    servers: [
      { id: 'bad', name: '壊れた', url: 'ftp://example.com' },
      { id: 'good', name: '正常', url: 'https://good.example/' },
      { id: 'dup', name: '重複', url: 'https://good.example', token: 'tok-dup' },
    ],
    activeServerId: 'missing',
  });
  assert.equal(registry.servers.length, 1);
  assert.equal(registry.servers[0].id, 'good');
  assert.equal(registry.servers[0].token, 'tok-dup'); // 重複統合でトークン保持
  assert.equal(registry.activeServerId, 'good');
});

test('servers: setServerSession は他サーバーへ漏れない（トークン分離）', () => {
  let registry = addServer(normalizeServerRegistry(null),
    { name: '自宅', url: 'https://home.example' });
  const homeId = registry.activeServerId;
  const defaultId = registry.servers[0].id;
  registry = setServerSession(registry, homeId,
    { token: 'tok-home', deviceId: 'dev-home', username: 'home-user' });
  registry = setServerSession(registry, defaultId,
    { token: 'tok-default', deviceId: 'dev-default', username: 'default-user' });
  const home = registry.servers.find((s) => s.id === homeId);
  const def = registry.servers.find((s) => s.id === defaultId);
  assert.equal(home.token, 'tok-home');
  assert.equal(def.token, 'tok-default');
  // 片方のログアウト（token:''）が他方に影響しない
  const loggedOut = setServerSession(registry, homeId, { token: '' });
  assert.equal(loggedOut.servers.find((s) => s.id === homeId).token, '');
  assert.equal(loggedOut.servers.find((s) => s.id === homeId).username, 'home-user');
  assert.equal(loggedOut.servers.find((s) => s.id === defaultId).token, 'tok-default');
  assert.throws(() => setServerSession(registry, 'no-such-id', { token: 'x' }), /見つかりません/);
});

// ---------- forced-llm: 取得 ----------

test('forced-llm: Bearer付きで取得し、応答形式の揺れを正規化する', async () => {
  const server = { id: 's1', url: 'https://kinomi.example/', token: 'tok-1' };
  const { calls, fetchImpl } = mockFetch(() => ({
    body: { forced: true, llm: FORCED_LLM },
  }));
  const settings = await fetchForcedLlmSettings({ server, fetchImpl });
  assert.equal(calls[0].url, 'https://kinomi.example/api/me/llm-settings');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-1');
  assert.equal(settings.forced, true);
  assert.deepEqual(settings.llm, FORCED_LLM);

  const flat = mockFetch(() => ({
    body: { data: { enabled: true, base_url: 'https://x.example/v1', api_key: 'k', model: 'm' } },
  }));
  const flatSettings = await fetchForcedLlmSettings({ server, fetchImpl: flat.fetchImpl });
  assert.equal(flatSettings.forced, true);
  assert.deepEqual(flatSettings.llm,
    { baseUrl: 'https://x.example/v1', apiKey: 'k', model: 'm' });
});

test('forced-llm: トークン無しでも未認証で取得を試みる（allowGuestUse対応）', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: '' };
  const { calls, fetchImpl } = mockFetch(() => ({
    body: { forced: true, llm: FORCED_LLM },
  }));
  const resolved = await resolveEffectiveLlm({ localLlm: LOCAL, server, fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(resolved.source, 'forced');
  assert.equal(resolved.forced, true);
  assert.deepEqual(resolved.llm, FORCED_LLM);
});

test('forced-llm: エラー文にapiKey・トークンを含めない', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: 'tok-secret' };
  const { fetchImpl } = mockFetch(() => ({
    status: 500,
    body: { error: '失敗 forced-key tok-secret', apiKey: 'forced-key' },
  }));
  await assert.rejects(
    fetchForcedLlmSettings({ server, fetchImpl }),
    (err) => {
      assert.ok(!err.message.includes('forced-key'));
      assert.ok(!err.message.includes('tok-secret'));
      return true;
    },
  );
});

// ---------- forced-llm: 適用判定 ----------

test('forced-llm: 強制有効ならローカルを上書きしキャッシュ保存へ渡す', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: 'tok-1' };
  const { fetchImpl } = mockFetch(() => ({ body: { forced: true, llm: FORCED_LLM } }));
  const saved = [];
  const resolved = await resolveEffectiveLlm({
    localLlm: LOCAL,
    server,
    fetchImpl,
    saveCache: (entry) => saved.push(entry),
    now: () => new Date('2026-12-25T01:00:00Z'),
  });
  assert.equal(resolved.source, 'forced');
  assert.equal(resolved.forced, true);
  assert.deepEqual(resolved.llm, FORCED_LLM);
  assert.ok(resolved.notice.includes('強制'));
  assert.ok(!resolved.notice.includes(FORCED_LLM.apiKey));
  assert.deepEqual(saved, [{
    serverId: 's1',
    url: 'https://kinomi.example',
    fetchedAt: '2026-12-25T01:00:00.000Z',
    llm: FORCED_LLM,
  }]);
});

test('forced-llm: 強制apiKeyが空でもローカルapiKeyを流用しない', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: 'tok-1' };
  const { fetchImpl } = mockFetch(() => ({
    body: { forced: true, llm: { baseUrl: 'https://llm.example/v1', apiKey: '', model: 'm' } },
  }));
  const resolved = await resolveEffectiveLlm({ localLlm: LOCAL, server, fetchImpl });
  assert.equal(resolved.llm.apiKey, '');
});

test('forced-llm: 強制無効・不完全ならローカル設定', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: 'tok-1' };
  const disabled = mockFetch(() => ({ body: { forced: false, llm: FORCED_LLM } }));
  const resolvedDisabled = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: disabled.fetchImpl,
  });
  assert.equal(resolvedDisabled.source, 'local');
  assert.equal(resolvedDisabled.forced, false);
  assert.deepEqual(resolvedDisabled.llm, LOCAL);

  const incomplete = mockFetch(() => ({
    body: { forced: true, llm: { baseUrl: '', apiKey: 'k', model: '' } },
  }));
  const resolvedIncomplete = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: incomplete.fetchImpl,
  });
  assert.equal(resolvedIncomplete.source, 'local');
  assert.deepEqual(resolvedIncomplete.llm, LOCAL);
  assert.ok(resolvedIncomplete.notice.includes('不完全'));
});

test('forced-llm: 取得失敗（401含む）時は一致するキャッシュを使う', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: '' };
  const cache = {
    entries: {
      s1: {
        serverId: 's1', url: 'https://kinomi.example/',
        fetchedAt: '2026-12-24T00:00:00.000Z', llm: FORCED_LLM,
      },
    },
  };
  const unauthorized = mockFetch(() => ({ status: 401, body: { error: 'unauthorized' } }));
  const resolved = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: unauthorized.fetchImpl, cache,
  });
  assert.equal(resolved.source, 'cache');
  assert.equal(resolved.forced, true);
  assert.deepEqual(resolved.llm, FORCED_LLM);
  assert.ok(resolved.notice.includes('キャッシュ'));
  assert.ok(!resolved.notice.includes(FORCED_LLM.apiKey));
});

test('forced-llm: 取得失敗でキャッシュ無し・不一致ならローカル＋notice', async () => {
  const server = { id: 's1', url: 'https://kinomi.example', token: '' };
  const unauthorized = mockFetch(() => ({ status: 401, body: { error: 'unauthorized' } }));
  const noCache = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: unauthorized.fetchImpl,
  });
  assert.equal(noCache.source, 'local');
  assert.equal(noCache.forced, false);
  assert.deepEqual(noCache.llm, LOCAL);
  assert.ok(noCache.notice.includes('ローカル設定'));

  // serverIdが違えば使わない
  const otherServerCache = {
    entries: {
      other: {
        serverId: 'other', url: 'https://kinomi.example',
        fetchedAt: '2026-12-24T00:00:00.000Z', llm: FORCED_LLM,
      },
    },
  };
  const mismatchedId = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: unauthorized.fetchImpl, cache: otherServerCache,
  });
  assert.equal(mismatchedId.source, 'local');

  // URLが違えば使わない（別サーバーの強制設定を流用しない）
  const otherUrlCache = {
    serverId: 's1', url: 'https://other.example',
    fetchedAt: '2026-12-24T00:00:00.000Z', llm: FORCED_LLM,
  };
  const mismatchedUrl = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: unauthorized.fetchImpl, cache: otherUrlCache,
  });
  assert.equal(mismatchedUrl.source, 'local');

  // 接続失敗でも同様にフォールバックする
  const offline = mockFetch(() => new Error('network down'));
  const offlineResolved = await resolveEffectiveLlm({
    localLlm: LOCAL, server, fetchImpl: offline.fetchImpl,
  });
  assert.equal(offlineResolved.source, 'local');
  assert.ok(offlineResolved.notice.includes('ローカル設定'));
});

test('forced-llm: サーバー未設定なら取得を試みずローカル設定', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ body: { forced: true, llm: FORCED_LLM } }));
  const resolved = await resolveEffectiveLlm({ localLlm: LOCAL, server: null, fetchImpl });
  assert.equal(calls.length, 0);
  assert.equal(resolved.source, 'local');
  assert.deepEqual(resolved.llm, LOCAL);
});

// ---------- forced-llm: キャッシュファイル ----------

test('forced-llm: キャッシュの読み書き（entries形式・0600）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-forced-'));
  const file = path.join(dir, 'sub', 'forced-llm-cache.json');
  assert.deepEqual(readForcedLlmCache(file), { entries: {} });

  const entry = {
    serverId: 's1', url: 'https://kinomi.example',
    fetchedAt: '2026-12-25T01:00:00.000Z', llm: FORCED_LLM,
  };
  writeForcedLlmCache(file, entry);
  writeForcedLlmCache(file, { ...entry, serverId: 's2', url: 'https://other.example' });
  const cache = readForcedLlmCache(file);
  assert.deepEqual(cache.entries.s1, entry);
  assert.equal(cache.entries.s2.url, 'https://other.example');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.throws(() => writeForcedLlmCache(file, { url: 'https://x.example' }), /serverId/);

  fs.writeFileSync(file, '壊れたJSON');
  assert.deepEqual(readForcedLlmCache(file), { entries: {} });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- remote / config ----------

test('remote: getForcedLlmSettings（secret=falseで ?secret=0）', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ body: { forced: false } }));
  const client = createRemoteClient({
    baseUrl: 'https://kinomi.example', token: 'tok-1', fetchImpl,
  });
  await client.getForcedLlmSettings();
  assert.equal(calls[0].url, 'https://kinomi.example/api/me/llm-settings');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-1');
  await client.getForcedLlmSettings({ secret: false });
  assert.equal(calls[1].url, 'https://kinomi.example/api/me/llm-settings?secret=0');
});

test('config: servers正規化・legacy引き継ぎ・forcedLlmCachePath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-config-'));
  const file = path.join(dir, 'config.json');
  assert.equal(forcedLlmCachePath(file), path.join(dir, 'forced-llm-cache.json'));

  fs.writeFileSync(file, JSON.stringify({
    server: {
      url: 'https://old.example', token: 'legacy-tok', deviceId: 'dev-9', username: 'enoki',
    },
  }));
  const migrated = loadConfig(file);
  assert.equal(activeServer(migrated.servers).url, 'https://old.example');
  assert.equal(activeServer(migrated.servers).token, 'legacy-tok');

  fs.writeFileSync(file, JSON.stringify({
    servers: {
      servers: [{
        id: 'home', name: '自宅', url: 'https://home.example/',
        token: 'tok-home', deviceId: 'dev-1', username: 'enoki',
      }],
      activeServerId: 'home',
    },
  }));
  const loaded = loadConfig(file);
  assert.equal(loaded.servers.servers.length, 1);
  assert.equal(activeServer(loaded.servers).url, 'https://home.example');
  assert.equal(activeServer(loaded.servers).token, 'tok-home');
  fs.rmSync(dir, { recursive: true, force: true });
});
