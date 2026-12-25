// ユーザー毎データのサーバー同期（v0.25）。
//
// サーバーAPI（別担当）:
//   GET /api/me/sync/:kind -> { data, updatedAt, version }
//   PUT /api/me/sync/:kind { data, version, updatedAt }
//     -> { data, updatedAt, version } / 競合時 409 で現在値
//   kind: reminders | schedules | memory | settings | chats
//
// ストア契約（stores[kind]）:
//   read()  -> data 本体、または { data, updatedAt }（Promise可）
//   write(data, { updatedAt, version, source }) -> ローカルへ反映（Promise可）
//   任意: getMeta()/setMeta(meta) で version/updatedAt を永続化できる
//   （無ければクライアント内メモリに保持する）
// get/set、load/save、list/replaceAll という名前でも受け付ける。
//
// 方針:
// - pull（ログイン時・起動時）と push（変更時、デバウンス）。
// - 競合は updatedAt の新しい方を採用し、結果に conflict:true と勝者を明示する。
// - 同期失敗ではローカルを消さず dirty のまま残し、結果に ok:false と理由を返す
//   （例外で呼び出し側を止めない）。
// - settings は秘密キー（apiKey/token/password/secret系）を送信前に除去する。

export const SYNC_KINDS = ['reminders', 'schedules', 'memory', 'settings', 'chats'];

const SECRET_KEY_RE = /(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|^pass$|^pwd$|secret|credential|private[_-]?key|client[_-]?secret)/i;

