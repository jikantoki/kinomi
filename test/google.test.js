import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPkce, buildAuthUrl, exchangeCode, refreshAccessToken,
  saveTokens, loadTokens, ensureAccessToken,
  listMessages, getMessageMetadata, searchUnread,
  listUpcomingEvents, listTodayEvents,
  authorizeWithLoopback, GoogleError, DEFAULT_GOOGLE_SCOPES,
} from '../src/google.js';

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body } = handler(String(url), init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { calls, fetchImpl };
}

test('PKCE: verifier長とchallengeの対応', () => {
  const { codeVerifier, codeChallenge, codeChallengeMethod } = createPkce();
  assert.equal(codeChallengeMethod, 'S256');
  assert.ok(codeVerifier.length >= 43 && codeVerifier.length <= 128);
  const expected = crypto.createHash('sha256').update(codeVerifier).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(codeChallenge, expected);
  assert.notEqual(createPkce().codeVerifier, codeVerifier);
});

test('認可URL: 必須パラメータと読み取り専用スコープ', () => {
  const { codeChallenge } = createPkce();
  const url = new URL(buildAuthUrl({
    clientId: 'cid.apps.googleusercontent.com',
    redirectUri: 'http://127.0.0.1:54321/',
    state: 'st-1',
    codeChallenge,
  }));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), 'cid.apps.googleusercontent.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321/');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge'), codeChallenge);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('state'), 'st-1');
  const scopes = url.searchParams.get('scope').split(' ');
  assert.deepEqual(scopes, DEFAULT_GOOGLE_SCOPES);
  assert.ok(scopes.every((s) => s.endsWith('.readonly')));
});

test('トークン交換: フォーム送信と正規化', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 's', token_type: 'Bearer' },
  }));
  const tokens = await exchangeCode({
    clientId: 'cid', clientSecret: 'secret', code: 'code-1',
    codeVerifier: 'verifier-1', redirectUri: 'http://127.0.0.1:1234/', fetchImpl,
  });
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'code-1');
  assert.equal(body.get('code_verifier'), 'verifier-1');
  assert.equal(body.get('client_secret'), 'secret');
  assert.equal(tokens.accessToken, 'at-1');
  assert.equal(tokens.refreshToken, 'rt-1');
  assert.ok(tokens.expiresAt > Date.now());
});

test('リフレッシュ: invalid_grantは分かりやすいエラー', async () => {
  const { fetchImpl } = mockFetch(() => ({
    status: 400,
    body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
  }));
  await assert.rejects(
    refreshAccessToken({ clientId: 'cid', refreshToken: 'rt-old', fetchImpl }),
    (err) => {
      assert.ok(err instanceof GoogleError);
      assert.equal(err.code, 'invalid_grant');
      assert.match(err.message, /7日/);
      return true;
    },
  );
});

test('トークン保存/読み込みとensureAccessToken', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinomi-google-'));
  const file = path.join(dir, 'tokens.json');
  saveTokens(file, { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000 });
  assert.equal(loadTokens(file).refreshToken, 'rt');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(loadTokens(path.join(dir, 'none.json')), null);

  // 期限内ならリフレッシュしない
  let called = false;
  const ok = await ensureAccessToken({
    clientId: 'cid',
    tokens: loadTokens(file),
    fetchImpl: async () => { called = true; throw new Error('should not be called'); },
  });
  assert.equal(ok.refreshed, false);
  assert.equal(called, false);

  // 期限切れならリフレッシュし、refreshTokenは保持される
  const { fetchImpl } = mockFetch(() => ({ body: { access_token: 'at-2', expires_in: 3600 } }));
  const fresh = await ensureAccessToken({
    clientId: 'cid',
    tokens: { accessToken: 'at-old', refreshToken: 'rt', expiresAt: Date.now() - 1000 },
    fetchImpl,
  });
  assert.equal(fresh.refreshed, true);
  assert.equal(fresh.accessToken, 'at-2');
  assert.equal(fresh.tokens.refreshToken, 'rt');
});

