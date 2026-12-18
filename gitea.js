// Minimal Gitea REST API (/api/v1) client. No dependencies: uses the built-in fetch.

const TIMEOUT_MS = 30000;

const RAW_LIMIT = 5 * 1048576;

function giteaStatus(s) {
  switch (String(s || '').toLowerCase()) {
    case 'added': return 'A';
    case 'removed': case 'deleted': return 'D';
    case 'renamed': return 'R';
    case 'copied': return 'C';
    default: return 'M';
  }
}

// File list from a unified diff ("diff --git a/x b/y" headers).
function parseDiffFiles(diff) {
  const files = [];
  let cur = null;
  for (const line of String(diff || '').split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = { path: m[2], status: 'M', oldPath: m[1] !== m[2] ? m[1] : null }; if (cur.oldPath) cur.status = 'R'; files.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('new file mode')) cur.status = 'A';
    else if (line.startsWith('deleted file mode')) cur.status = 'D';
    else if (line.startsWith('@@')) cur = null;
  }
  return files;
}

// Runs fn over items with at most `limit` calls in flight; keeps the order.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

class GiteaError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function friendlyMessage(status, data) {
  const raw = clean((data && (data.message || data.error)) || '');
  switch (status) {
    case 401: return 'The token is invalid or expired. Enter a new token.';
    case 403: return 'You are not allowed to do this' + (raw ? `: ${raw}` : '.');
    case 404: return 'Not found' + (raw ? `: ${raw}` : ' (check the repository and the token permissions).');
    case 405: return 'Cannot merge' + (raw ? `: ${raw}` : ' (conflicts, missing approvals or failed checks).');
    case 409: return raw || 'Conflict: such a pull request already exists or the branch has changed.';
    case 422: return 'Gitea rejected the request' + (raw ? `: ${raw}` : '.');
    default: return raw ? `${raw} (HTTP ${status})` : `HTTP error ${status}`;
  }
}