/** settings送信用に秘密キーを再帰的に除去したコピーを返す（元は変更しない）。 */
export function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = stripSecrets(v);
  }
  return out;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameData(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function toTime(value) {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}

// サーバー応答・409本文の形ゆれを吸収して { data, updatedAt, version } にする。
export function normalizeSyncRecord(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload.current && typeof payload.current === 'object'
    ? payload.current
    : (payload.record && typeof payload.record === 'object' ? payload.record : payload);
  if (!('data' in rec) && !('version' in rec) && !('updatedAt' in rec)) return null;
  return {
    data: 'data' in rec ? rec.data : null,
    updatedAt: rec.updatedAt || null,
    version: rec.version ?? null,
  };
}

function storeRead(store) {
  const fn = store.read || store.get || store.load || store.list;
  if (typeof fn !== 'function') throw new Error('syncストアに read() が必要です');
  return fn.call(store);
}

function storeWrite(store, data, meta) {
  const fn = store.write || store.set || store.save || store.replaceAll || store.replace;
  if (typeof fn !== 'function') throw new Error('syncストアに write() が必要です');
  return fn.call(store, data, meta);
}

export function createSyncClient({
  remote,
  stores = {},
  debounceMs = 1000,
  now = () => new Date(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  onEvent = null,
} = {}) {
  if (!remote || typeof remote.getSync !== 'function' || typeof remote.putSync !== 'function') {
    throw new Error('remote（getSync/putSync）が必要です');
  }

  const state = new Map(); // kind -> { version, updatedAt, dirty, timer, lastError, conflict }
  function st(kind) {
    if (!state.has(kind)) {
      state.set(kind, { version: null, updatedAt: null, dirty: false, timer: null, lastError: null, conflict: false, metaLoaded: false });
    }
    return state.get(kind);
  }

  function emit(event) {
    try { onEvent?.(event); } catch { /* 通知側で止めない */ }
  }

  function assertKind(kind) {
    if (!SYNC_KINDS.includes(kind)) {
      throw new Error(`sync kindが不正です: ${kind}（${SYNC_KINDS.join('/')}）`);
    }
    if (!stores[kind]) throw new Error(`syncストアが未登録です: ${kind}`);
  }

  async function loadMeta(kind) {
    const s = st(kind);
    if (s.metaLoaded) return;
    s.metaLoaded = true;
    const store = stores[kind];
    const getMeta = store.getMeta || store.readMeta;
    if (typeof getMeta === 'function') {
      try {
        const meta = await getMeta.call(store);
        if (meta) {
          s.version = meta.version ?? null;
          s.updatedAt = meta.updatedAt || null;
          s.dirty = Boolean(meta.dirty);
        }
      } catch { /* メタが読めなくても同期自体は試みる */ }
    }
  }

  async function saveMeta(kind) {
    const s = st(kind);
    const store = stores[kind];
    const setMeta = store.setMeta || store.writeMeta;
    if (typeof setMeta === 'function') {
      try {
        await setMeta.call(store, { version: s.version, updatedAt: s.updatedAt, dirty: s.dirty });
      } catch { /* メタ保存失敗で同期結果は変えない */ }
    }
  }

  async function readLocal(kind) {
    const raw = await storeRead(stores[kind]);
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw
        && ('updatedAt' in raw || 'version' in raw)) {
      return { data: raw.data, updatedAt: raw.updatedAt || null, version: raw.version ?? null };
    }
    const s = st(kind);
    return { data: raw ?? null, updatedAt: s.updatedAt, version: s.version };
  }

  function prepareForSend(kind, data) {
    const value = clone(data ?? null);
    return kind === 'settings' ? stripSecrets(value) : value;
  }

  async function adoptServer(kind, record, { conflict = false } = {}) {
    const s = st(kind);
    await storeWrite(stores[kind], clone(record.data ?? null), {
      updatedAt: record.updatedAt, version: record.version, source: 'server',
    });
    s.version = record.version ?? null;
    s.updatedAt = record.updatedAt || null;
    s.dirty = false;
    s.conflict = conflict;
    s.lastError = null;
    await saveMeta(kind);
    const result = {
      ok: true, kind, action: 'adopted-server', conflict,
      winner: conflict ? 'server' : undefined,
      version: s.version, updatedAt: s.updatedAt,
    };
    emit({ type: 'sync.adopted', ...result });
    return result;
  }

  async function push(kind, { _retried = false } = {}) {
    assertKind(kind);
    await loadMeta(kind);
    const s = st(kind);
    const local = await readLocal(kind);
    const localUpdatedAt = local.updatedAt || s.updatedAt || now().toISOString();
    const data = prepareForSend(kind, local.data);
    try {
      const response = await remote.putSync(kind, data, s.version, localUpdatedAt);
      const record = normalizeSyncRecord(response) || {};
      s.version = record.version ?? s.version;
      s.updatedAt = record.updatedAt || localUpdatedAt;
      s.dirty = false;
      s.conflict = false;
      s.lastError = null;
      await saveMeta(kind);
      const result = {
        ok: true, kind, action: 'pushed', conflict: _retried,
        winner: _retried ? 'local' : undefined,
        version: s.version, updatedAt: s.updatedAt,
      };
      emit({ type: 'sync.pushed', ...result });
      return result;
    } catch (err) {
      if (err?.status === 409 && !_retried) {
        const current = normalizeSyncRecord(err.body);
        if (current) {
          const localTime = toTime(localUpdatedAt);
          const serverTime = toTime(current.updatedAt);
          if (localTime !== null && (serverTime === null || localTime > serverTime)) {
            // ローカルの方が新しい: サーバーのversionを基準に1回だけ再送する。
            s.version = current.version ?? s.version;
            const retried = await push(kind, { _retried: true });
            return { ...retried, conflict: true, winner: retried.ok ? 'local' : undefined };
          }
          // サーバーの方が新しい（同刻含む）: サーバーを採用する。
          return adoptServer(kind, current, { conflict: true });
        }
      }
      // 失敗時はローカル保持。dirtyのまま残して次回再送できるようにする。
      s.dirty = true;
      s.lastError = err?.message || String(err);
      await saveMeta(kind);
      const result = {
        ok: false, kind, action: 'push-failed', conflict: err?.status === 409,
        error: s.lastError, keptLocal: true,
      };
      emit({ type: 'sync.failed', ...result });
      return result;
    }
  }

  async function pull(kind) {
    assertKind(kind);
    await loadMeta(kind);
    const s = st(kind);
    let record;
    try {
      record = normalizeSyncRecord(await remote.getSync(kind));
    } catch (err) {
      s.lastError = err?.message || String(err);
      const result = {
        ok: false, kind, action: 'pull-failed', conflict: false,
        error: s.lastError, keptLocal: true,
      };
      emit({ type: 'sync.failed', ...result });
      return result;
    }
    const local = await readLocal(kind);
    const localData = prepareForSend(kind, local.data);
    const hasLocal = local.data !== null && local.data !== undefined
      && !(Array.isArray(local.data) && local.data.length === 0)
      && !(local.data && typeof local.data === 'object' && !Array.isArray(local.data)
        && Object.keys(local.data).length === 0);
    const hasServer = record && record.data !== null && record.data !== undefined;

    if (!hasServer) {
      // サーバーにまだ無い。ローカルにあれば初回push、無ければ何もしない。
      if (hasLocal) return push(kind);
      s.version = record?.version ?? s.version;
      s.updatedAt = record?.updatedAt || s.updatedAt;
      await saveMeta(kind);
      return { ok: true, kind, action: 'empty', conflict: false, version: s.version, updatedAt: s.updatedAt };
    }

    if (sameData(localData, record.data)) {
      s.version = record.version ?? s.version;
      s.updatedAt = record.updatedAt || s.updatedAt;
      s.dirty = false;
      s.lastError = null;
      await saveMeta(kind);
      return { ok: true, kind, action: 'up-to-date', conflict: false, version: s.version, updatedAt: s.updatedAt };
    }

    const localTime = toTime(local.updatedAt || s.updatedAt);
    const serverTime = toTime(record.updatedAt);
    // ローカル未変更（dirtyでない）ならサーバーをそのまま取り込む。
    // 両方変わっていれば競合として新しい方を採用する。
    const conflict = s.dirty || (hasLocal && localTime !== null && serverTime !== null);
    if (hasLocal && localTime !== null && (serverTime === null || localTime > serverTime)) {
      s.version = record.version ?? s.version;
      const pushed = await push(kind);
      return { ...pushed, conflict, winner: pushed.ok && conflict ? 'local' : pushed.winner };
    }
    return adoptServer(kind, record, { conflict: Boolean(conflict && hasLocal) });
  }

  function kinds() {
    return SYNC_KINDS.filter((k) => stores[k]);
  }

  async function pullAll() {
    const results = [];
    for (const kind of kinds()) results.push(await pull(kind));
    return results;
  }

  async function pushAll() {
    const results = [];
    for (const kind of kinds()) results.push(await push(kind));
    return results;
  }

  /** 変更通知。dirtyにしてデバウンスpushを予約する。 */
  function notifyChanged(kind, { updatedAt } = {}) {
    assertKind(kind);
    const s = st(kind);
    s.dirty = true;
    s.updatedAt = updatedAt || now().toISOString();
    saveMeta(kind).catch(() => {});
    if (s.timer !== null) clearTimeoutImpl(s.timer);
    s.timer = setTimeoutImpl(() => {
      s.timer = null;
      push(kind).catch(() => {});
    }, debounceMs);
    s.timer?.unref?.();
  }

  /** 予約済みpushを即時実行する（終了時・テスト用）。 */
  async function flush(kind) {
    const targets = kind ? [kind] : kinds();
    const results = [];
    for (const k of targets) {
      const s = st(k);
      if (s.timer !== null) {
        clearTimeoutImpl(s.timer);
        s.timer = null;
        results.push(await push(k));
      }
    }
    return results;
  }

  function stop() {
    for (const s of state.values()) {
      if (s.timer !== null) clearTimeoutImpl(s.timer);
      s.timer = null;
    }
  }

  function status(kind) {
    if (kind) {
      const s = st(kind);
      return { kind, version: s.version, updatedAt: s.updatedAt, dirty: s.dirty, conflict: s.conflict, lastError: s.lastError };
    }
    return kinds().map((k) => status(k));
  }

  return { pull, push, pullAll, pushAll, notifyChanged, schedulePush: notifyChanged, flush, stop, status, kinds };
}
