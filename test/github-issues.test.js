import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGitHubClient, createIssue, mergePullRequest, reviewPullRequest,
} from '../src/github.js';

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const { status = 200, body = {} } = handler(url, init) || {};
    return { ok: status < 300, status, text: async () => JSON.stringify(body) };
  };
  return { calls, fetchImpl };
}

test('createIssue / commentOnIssue / commentOnPullRequest', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.endsWith('/issues')) return { status: 201, body: { number: 7, title: 'バグ', html_url: 'u7', state: 'open' } };
    return { status: 201, body: { id: 99, html_url: 'uc', user: { login: 'enoki' } } };
  });
  const client = createGitHubClient({ token: 't', fetchImpl });

  const issue = await client.createIssue({ owner: 'jikantoki', repo: 'kinomi', title: 'バグ', body: '詳細', labels: ['bug'], assignees: ['jikantoki'] });
  assert.equal(issue.number, 7);
  assert.equal(calls[0].url, 'https://api.github.com/repos/jikantoki/kinomi/issues');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].body, { title: 'バグ', body: '詳細', labels: ['bug'], assignees: ['jikantoki'] });
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t');

  const comment = await client.commentOnIssue('jikantoki', 'kinomi', { number: 7, body: '確認しました' });
  assert.equal(comment.id, 99);
  assert.ok(calls[1].url.endsWith('/issues/7/comments'));

  await client.commentOnPullRequest({ owner: 'jikantoki', repo: 'kinomi', number: 3, body: 'LGTM' });
  assert.ok(calls[2].url.endsWith('/issues/3/comments'));

  await assert.rejects(client.createIssue({ owner: 'a', repo: 'b' }), /title/);
  await assert.rejects(client.commentOnIssue({ owner: 'a', repo: 'b', number: 1 }), /body/);
});

test('listPullRequests / getPullRequest', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.includes('/pulls?')) {
      return { body: [{ number: 3, title: 'feat', state: 'open', draft: false, html_url: 'u3', user: { login: 'enoki' }, head: { ref: 'feat/x', sha: 'abc' }, base: { ref: 'main' } }] };
    }
    return { body: { number: 3, title: 'feat', body: '説明', state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', html_url: 'u3', head: { ref: 'feat/x', sha: 'abc' }, base: { ref: 'main' }, changed_files: 2, additions: 10, deletions: 1 } };
  });
  const client = createGitHubClient({ fetchImpl });
  const prs = await client.listPullRequests({ owner: 'jikantoki', repo: 'kinomi', base: 'main' });
  assert.equal(prs[0].head, 'feat/x');
  assert.ok(calls[0].url.includes('base=main'));

  const pr = await client.getPullRequest('jikantoki', 'kinomi', { number: 3 });
  assert.equal(pr.mergeable, true);
  assert.equal(pr.changedFiles, 2);
  assert.ok(calls[1].url.endsWith('/pulls/3'));
});

test('mergePullRequest（squash）と不正method', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ body: { merged: true, sha: 'def', message: 'ok' } }));
  const result = await mergePullRequest({ owner: 'jikantoki', repo: 'kinomi', number: 3, method: 'squash', fetchImpl });
  assert.equal(result.merged, true);
  assert.equal(calls[0].init.method, 'PUT');
  assert.ok(calls[0].url.endsWith('/pulls/3/merge'));
  assert.deepEqual(calls[0].body, { merge_method: 'squash' });

  const client = createGitHubClient({ fetchImpl });
  await assert.rejects(client.mergePullRequest({ owner: 'a', repo: 'b', number: 1, method: 'fast' }), /merge\/squash\/rebase/);
});

test('reviewPullRequest / createReviewComment', async () => {
  const { calls, fetchImpl } = mockFetch((url) => {
    if (url.endsWith('/reviews')) return { body: { id: 5, state: 'CHANGES_REQUESTED', html_url: 'ur' } };
    return { status: 201, body: { id: 6, html_url: 'uc', path: 'src/a.js', line: 10 } };
  });
  const review = await reviewPullRequest({
    owner: 'jikantoki', repo: 'kinomi', number: 3,
    event: 'REQUEST_CHANGES', body: 'ここ直して', fetchImpl,
  });
  assert.equal(review.state, 'CHANGES_REQUESTED');
  assert.deepEqual(calls[0].body, { event: 'REQUEST_CHANGES', body: 'ここ直して' });

  const client = createGitHubClient({ fetchImpl });
  const rc = await client.createReviewComment({
    owner: 'jikantoki', repo: 'kinomi', number: 3,
    body: '型が違う', commitId: 'abc', path: 'src/a.js', line: 10,
  });
  assert.equal(rc.id, 6);
  assert.deepEqual(calls[1].body, { body: '型が違う', commit_id: 'abc', path: 'src/a.js', line: 10 });

  await client.createReviewComment({ owner: 'jikantoki', repo: 'kinomi', number: 3, body: '了解', inReplyTo: 6 });
  assert.ok(calls[2].url.endsWith('/pulls/3/comments/6/replies'));

  await assert.rejects(client.reviewPullRequest({ owner: 'a', repo: 'b', number: 1, event: 'COMMENT' }), /body/);
  await assert.rejects(client.createReviewComment({ owner: 'a', repo: 'b', number: 1, body: 'x' }), /commitId/);
});

test('単発ラッパー createIssue', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ status: 201, body: { number: 8, title: '要望', html_url: 'u8', state: 'open' } }));
  const issue = await createIssue({ owner: 'jikantoki', repo: 'kinomi', title: '要望', fetchImpl });
  assert.equal(issue.number, 8);
  assert.deepEqual(calls[0].body, { title: '要望', body: '' });
});