test('Gmail: 一覧・メタデータ・未読検索', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.includes('/users/me/messages?')) {
      return { body: { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 } };
    }
    return {
      body: {
        id: 'm1', threadId: 't1', snippet: '本文の冒頭…', internalDate: '1766620800000',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          headers: [
            { name: 'Subject', value: '請求書のご案内' },
            { name: 'From', value: 'billing@example.com' },
            { name: 'Date', value: 'Thu, 25 Dec 2026 09:00:00 +0900' },
          ],
        },
      },
    };
  });
  const list = await listMessages({ accessToken: 'at', query: 'is:unread', fetchImpl });
  assert.equal(list.messages[0].id, 'm1');
  assert.ok(calls[0].url.includes('q=is%3Aunread'));
  assert.equal(calls[0].init.headers.Authorization, 'Bearer at');

  const meta = await getMessageMetadata({ accessToken: 'at', id: 'm1', fetchImpl });
  assert.equal(meta.subject, '請求書のご案内');
  assert.equal(meta.from, 'billing@example.com');
  assert.equal(meta.unread, true);
  assert.ok(meta.internalDate.endsWith('Z'));

  const unread = await searchUnread({ accessToken: 'at', fetchImpl });
  assert.equal(unread.items.length, 1);
  assert.equal(unread.items[0].subject, '請求書のご案内');
});

test('Calendar: 今後の予定と今日の予定', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    body: {
      items: [
        {
          id: 'e1', summary: '定例会議', location: 'Meet',
          start: { dateTime: '2026-12-25T10:00:00+09:00' },
          end: { dateTime: '2026-12-25T11:00:00+09:00' },
          htmlLink: 'https://calendar.google.com/event?eid=e1', status: 'confirmed',
        },
        { id: 'e2', summary: '休暇', start: { date: '2026-12-26' }, end: { date: '2026-12-27' } },
      ],
    },
  }));
  const events = await listUpcomingEvents({
    accessToken: 'at', hoursAhead: 48, timeMin: new Date('2026-12-25T00:00:00+09:00'), fetchImpl,
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].summary, '定例会議');
  assert.equal(events[0].allDay, false);
  assert.equal(events[1].allDay, true);
  assert.ok(calls[0].url.includes('/calendars/primary/events?'));
  assert.ok(calls[0].url.includes('singleEvents=true'));

  const today = await listTodayEvents({
    accessToken: 'at', now: new Date('2026-12-25T12:00:00'), fetchImpl,
  });
  assert.equal(today.length, 2);
});

test('429/403クォータは分かりやすいエラー', async () => {
  const quota = mockFetch(() => ({
    status: 403,
    body: { error: { message: 'Quota exceeded', errors: [{ reason: 'rateLimitExceeded' }] } },
  }));
  await assert.rejects(
    listMessages({ accessToken: 'at', fetchImpl: quota.fetchImpl }),
    /クォータ上限/,
  );
  const usage = mockFetch(() => ({
    status: 403,
    body: { error: { message: 'usageLimits exceeded', errors: [{ reason: 'dailyLimitExceeded' }] } },
  }));
  await assert.rejects(
    listUpcomingEvents({ accessToken: 'at', fetchImpl: usage.fetchImpl }),
    /利用上限/,
  );
});

test('ループバック認可フロー: code受信→トークン交換', async () => {
  const { fetchImpl } = mockFetch(() => ({
    body: { access_token: 'at-loop', refresh_token: 'rt-loop', expires_in: 3600 },
  }));
  const tokens = await authorizeWithLoopback({
    clientId: 'cid',
    clientSecret: 'secret',
    fetchImpl,
    timeoutMs: 10_000,
    openUrl: async (authUrl) => {
      const u = new URL(authUrl);
      const redirect = new URL(u.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'code-loop');
      redirect.searchParams.set('state', u.searchParams.get('state'));
      const res = await fetch(redirect);
      assert.equal(res.status, 200);
    },
  });
  assert.equal(tokens.accessToken, 'at-loop');
  assert.equal(tokens.refreshToken, 'rt-loop');
});

test('ループバック認可フロー: state不一致は中断', async () => {
  await assert.rejects(
    authorizeWithLoopback({
      clientId: 'cid',
      timeoutMs: 10_000,
      openUrl: async (authUrl) => {
        const u = new URL(authUrl);
        const redirect = new URL(u.searchParams.get('redirect_uri'));
        redirect.searchParams.set('code', 'code-x');
        redirect.searchParams.set('state', 'wrong-state');
        await fetch(redirect).catch(() => {});
      },
    }),
    /stateが一致しません/,
  );
});
