// GitHub REST APIクライアント。token任意（公開リポジトリの読み取りは無しでも可）。
// fetchImplを注入できるのでテストやプロキシ経由に差し替え可能。

export class GitHubError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.body = body;
  }
}

// "owner/repo" / https://github.com/owner/repo(.git) / git@github.com:owner/repo.git 等を分解
export function parseRepoUrl(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let m = s.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (m) return { owner: m[1], repo: m[2] };
  m = s.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)$/);
  if (m) return { owner: m[1], repo: m[2] };
  return null;
}

export function createGitHubClient({
  token = '',
  baseUrl = 'https://api.github.com',
  fetchImpl = fetch,
  userAgent = 'Kinomi',
} = {}) {
  async function request(method, apiPath, body) {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${apiPath}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      throw new GitHubError(
        `GitHub APIエラー ${res.status}: ${data?.message || text.slice(0, 300)}`,
        { status: res.status, body: data },
      );
    }
    return data;
  }

  function repoPath(owner, repo) {
    // ownerにURLや "owner/repo" を渡された場合も吸収する
    if (!repo) {
      const parsed = parseRepoUrl(owner);
      if (!parsed) throw new Error(`リポジトリ指定が不正です: ${owner}`);
      return `/repos/${parsed.owner}/${parsed.repo}`;
    }
    return `/repos/${owner}/${repo}`;
  }

  async function listIssues(owner, repo, { state = 'open', perPage = 30, includePullRequests = false, labels } = {}) {
    const params = new URLSearchParams({ state, per_page: String(perPage) });
    if (labels) params.set('labels', Array.isArray(labels) ? labels.join(',') : labels);
    const data = await request('GET', `${repoPath(owner, repo)}/issues?${params}`);
    const issues = (data || []).map((i) => ({
      number: i.number,
      title: i.title,
      state: i.state,
      url: i.html_url,
      author: i.user?.login || null,
      labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
      createdAt: i.created_at,
      updatedAt: i.updated_at,
      isPullRequest: Boolean(i.pull_request),
    }));
    return includePullRequests ? issues : issues.filter((i) => !i.isPullRequest);
  }

  async function createPullRequest(owner, repo, { title, head, base = 'main', body = '', draft = false } = {}) {
    if (!title || !head) throw new Error('createPullRequestにはtitleとheadが必要です');
    const data = await request('POST', `${repoPath(owner, repo)}/pulls`, {
      title, head, base, body, draft,
    });
    return {
      number: data.number,
      title: data.title,
      url: data.html_url,
      state: data.state,
      draft: data.draft,
      head: data.head?.ref,
      base: data.base?.ref,
    };
  }

  // 指定ref（ブランチ名・SHA・PR head）のチェックランとCI状態の要約
  async function getCheckRuns(owner, repo, ref) {
    if (!ref) throw new Error('getCheckRunsにはref（ブランチ名かSHA）が必要です');
    const data = await request('GET', `${repoPath(owner, repo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`);
    const runs = (data?.check_runs || []).map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status, // queued | in_progress | completed
      conclusion: r.conclusion, // success | failure | cancelled | skipped | null
      url: r.html_url,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    }));
    const counts = { success: 0, failure: 0, pending: 0, other: 0 };
    for (const r of runs) {
      if (r.status !== 'completed') counts.pending++;
      else if (r.conclusion === 'success' || r.conclusion === 'skipped' || r.conclusion === 'neutral') counts.success++;
      else if (r.conclusion === 'failure' || r.conclusion === 'timed_out' || r.conclusion === 'action_required') counts.failure++;
      else counts.other++;
    }
    const state = runs.length === 0 ? 'none'
      : counts.failure > 0 ? 'failure'
        : counts.pending > 0 ? 'pending'
          : 'success';
    return { total: data?.total_count ?? runs.length, state, counts, runs };
  }

  // (owner, repo, opts) と ({owner, repo, ...opts}) の両形式を受ける
  function normalize(owner, repo, opts) {
    if (owner && typeof owner === 'object') {
      const { owner: o, repo: r, ...rest } = owner;
      return [o, r, rest];
    }
    return [owner, repo, opts || {}];
  }

  async function createIssue(owner, repo, opts) {
    const [o, r, { title, body = '', labels, assignees }] = normalize(owner, repo, opts);
    if (!title) throw new Error('createIssueにはtitleが必要です');
    const data = await request('POST', `${repoPath(o, r)}/issues`, {
      title, body,
      ...(labels?.length ? { labels } : {}),
      ...(assignees?.length ? { assignees } : {}),
    });
    return { number: data.number, title: data.title, url: data.html_url, state: data.state };
  }

  async function commentOnIssue(owner, repo, opts) {
    const [o, r, { number, body }] = normalize(owner, repo, opts);
    if (!number || !body) throw new Error('commentOnIssueにはnumberとbodyが必要です');
    const data = await request('POST', `${repoPath(o, r)}/issues/${number}/comments`, { body });
    return { id: data.id, url: data.html_url, author: data.user?.login || null };
  }

  // PRへの通常コメントもIssues API共用
  const commentOnPullRequest = commentOnIssue;

  async function listPullRequests(owner, repo, opts) {
    const [o, r, { state = 'open', perPage = 30, base, head }] = normalize(owner, repo, opts);
    const params = new URLSearchParams({ state, per_page: String(perPage) });
    if (base) params.set('base', base);
    if (head) params.set('head', head);
    const data = await request('GET', `${repoPath(o, r)}/pulls?${params}`);
    return (data || []).map((pr) => ({
      number: pr.number, title: pr.title, state: pr.state, draft: pr.draft,
      url: pr.html_url, author: pr.user?.login || null,
      head: pr.head?.ref, headSha: pr.head?.sha, base: pr.base?.ref,
      createdAt: pr.created_at, updatedAt: pr.updated_at,
    }));
  }

  async function getPullRequest(owner, repo, opts) {
    const [o, r, { number }] = normalize(owner, repo, opts);
    if (!number) throw new Error('getPullRequestにはnumberが必要です');
    const pr = await request('GET', `${repoPath(o, r)}/pulls/${number}`);
    return {
      number: pr.number, title: pr.title, body: pr.body || '', state: pr.state,
      draft: pr.draft, merged: Boolean(pr.merged), mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state, url: pr.html_url,
      author: pr.user?.login || null,
      head: pr.head?.ref, headSha: pr.head?.sha, base: pr.base?.ref,
      changedFiles: pr.changed_files, additions: pr.additions, deletions: pr.deletions,
    };
  }

  async function mergePullRequest(owner, repo, opts) {
    const [o, r, { number, method = 'merge', commitTitle, commitMessage, sha }] = normalize(owner, repo, opts);
    if (!number) throw new Error('mergePullRequestにはnumberが必要です');
    if (!['merge', 'squash', 'rebase'].includes(method)) {
      throw new Error(`merge methodは merge/squash/rebase のいずれかです: ${method}`);
    }
    const data = await request('PUT', `${repoPath(o, r)}/pulls/${number}/merge`, {
      merge_method: method,
      ...(commitTitle ? { commit_title: commitTitle } : {}),
      ...(commitMessage ? { commit_message: commitMessage } : {}),
      ...(sha ? { sha } : {}),
    });
    return { merged: Boolean(data.merged), sha: data.sha, message: data.message };
  }

  async function reviewPullRequest(owner, repo, opts) {
    const [o, r, { number, event = 'COMMENT', body = '', comments }] = normalize(owner, repo, opts);
    if (!number) throw new Error('reviewPullRequestにはnumberが必要です');
    if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event)) {
      throw new Error(`review eventは COMMENT/APPROVE/REQUEST_CHANGES のいずれかです: ${event}`);
    }
    if (event !== 'APPROVE' && !body && !comments?.length) {
      throw new Error('COMMENT/REQUEST_CHANGESにはbodyが必要です');
    }
    const data = await request('POST', `${repoPath(o, r)}/pulls/${number}/reviews`, {
      event, body, ...(comments?.length ? { comments } : {}),
    });
    return { id: data.id, state: data.state, url: data.html_url };
  }

  // 行コメント。inReplyTo指定時は既存コメントへの返信
  async function createReviewComment(owner, repo, opts) {
    const [o, r, { number, body, commitId, path, line, side, inReplyTo }] = normalize(owner, repo, opts);
    if (!number || !body) throw new Error('createReviewCommentにはnumberとbodyが必要です');
    if (inReplyTo) {
      const data = await request('POST', `${repoPath(o, r)}/pulls/${number}/comments/${inReplyTo}/replies`, { body });
      return { id: data.id, url: data.html_url };
    }
    if (!commitId || !path || !line) {
      throw new Error('行コメントにはcommitIdとpathとlineが必要です（返信ならinReplyTo）');
    }
    const data = await request('POST', `${repoPath(o, r)}/pulls/${number}/comments`, {
      body, commit_id: commitId, path, line, ...(side ? { side } : {}),
    });
    return { id: data.id, url: data.html_url, path: data.path, line: data.line };
  }

  return {
    request,
    listIssues,
    createIssue,
    commentOnIssue,
    commentOnPullRequest,
    listPullRequests,
    getPullRequest,
    createPullRequest,
    mergePullRequest,
    reviewPullRequest,
    createReviewComment,
    getCheckRuns,
    getCiStatus: getCheckRuns,
  };
}

// 単発呼び出し用の薄いラッパー
export async function listIssues({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).listIssues(owner, repo, opts);
}
export async function createPullRequest({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).createPullRequest(owner, repo, opts);
}
export async function getCheckRuns({ owner, repo, ref, token, baseUrl, fetchImpl } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).getCheckRuns(owner, repo, ref);
}
export const getCiStatus = getCheckRuns;

export async function createIssue({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).createIssue(owner, repo, opts);
}
export async function commentOnIssue({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).commentOnIssue(owner, repo, opts);
}
export async function commentOnPullRequest({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).commentOnPullRequest(owner, repo, opts);
}
export async function listPullRequests({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).listPullRequests(owner, repo, opts);
}
export async function getPullRequest({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).getPullRequest(owner, repo, opts);
}
export async function mergePullRequest({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).mergePullRequest(owner, repo, opts);
}
export async function reviewPullRequest({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).reviewPullRequest(owner, repo, opts);
}
export async function createReviewComment({ owner, repo, token, baseUrl, fetchImpl, ...opts } = {}) {
  return createGitHubClient({ token, baseUrl, fetchImpl }).createReviewComment(owner, repo, opts);
}
