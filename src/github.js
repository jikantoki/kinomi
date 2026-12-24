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

  return {
    request,
    listIssues,
    createPullRequest,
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
