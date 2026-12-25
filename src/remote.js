// Kinomi v0.4: アカウントサーバー経由の遠隔操作クライアント。
//
// 想定するサーバーAPI（すべてJSON）:
//   POST /api/login                 { username, password } -> { token, user }
//   POST /api/devices                    { name, platform, role } -> { id, ... }
//   GET  /api/devices                    -> [{ id, name, platform, role, online }]
//   POST /api/relay                      { toDeviceId, type:'task', payload:{instruction} }
//   GET  /api/relay?deviceId=&markRead=true -> { messages }
//   POST /api/notify                     { type:'approval-response', payload:{approvalId,decision} }
//   POST /api/notify                     { type, payload }  （全端末通知）
//   POST /api/knowhow                    { title, body, tags, scope }
//   GET  /api/knowhow                    -> [{ id, title, body, tags, ... }]
//   GET  /api/knowhow/:id
//   GET  /api/me/llm-settings[?secret=0] -> admin強制LLM設定
//
// レスポンスが { data: ... } でラップされていても、そのまま返っていても読める。

export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

export class RemoteError extends Error {
  constructor(message, { status = 0, body = null } = {}) {
    super(message);
    this.name = 'RemoteError';
    this.status = status;
    this.body = body;
  }
}

function normalizeBaseUrl(baseUrl) {
  const value = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!value) throw new RemoteError('サーバーURLが未設定です');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new RemoteError(`サーバーURLが不正です: ${value}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new RemoteError(`サーバーURLは http/https のみ対応です: ${value}`);
  }
  return value;
}

function unwrap(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && 'data' in payload && Object.keys(payload).length <= 3
      // 同期レコード { data, updatedAt, version } は data 本体が中身なので剥がさない
      && !('updatedAt' in payload) && !('version' in payload)) {
    return payload.data;
  }
  return payload;
}

export function normalizeDecision(decision) {
  if (decision === true) return 'allow';
  if (decision === false) return 'deny';
  const value = String(decision || '').trim().toLowerCase();
  if (['allow', 'approve', 'approved', 'yes', 'ok'].includes(value)) return 'allow';
  if (['deny', 'denied', 'reject', 'rejected', 'no', 'timeout'].includes(value)) return 'deny';
  throw new RemoteError(`承認判定が不正です: ${decision}`);
}

/**
 * 承認要求の待ち合わせ。
 * - 全端末へ通知した承認要求について、最初に届いた回答だけを採用する
 *   （first-response-wins）。2件目以降の respond() は false を返して無視する。
 * - timeoutMs（既定5分）以内に回答が無ければ自動的に deny で確定する。
 *   タイムアウトは例外ではなく通常の結果として解決する。
 */
export class ApprovalWaiter {
  constructor({
    timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    onTimeout = null,
    onSettle = null,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = {}) {
    this.timeoutMs = timeoutMs;
    this.onTimeout = onTimeout;
    this.onSettle = onSettle;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.pending = new Map();
    this.sequence = 0;
  }

  /**
   * 承認待ちを開始する。request は文字列IDでも { id, ... } でもよい。
   * 解決値: { id, decision, approved, reason: 'response'|'timeout', respondedBy, request, settledAt }
   */
  wait(request = {}) {
    const normalized = typeof request === 'string' ? { id: request } : { ...request };
    const id = String(normalized.id || `approval-${++this.sequence}`);
    normalized.id = id;
    if (this.pending.has(id)) {
      throw new RemoteError(`承認要求 ${id} は既に待機中です`);
    }
    const timeoutMs = normalized.timeoutMs ?? this.timeoutMs;
    return new Promise((resolve) => {
      const entry = { id, request: normalized, resolve, timer: null, startedAt: Date.now() };
      entry.timer = this.setTimeoutImpl(() => {
        this.#settle(id, 'deny', { reason: 'timeout', respondedBy: null });
      }, timeoutMs);
      // Nodeではタイマーだけでプロセスを生かし続けない。
      entry.timer?.unref?.();
      this.pending.set(id, entry);
    });
  }

  /** 回答を受け付ける。確定済み・未知のIDなら false（first-response-wins）。 */
  respond(id, decision, { respondedBy = null } = {}) {
    return this.#settle(String(id), normalizeDecision(decision), {
      reason: 'response',
      respondedBy,
    });
  }

  /** 待機中の承認要求ID一覧。 */
  pendingIds() {
    return [...this.pending.keys()];
  }

  #settle(id, decision, { reason, respondedBy }) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.timer !== null) this.clearTimeoutImpl(entry.timer);
    const result = {
      id,
      decision,
      approved: decision === 'allow',
      reason,
      respondedBy,
      request: entry.request,
      settledAt: new Date().toISOString(),
    };
    if (reason === 'timeout') this.onTimeout?.(result);
    this.onSettle?.(result);
    entry.resolve(result);
    return true;
  }
}

export function createApprovalWaiter(options = {}) {
  return new ApprovalWaiter(options);
}

export function createRemoteClient({
  baseUrl,
  token = '',
  deviceId = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const root = normalizeBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') {
    throw new RemoteError('fetchが利用できません。fetchImplを注入してください');
  }
  let currentToken = token || '';
  let currentDeviceId = deviceId || '';

  async function request(method, path, { body, query, auth = true } = {}) {
    const url = new URL(`${root}${path}`);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && currentToken) headers.Authorization = `Bearer ${currentToken}`;

    let response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new RemoteError(`サーバーに接続できません (${root}): ${err.message}`);
    }

    const text = typeof response.text === 'function' ? await response.text() : '';
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    const ok = response.ok ?? (response.status >= 200 && response.status < 300);
    if (!ok) {
      const detail = (payload && typeof payload === 'object' && (payload.error || payload.message))
        || (typeof payload === 'string' ? payload : '')
        || response.statusText
        || '不明なエラー';
      throw new RemoteError(`サーバーエラー ${response.status}: ${detail}`, {
        status: response.status,
        body: payload,
      });
    }
    return unwrap(payload);
  }

  const client = {
    get baseUrl() { return root; },
    get token() { return currentToken; },
    get deviceId() { return currentDeviceId; },
    setToken(value) { currentToken = value || ''; },
    setDeviceId(value) { currentDeviceId = value || ''; },

    async login(credentials = {}) {
      const { username, password } = credentials;
      if (!username || !password) throw new RemoteError('ユーザー名とパスワードが必要です');
      const result = await request('POST', '/api/login', {
        body: { username, password },
        auth: false,
      });
      const issued = result?.token || result?.accessToken || '';
      if (issued) currentToken = issued;
      return result;
    },

    async registerDevice(device = {}) {
      const result = await request('POST', '/api/devices', {
        body: {
          name: device.name || 'Kinomi client',
          platform: device.platform || 'unknown',
          role: device.role || 'operator',
          ...device,
        },
      });
      const id = result?.device?.id || result?.id || result?.deviceId || device.id || '';
      if (id) currentDeviceId = String(id);
      return result;
    },

    listDevices() {
      return request('GET', '/api/devices');
    },

    /**
     * トークン使用量をサーバーへ報告する（週間上限の集計用）。
     * 報告失敗でタスクを止めないため、例外は投げず { ok:false, error } を返す。
     */
    async reportTokenUsage({ promptTokens = 0, completionTokens = 0, totalTokens, model = '', estimated = false } = {}) {
      try {
        const result = await request('POST', '/api/usage/tokens', {
          body: {
            promptTokens: Math.max(0, Math.round(promptTokens) || 0),
            completionTokens: Math.max(0, Math.round(completionTokens) || 0),
            totalTokens: totalTokens !== undefined
              ? Math.max(0, Math.round(totalTokens) || 0)
              : Math.max(0, Math.round(promptTokens) || 0) + Math.max(0, Math.round(completionTokens) || 0),
            model: model || undefined,
            estimated: Boolean(estimated),
            deviceId: currentDeviceId || undefined,
          },
        });
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },

    /** 実行デバイスへタスク指示を送る。文字列なら指示文として扱う。 */
    sendTask(task, options = {}) {
      const body = typeof task === 'string'
        ? { instruction: task, ...options }
        : { ...task, ...options };
      if (!body.instruction) throw new RemoteError('タスク指示（instruction）が必要です');
      const toDeviceId = body.targetDeviceId || body.toDeviceId || options.targetDeviceId;
      if (!toDeviceId) throw new RemoteError('宛先デバイス（targetDeviceId）が必要です');
      return request('POST', '/api/relay', {
        body: { toDeviceId, type: 'task', fromDeviceId: currentDeviceId || undefined, payload: body },
      });
    },

    /**
     * リレー経由のメッセージ（タスク指示・承認要求・通知等）を取得する。
     * since に前回の cursor を渡すと差分だけが返る想定。
     */
    pollRelay({ deviceId: target = currentDeviceId, since, cursor, timeoutMs } = {}) {
      return request('GET', '/api/relay', {
        query: { deviceId: target, markRead: 'true' },
      });
    },

    respondApproval(approvalId, decision, options = {}) {
      if (!approvalId) throw new RemoteError('承認要求IDが必要です');
      return request('POST', '/api/notify', {
        body: {
          type: 'approval-response',
          payload: {
            approvalId,
            decision: normalizeDecision(decision),
            deviceId: options.deviceId || currentDeviceId || undefined,
          },
        },
      });
    },

    /** ログイン中の全端末へ通知する（承認要求の周知など）。 */
    notifyAll(notification = {}) {
      const body = typeof notification === 'string'
        ? { title: notification }
        : { ...notification };
      if (!body.title && !body.body) throw new RemoteError('通知の title か body が必要です');
      if (currentDeviceId && !body.fromDeviceId) body.fromDeviceId = currentDeviceId;
      return request('POST', '/api/notify', {
        body: { type: body.type || 'notification', payload: body },
      });
    },

    shareKnowhow(item = {}) {
      if (!item.title || !item.body) {
        throw new RemoteError('ノウハウの title と body が必要です');
      }
      return request('POST', '/api/knowhow', { body: item });
    },

    listKnowhow({ query, scope } = {}) {
      return request('GET', '/api/knowhow', { query: { q: query, scope } });
    },

    getKnowhow(id) {
      if (!id) throw new RemoteError('ノウハウIDが必要です');
      return request('GET', `/api/knowhow/${encodeURIComponent(id)}`);
    },

    /**
     * ユーザー毎データの同期取得（v0.25）。
     * kind: reminders|schedules|memory|settings
     * -> { data, updatedAt, version }
     */
    getSync(kind) {
      if (!kind) throw new RemoteError('sync kindが必要です');
      return request('GET', `/api/me/sync/${encodeURIComponent(kind)}`);
    },

    /**
     * ユーザー毎データの同期保存。version は前回取得した版（楽観ロック）。
     * 競合時は 409 の RemoteError（body に現在値）になる。
     */
    putSync(kind, data, version, updatedAt) {
      if (!kind) throw new RemoteError('sync kindが必要です');
      const body = { data: data ?? null };
      if (version !== undefined && version !== null) body.version = version;
      if (updatedAt) body.updatedAt = updatedAt;
      return request('PUT', `/api/me/sync/${encodeURIComponent(kind)}`, { body });
    },

    /**
     * admin強制LLM設定を取得する（v0.29）。
     * secret=false の場合は ?secret=0 を付け、apiKeyを含まない形で取得する
     * （表示・確認用）。既定（secret=true）は実行に使う完全な設定。
     */
    getForcedLlmSettings({ secret = true } = {}) {
      return request('GET', '/api/me/llm-settings', {
        query: secret === false ? { secret: '0' } : {},
      });
    },

    /**
     * 承認要求を全端末へ通知し、回答を待つ。
     * 戻り値 { id, promise, respond }。promise は5分（timeoutMs）で自動denyに解決する。
     * どの端末から回答が来ても respond() に流し込めば first-response-wins で確定する。
     */
    async requestApproval(request = {}, { waiter = new ApprovalWaiter() } = {}) {
      const id = String(request.id || `approval-${Date.now()}`);
      const promise = waiter.wait({ ...request, id });
      await client.notifyAll({
        type: 'approval.requested',
        title: request.title || '承認要求',
        body: request.body || request.summary || '',
        data: { approvalId: id, ...request },
      });
      return {
        id,
        promise,
        respond: (decision, options) => waiter.respond(id, decision, options),
      };
    },
  };

  return client;
}