// Server text is shown in the UI: keep it short and free of control characters.
function clean(s) {
  return String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

class Gitea {
  constructor(baseUrl, token) {
    this.base = String(baseUrl || '').replace(/\/+$/, '');
    this.token = token || '';
  }

  async req(method, path, body) {
    return (await this.send(method, path, body)).data;
  }

  // A file as text (diff views). Large or binary files are not shown.
  async rawText(path) {
    return (await this.send('GET', path, undefined, { raw: true })).data;
  }

  // Like req, plus the total item count Gitea reports for paged lists.
  async page(path) {
    const { data, total } = await this.send('GET', path);
    return { data, total };
  }

  async send(method, path, body, opts) {
    const raw = !!(opts && opts.raw);
    const headers = { Accept: raw ? '*/*' : 'application/json' };
    if (this.token) headers.Authorization = `token ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await fetch(`${this.base}/api/v1${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // Never follow redirects: the token must only go to the configured server.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new GiteaError(`${this.base} did not answer within ${TIMEOUT_MS / 1000} s`, 0);
      }
      const cause = e && e.cause ? ` (${clean(e.cause.code || e.cause.message || e.cause)})` : '';
      throw new GiteaError(`Could not connect to ${this.base}${cause}`, 0);
    }

    if (res.status >= 300 && res.status < 400 || res.type === 'opaqueredirect') {
      const to = res.headers.get('location');
      throw new GiteaError(
        `The server redirected the request${to ? ` to ${clean(to)}` : ''}. Set the Gitea URL to the final address (for example https://…).`,
        res.status
      );
    }

    if (raw && res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > RAW_LIMIT) return { data: `(The file is larger than ${RAW_LIMIT / 1048576} MB and is not shown)`, total: null };
      if (buf.subarray(0, 8000).includes(0)) return { data: '(Binary file)', total: null };
      return { data: buf.toString('utf8'), total: null };
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = { message: text }; }
    }
    if (!res.ok) throw new GiteaError(friendlyMessage(res.status, data), res.status);
    const total = parseInt(res.headers.get('x-total-count'), 10);
    return { data, total: Number.isFinite(total) ? total : null };
  }

  me() {
    return this.req('GET', '/user');
  }

  repo(owner, repo) {
    return this.req('GET', `/repos/${enc(owner)}/${enc(repo)}`);
  }

  // All branches (up to 1000). Gitea lists branches slowly, so after the first page, which tells
  // the total, the other pages are loaded a few at a time in parallel instead of one by one.
  async branches(owner, repo) {
    const url = (page, limit) => `/repos/${enc(owner)}/${enc(repo)}/branches?page=${page}&limit=${limit}`;
    const first = await this.page(url(1, 50));
    const chunk = Array.isArray(first.data) ? first.data : [];
    // The server may cap the page size below what was asked.
    const size = chunk.length;
    if (!size || (first.total == null && size < 50) || (first.total != null && first.total <= size)) return chunk;
    const pages = first.total != null ? Math.min(Math.ceil(first.total / size), 1000 / size | 0) : 20;
    const all = [chunk];
    if (first.total != null) {
      const rest = await mapLimit([...Array(pages - 1).keys()].map((i) => i + 2), 4,
        (p) => this.req('GET', url(p, size)).then((d) => (Array.isArray(d) ? d : [])));
      all.push(...rest);
    } else {
      for (let p = 2; p <= pages; p++) {
        const d = await this.req('GET', url(p, size));
        if (!Array.isArray(d) || !d.length) break;
        all.push(d);
        if (d.length < size) break;
      }
    }
    const seen = new Set();
    return all.flat().filter((b) => b && !seen.has(b.name) && seen.add(b.name));
  }

  // Recent commits of a branch, newest first. `not`: leave out commits reachable from that branch
  // (Gitea 1.22+; older servers ignore it, see ownCommits).
  commits(owner, repo, ref, limit, page = 1, not = null) {
    return this.req('GET', `/repos/${enc(owner)}/${enc(repo)}/commits?sha=${encodeURIComponent(ref)}&limit=${limit}&page=${page}` +
      `${not ? `&not=${encodeURIComponent(not)}` : ''}&stat=false&verification=false&files=false`);
  }

  // Commits of `head` that `base` does not have, newest first: what the branch itself added.
  // { commits, exact }: exact is false when the fork point is older than what was looked at.
  async ownCommits(owner, repo, head, base, limit = 200) {
    if (this.notSupported === undefined) {
      // A server that understands "not" returns nothing for base-not-base.
      const probe = await this.commits(owner, repo, base, 1, 1, base).catch(() => null);
      this.notSupported = Array.isArray(probe) && probe.length === 0;
    }
    if (this.notSupported) {
      const out = [];
      for (let page = 1; page <= 10 && out.length < limit; page++) {
        const list = await this.commits(owner, repo, head, 50, page, base);
        out.push(...(list || []));
        if (!list || list.length < 50) break;
      }
      return { commits: out.slice(0, limit), exact: true };
    }
    // Older servers: subtract the recent history of base.
    const pages = [1, 2, 3, 4, 5, 6];
    const [mine, ...theirs] = await Promise.all([
      this.commits(owner, repo, head, 50, 1),
      ...pages.map((p) => this.commits(owner, repo, base, 50, p).catch(() => [])),
    ]);
    const known = new Set(theirs.flat().map((c) => c.sha));
    const out = [];
    let exact = false;
    for (const c of mine || []) {
      if (known.has(c.sha)) { exact = true; break; }
      out.push(c);
    }
    return { commits: out, exact };
  }

  // One commit with its changed files. Older servers do not list files: then the diff is read instead.
  async commitFiles(owner, repo, sha) {
    const base = `/repos/${enc(owner)}/${enc(repo)}/git/commits/${encodeURIComponent(sha)}`;
    const c = await this.req('GET', `${base}?stat=false&verification=false&files=true`);
    let files = Array.isArray(c && c.files) ? c.files.map((f) => ({ path: f.filename, status: giteaStatus(f.status), oldPath: f.previous_filename || null })) : null;
    if (!files) files = parseDiffFiles(await this.rawText(`${base}.diff`));
    return { files, parents: ((c && c.parents) || []).map((p) => p.sha) };
  }

  raw(owner, repo, ref, file) {
    return this.rawText(`/repos/${enc(owner)}/${enc(repo)}/raw/${String(file).split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`);
  }

  pulls(owner, repo) {
    return this.req('GET', `/repos/${enc(owner)}/${enc(repo)}/pulls?state=open&sort=recentupdate&limit=50`);
  }

  createPull(owner, repo, { head, base, title, body }) {
    return this.req('POST', `/repos/${enc(owner)}/${enc(repo)}/pulls`, { head, base, title, body: body || '' });
  }

  merge(owner, repo, number, { style, deleteBranch }) {
    return this.req('POST', `/repos/${enc(owner)}/${enc(repo)}/pulls/${num(number)}/merge`, {
      Do: style,
      delete_branch_after_merge: !!deleteBranch,
    });
  }

  pull(owner, repo, number) {
    return this.req('GET', `/repos/${enc(owner)}/${enc(repo)}/pulls/${num(number)}`);
  }

  branch(owner, repo, name) {
    return this.req('GET', `/repos/${enc(owner)}/${enc(repo)}/branches/${encPath(name)}`);
  }

  // Combined CI status of a commit: success | pending | failure | error | '' (no checks).
  async status(owner, repo, ref) {
    const res = await this.req('GET', `/repos/${enc(owner)}/${enc(repo)}/commits/${enc(ref)}/status`);
    return (res && res.total_count ? res.state : '') || '';
  }

  // Update a pull request branch from its base on the server. style: 'rebase' (rewrites the branch) or 'merge'.
  updatePull(owner, repo, number, style) {
    const s = style === 'merge' ? 'merge' : 'rebase';
    return this.req('POST', `/repos/${enc(owner)}/${enc(repo)}/pulls/${num(number)}/update?style=${s}`);
  }

  // Search by name; "owner/repo" works too: search by the name, then filter by owner.
  async searchRepos(query) {
    let q = String(query || '').trim();
    let owner = '';
    const slash = q.lastIndexOf('/');
    if (slash >= 0) {
      owner = q.slice(0, slash).trim().toLowerCase();
      q = q.slice(slash + 1).trim();
    }
    const res = await this.req('GET', `/repos/search?q=${encodeURIComponent(q)}&sort=updated&order=desc&limit=50`);
    let list = (res && res.data) || [];
    if (owner) list = list.filter((r) => r.owner && String(r.owner.login).toLowerCase().startsWith(owner));
    return list;
  }
}

function enc(s) {
  return encodeURIComponent(s);
}

function encPath(s) {
  return String(s).split('/').map(encodeURIComponent).join('/');
}

function num(n) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new GiteaError('Invalid pull request number', 0);
  return n;
}

// owner/repo from a remote URL: https://host/owner/repo.git, git@host:owner/repo.git, ssh://git@host:2222/owner/repo.git
function parseRemote(url) {
  if (!url) return null;
  let host, path;
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(url);
  if (scp && !/^[a-z]+:\/\//i.test(url)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const u = new URL(url);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  const parts = path.replace(/^\/+/, '').replace(/\.git\/?$/, '').replace(/\/+$/, '').split('/');
  if (parts.length < 2) return null;
  return { host: host.toLowerCase(), owner: parts[parts.length - 2], repo: parts[parts.length - 1] };
}

module.exports = { mapLimit, parseDiffFiles, Gitea, GiteaError, parseRemote };
