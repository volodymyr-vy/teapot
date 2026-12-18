const vscode = require('vscode');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { Gitea, parseRemote, mapLimit } = require('./gitea');

const SECRET_PREFIX = 'giteaPr.token:';
const CONTAINER = 'giteaPr';
const REPO_VIEW = 'giteaPr.repo';
const STASH_VIEW = 'giteaPr.stashes';
const CHANGES_VIEW = 'giteaPr.changes';
const UDV_ID = 'ashchur.universal-diff-viewer';
const REPO_KEY = 'teapot.repo';       // workspace: the repository picked by hand for this folder
const RECENT_KEY = 'teapot.recent';   // all windows: recently used repositories, newest first
const LAYOUT_KEY = 'teapot.layout';   // column widths and collapsed branch folders of the tab
const CLONES_KEY = 'teapot.clones';   // "host/owner/repo" -> folder of a local clone
const PANEL_TYPE = 'giteaPr.panel';
const CONTENT_SCHEME = 'teapot-gitea';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const HISTORY_SIZE = 60;

function activate(context) {
  new Teapot(context).start();
}

function deactivate() {}

class Teapot {
  constructor(context) {
    this.ctx = context;
    this.state = { stage: 'loading' };
    this.loading = false;
    this.override = null;   // {owner, repo}: Gitea repository picked by hand
    this.localPick = null;  // local repository picked by hand or in Source Control
    this.currentLocal = null;
    this.gitApi = null;
    this.watched = new Set();
    this.lastKey = undefined;
    this.seq = 0;
    this.panel = null;
    this.panelReady = false;
    this.focus = null;      // where the tab should jump to: {section:'new', head} or {pr: 12}
    this.repoTree = new RepoTree(this);
    this.stashTree = new StashTree(this);
    this.changesTree = new ChangesTree(this);
    this.session = crypto.randomBytes(4).toString('hex');
    this.commitInfo = new Map(); // sha -> {source, parents, files}: what the tab may ask about
    this.localTimer = null;
  }

  start() {
    const c = this.ctx;
    this.repoView = vscode.window.createTreeView(REPO_VIEW, { treeDataProvider: this.repoTree });
    this.stashView = vscode.window.createTreeView(STASH_VIEW, { treeDataProvider: this.stashTree });
    this.changesView = vscode.window.createTreeView(CHANGES_VIEW, { treeDataProvider: this.changesTree, showCollapseAll: true });
    this.changesTree.view = this.changesView;
    const views = [this.repoView, this.stashView];
    const cmd = (id, fn) => vscode.commands.registerCommand(id, (...args) => this.guard(() => fn(...args)));
    const onShow = (e) => { if (e.visible) this.onSidebarShown(); };

    c.subscriptions.push(
      ...views,
      this.changesView,
      vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, { provideTextDocumentContent: (uri) => this.serverFile(uri) }),
      cmd('giteaPr.showBranch', (x) => this.openPanel(false, { branch: branchName(x) })),
      cmd('giteaPr.fetch', () => this.fetchRemote()),
      cmd('giteaPr.pull', () => this.pullCurrent()),
      cmd('giteaPr.stash', () => this.stash()),
      cmd('giteaPr.checkout', (x) => this.checkout(branchName(x))),
      ...views.map((v) => v.onDidChangeVisibility(onShow)),
      cmd('giteaPr.open', () => this.openPanel(false)),
      cmd('giteaPr.refresh', () => this.refresh()),
      cmd('giteaPr.pickRepo', () => this.pickRepo()),
      cmd('giteaPr.resetRepo', () => this.resetRepo()),
      cmd('giteaPr.setToken', () => this.setToken()),
      cmd('giteaPr.signOut', () => this.signOut()),
      cmd('giteaPr.setUrl', () => this.setUrl()),
      cmd('giteaPr.openTokenPage', () => this.openUrl(`${this.baseUrl()}/user/settings/applications`)),
      cmd('giteaPr.push', (x) => this.push(branchName(x))),
      cmd('giteaPr.stashApply', (x) => x && x.stash && this.stashApply(x.stash.index)),
      cmd('giteaPr.stashPop', (x) => x && x.stash && this.stashApply(x.stash.index, true)),
      cmd('giteaPr.stashDrop', (x) => x && x.stash && this.stashDrop(x.stash.index)),
      cmd('giteaPr.stashShow', (x) => x && x.stash && this.stashShow(x.stash.index)),
      cmd('giteaPr.createBranch', (x) => this.createBranch(branchName(x))),
      cmd('giteaPr.viewChanges', (x) => (x && x.pr ? this.viewChanges(x.pr.head, x.pr.base) : this.viewChanges(branchName(x)))),
      cmd('giteaPr.openChange', (c) => this.changesTree.open(c)),
      cmd('giteaPr.clearChanges', () => this.changesTree.show(null)),
      cmd('giteaPr.newPr', (x) => this.newPr(branchName(x))),
      cmd('giteaPr.showPr', (x) => this.openPanel(false, { pr: prNumber(x) })),
      cmd('giteaPr.mergePr', (x) => this.mergeFromSidebar(prNumber(x))),
      cmd('giteaPr.rebasePr', (x) => this.rebasePr(prNumber(x))),
      cmd('giteaPr.openInBrowser', (x) => this.openInBrowser(x)),
      cmd('giteaPr.compare', (x) => this.compare(branchName(x))),
      cmd('giteaPr.copyLink', (x) => this.copyLink(x)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('giteaPr.url')) this.refresh();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshIfRepoChanged())
    );

    this.restoreRepo();

    this.setContext('teapot.stage', 'loading');
    this.refresh();
    if (views.some((v) => v.visible)) this.onSidebarShown();
  }

  // ---------- common ----------

  async guard(fn) {
    try {
      return await fn();
    } catch (e) {
      this.reportError(e);
    }
  }

  reportError(e) {
    // Already explained to the user (for example "clone it first"): only unlock the tab.
    if (e instanceof Silent) return this.post({ type: 'idle' });
    const message = errorText(e);
    this.post({ type: 'error', message });
    vscode.window.showErrorMessage(`Teapot: ${message}`);
  }

  setContext(key, value) {
    vscode.commands.executeCommand('setContext', key, value);
  }

  // Only links to the configured Gitea server are opened: URLs come from server data
  // and from the webview, so anything else is ignored.
  openUrl(url) {
    if (!isServerUrl(url, this.baseUrl())) return;
    return vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  urlOf(x) {
    const S = this.state;
    if (typeof x === 'string') return x;
    if (x && x.pr) return x.pr.url;
    if (x && x.branch && S.repoUrl) return `${S.repoUrl}/src/branch/${pathEnc(x.branch)}`;
    return S.repoUrl;
  }

  openInBrowser(x) {
    return this.openUrl(this.urlOf(x));
  }

  // Rarely needed things, kept off the main screen.
  async moreMenu() {
    const S = this.state;
    const ready = S.stage === 'ready';
    const items = [
      ready && { label: '$(link) Copy Repository Link', run: () => this.copyLink(S.repoUrl) },
      ready && S.overridden && { label: '$(folder) Back to the Repository of the Open Folder', run: () => this.resetRepo() },
      ready && { label: '$(folder-opened) Use Another Clone Folder…', detail: S.local ? `Now: ${S.local.root || ''}` : undefined, run: () => this.locateClone() },
      ready && S.cloneUrl && { label: '$(cloud-download) Clone This Repository…', run: () => vscode.commands.executeCommand('git.clone', S.cloneUrl) },
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(key) Change Access Token…', run: () => this.setToken() },
      { label: '$(server) Change Gitea Server…', run: () => this.setUrl() },
      ready && { label: '$(sign-out) Sign Out', run: () => this.signOut() },
    ].filter(Boolean);
    const pick = await vscode.window.showQuickPick(items, { title: 'Teapot' });
    if (pick && pick.run) await pick.run();
  }

  async copyLink(x) {
    const url = this.urlOf(x);
    if (!isServerUrl(url, this.baseUrl())) return;
    await vscode.env.clipboard.writeText(url);
    vscode.window.setStatusBarMessage('$(check) Teapot: link copied', 2500);
  }

  compare(branch) {
    const S = this.state;
    if (S.stage !== 'ready' || !branch) return;
    return this.openUrl(`${S.repoUrl}/compare/${pathEnc(S.defaultBranch)}...${pathEnc(branch)}`);
  }

  onSidebarShown() {
    if (vscode.workspace.getConfiguration('giteaPr').get('openOnShow', true)) this.openPanel(true);
  }

  // ---------- settings and token ----------

  baseUrl() {
    return normalizeUrl(vscode.workspace.getConfiguration('giteaPr').get('url')) || '';
  }

  async token() {
    const base = this.baseUrl();
    return base ? (await this.ctx.secrets.get(SECRET_PREFIX + base)) || '' : '';
  }

  async client() {
    return new Gitea(this.baseUrl(), await this.token());
  }

  async setUrl() {
    const input = await vscode.window.showInputBox({
      title: 'Teapot: Gitea server URL',
      prompt: 'For example https://gitea.example.com. Any link from your Gitea works too.',
      value: this.baseUrl() || 'https://',
      ignoreFocusOut: true,
      validateInput: (v) => (normalizeUrl(v) ? null : 'Enter a URL like https://gitea.example.com'),
    });
    const url = normalizeUrl(input);
    if (!url) return;
    if (!isSecureUrl(url)) {
      const ok = await vscode.window.showWarningMessage(
        `${url} is not HTTPS.`,
        { modal: true, detail: 'Your access token would be sent unencrypted and could be intercepted on the network. Use HTTPS unless this server is only reachable on a trusted network.' },
        'Use Anyway'
      );
      if (ok !== 'Use Anyway') return;
    }
    await vscode.workspace.getConfiguration('giteaPr').update('url', url, vscode.ConfigurationTarget.Global);
    if (!(await this.token())) await this.setToken();
  }

  async setToken() {
    const base = this.baseUrl();
    if (!base) return this.setUrl();
    const token = await vscode.window.showInputBox({
      title: `Teapot: Gitea token for ${base}`,
      prompt: `Create a token at ${base}/user/settings/applications (repository: Read and Write, user: Read) and paste it here`,
      password: true,
      ignoreFocusOut: true,
    });
    if (!token || !token.trim()) return;
    try {
      const user = await new Gitea(base, token.trim()).me();
      await this.ctx.secrets.store(SECRET_PREFIX + base, token.trim());
      vscode.window.showInformationMessage(`Teapot: signed in as ${user.login}`);
    } catch (e) {
      vscode.window.showErrorMessage(`Teapot: the token was rejected: ${errorText(e)}`);
    }
    await this.refresh();
  }

  async signOut() {
    const base = this.baseUrl();
    if (!base) return;
    const ok = await vscode.window.showWarningMessage(
      `Sign out of ${base}?`,
      { modal: true, detail: 'The stored access token is deleted from VS Code. Revoke it in Gitea too if you no longer need it.' },
      'Sign Out'
    );
    if (ok !== 'Sign Out') return;
    await this.ctx.secrets.delete(SECRET_PREFIX + base);
    await this.refresh();
  }

  // ---------- git ----------

  async git() {
    if (this.gitApi) return this.gitApi;
    const ext = vscode.extensions.getExtension('vscode.git');
    if (!ext) return null;
    const exp = ext.isActive ? ext.exports : await ext.activate();
    this.gitApi = exp.getAPI(1);
    this.ctx.subscriptions.push(
      this.gitApi.onDidOpenRepository(() => this.refresh()),
      this.gitApi.onDidCloseRepository((r) => {
        if (sameRepo(r, this.localPick)) this.localPick = null;
        this.refresh();
      })
    );
    return this.gitApi;
  }

  async localRepo() {
    const api = await this.git();
    if (!api || api.repositories.length === 0) return null;
    // Clones that Teapot opened from elsewhere (Locate Clone) never stand in for the open folder.
    const inFolder = api.repositories.filter((r) => vscode.workspace.getWorkspaceFolder(r.rootUri));
    const repos = inFolder.length ? inFolder : api.repositories;
    if (repos.length === 1) return repos[0];
    if (this.localPick) {
      const picked = repos.find((r) => sameRepo(r, this.localPick));
      if (picked) return picked;
    }
    const active = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
    if (active) {
      const r = api.getRepository(active);
      if (r) return r;
    }
    return repos.find((r) => r.ui && r.ui.selected) || repos[0];
  }

  // The local repository's remote that points at the configured Gitea host.
  giteaRemote(local) {
    let baseHost = '';
    try { baseHost = new URL(this.baseUrl()).hostname.toLowerCase(); } catch { /* no URL yet */ }
    const remotes = local.state.remotes
      .map((r) => ({ name: r.name, parsed: parseRemote(r.fetchUrl || r.pushUrl) }))
      .filter((r) => r.parsed && r.parsed.host === baseHost);
    return remotes.find((r) => r.name === 'origin') || remotes[0] || null;
  }

  watch(repo) {
    // The git API hands out a new wrapper object on every call: repositories are compared by folder.
    if (!repo || this.watched.has(repoKey(repo))) return;
    this.watched.add(repoKey(repo));
    this.ctx.subscriptions.push(
      repo.state.onDidChange(() => {
        if (!sameRepo(repo, this.currentLocal)) return;
        this.scheduleLocal(repo);
        // Redraw only when the branch or the number of unpushed commits changes.
        const h = repo.state.HEAD || {};
        const key = `${repo.rootUri.fsPath}|${h.name}|${h.ahead}|${h.upstream ? 1 : 0}`;
        if (key !== this.lastKey) {
          this.lastKey = key;
          this.refresh();
        }
      })
    );
    // A repository selected in Source Control becomes the current one.
    if (repo.ui && repo.ui.onDidChange) {
      this.ctx.subscriptions.push(
        repo.ui.onDidChange(() => {
          const api = this.gitApi;
          if (!repo.ui.selected || !api || api.repositories.length < 2 || this.override) return;
          if (sameRepo(this.localPick, repo)) return;
          this.localPick = repo;
          this.refreshIfRepoChanged();
        })
      );
    }
  }

  async refreshIfRepoChanged() {
    const api = this.gitApi;
    if (!api || api.repositories.length < 2 || this.override) return;
    const r = await this.localRepo();
    if (r && !sameRepo(r, this.currentLocal)) this.refresh();
  }

  // Which Gitea repository to show: detected from the open folder's remote, or picked by hand.
  async target() {
    const local = await this.localRepo();
    this.currentLocal = local;
    const api = this.gitApi;
    if (api) api.repositories.forEach((r) => this.watch(r));

    let detected = null;
    if (local) {
      const remote = this.giteaRemote(local);
      if (remote) {
        detected = { owner: remote.parsed.owner, repo: remote.parsed.repo, remoteName: remote.name, local };
        this.rememberClone(detected.owner, detected.repo, local);
        this.addRecent(detected.owner, detected.repo);
      }
    }

    // A folder without a Gitea repository (or no folder): open the repository used last.
    if (!this.override && !detected) {
      const last = this.recent()[0];
      if (last) this.override = { owner: last.owner, repo: last.repo };
    }

    if (this.override) {
      const same = detected &&
        detected.owner.toLowerCase() === this.override.owner.toLowerCase() &&
        detected.repo.toLowerCase() === this.override.repo.toLowerCase();
      if (same) return detected;
      // A clone of the picked repository may live outside the open folder: use it if we know one.
      const found = await this.findClone(this.override.owner, this.override.repo);
      if (found) {
        this.currentLocal = found.local;
        return { ...this.override, remoteName: found.remoteName, local: found.local, overridden: true };
      }
      return { ...this.override, remoteName: null, local: null, overridden: true };
    }
    return detected;
  }

  // ---------- loading state ----------

  async refresh() {
    const seq = ++this.seq;
    this.loading = true;
    this.post({ type: 'loading' });
    let state;
    try {
      state = await vscode.window.withProgress({ location: { viewId: REPO_VIEW } }, () => this.load());
    } catch (e) {
      state = { stage: 'error', message: errorText(e), baseUrl: this.baseUrl() };
    }
    if (seq !== this.seq) return;
    this.loading = false;
    state.rev = `${this.session}-${seq}`;
    this.state = state;
    this.publish();
  }

  publish() {
    const S = this.state;
    const ready = S.stage === 'ready';
    this.setContext('teapot.stage', S.stage);
    this.setContext('teapot.overridden', !!S.overridden);
    this.setContext('teapot.canCreate', ready && S.branches.length > 0);
    this.setContext('teapot.local', ready && !!S.local);
    this.repoTree.changed();
    this.stashTree.changed();
    this.repoView.description = ready ? `${S.owner}/${S.repo}` : '';
    this.stashView.description = ready && S.local && S.local.stashes.length ? String(S.local.stashes.length) : '';
    // Open pull requests are counted on the Teapot icon; the list itself is on the tab.
    this.repoView.badge = ready && S.pulls.length
      ? { value: S.pulls.length, tooltip: `${S.pulls.length} open pull request${S.pulls.length === 1 ? '' : 's'}` }
      : undefined;
    this.postState();
  }

  async load() {
    const baseUrl = this.baseUrl();
    if (!baseUrl) return { stage: 'noUrl' };
    const token = await this.token();
    if (!token) return { stage: 'noToken', baseUrl };

    const g = new Gitea(baseUrl, token);
    let user;
    try {
      user = await g.me();
    } catch (e) {
      if (e.status === 401) return { stage: 'noToken', baseUrl, bad: true };
      throw e;
    }

    const t = await this.target();
    if (!t) {
      const api = this.gitApi;
      const hosts = new Set();
      for (const r of (api && api.repositories) || []) {
        for (const rem of r.state.remotes) {
          const p = parseRemote(rem.fetchUrl || rem.pushUrl);
          if (p) hosts.add(p.host);
        }
      }
      return { stage: 'noRepo', baseUrl, user: user.login, remoteHosts: [...hosts], hasLocal: !!this.currentLocal };
    }

    // Archived repositories and repositories with pull requests disabled answer 404: show an empty list.
    const pullsP = g.pulls(t.owner, t.repo).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    // CI states load while the (slow) branch list is still coming.
    const statusesP = pullsP.then((list) => mapLimit(list || [], 6, (p) =>
      p.head && p.head.sha ? g.status(t.owner, t.repo, p.head.sha).catch(() => '') : ''), () => []);
    const [info, branches, pulls, statuses] = await Promise.all([g.repo(t.owner, t.repo), g.branches(t.owner, t.repo), pullsP, statusesP]);

    const time = (b) => Date.parse((b.commit && b.commit.timestamp) || 0) || 0;
    branches.sort((a, b) => time(b) - time(a));

    const head = t.local && t.local.state.HEAD;
    const currentBranch = (head && head.name) || null;
    const onServer = !!currentBranch && branches.some((b) => b.name === currentBranch);
    const canPush = !!(t.local && t.remoteName && currentBranch);
    const ahead = head && head.upstream ? head.ahead || 0 : 0;
    const locals = t.local ? await localBranches(t.local) : [];

    const styles = [];
    if (info.allow_merge_commits !== false) styles.push({ id: 'merge', label: 'Merge commit' });
    if (info.allow_squash_merge !== false) styles.push({ id: 'squash', label: 'Squash' });
    if (info.allow_rebase !== false) styles.push({ id: 'rebase', label: 'Rebase' });
    if (info.allow_rebase_explicit !== false) styles.push({ id: 'rebase-merge', label: 'Rebase + merge commit' });
    if (info.allow_fast_forward_only_merge) styles.push({ id: 'fast-forward-only', label: 'Fast-forward only' });
    const defaultStyle = styles.some((s) => s.id === info.default_merge_style)
      ? info.default_merge_style
      : styles[0] && styles[0].id;

    const tips = new Map(branches.map((b) => [b.name, b.commit && b.commit.id]));

    // One entry per branch name: on the server, local, or both.
    // unpushed: a local branch that is missing on the server or has commits its upstream lacks.
    const localMap = new Map(locals.map((l) => [l.name, l]));
    const list = branches.map((b) => {
      const l = localMap.get(b.name);
      return {
        name: b.name,
        message: firstLine(b.commit && b.commit.message),
        date: (b.commit && b.commit.timestamp) || null,
        onServer: true,
        local: !!l,
        ahead: l ? l.ahead : 0,
        behind: l ? l.behind : 0,
        // Without an upstream, a local tip that differs from the server tip may hold unpushed work.
        unpushed: !!(l && t.remoteName && (l.upstream ? l.ahead > 0 : l.commit !== (b.commit && b.commit.id))),
      };
    });
    const serverNames = new Set(branches.map((b) => b.name));
    const localOnly = locals.filter((l) => !serverNames.has(l.name));
    const messages = await Promise.all(localOnly.slice(0, 40).map((l) =>
      l.commit ? t.local.getCommit(l.commit).then((c) => firstLine(c && c.message), () => '') : ''));
    localOnly.forEach((l, i) => list.push({
      name: l.name, message: messages[i] || '', date: null, onServer: false, local: true,
      ahead: l.ahead, behind: 0, unpushed: !!t.remoteName,
    }));
    const unpushed = new Set(list.filter((b) => b.unpushed).map((b) => b.name));

    return {
      stage: 'ready',
      baseUrl,
      user: user.login,
      owner: t.owner,
      repo: t.repo,
      repoUrl: info.html_url,
      description: info.description || '',
      fromFolder: !!t.local,
      folder: t.local ? path.basename(t.local.rootUri.fsPath) : null,
      overridden: !!t.overridden,
      defaultBranch: info.default_branch,
      currentBranch,
      currentOnServer: onServer,
      ahead,
      canPush,
      cloneUrl: info.clone_url || null,
      local: t.local ? await this.localInfo(t.local) : null,
      hasLocal: !!t.local,
      udv: !!vscode.extensions.getExtension(UDV_ID),
      remoteName: t.remoteName || null,
      needsPush: canPush && (!onServer || ahead > 0),
      branches: list,
      pulls: (pulls || []).map((p, i) => {
        const pr = describePull(p, tips.get(p.base && p.base.ref), statuses[i]);
        pr.blockers = blockersOf(pr, { unpushed: unpushed.has(pr.head) || (pr.head === currentBranch && canPush && ahead > 0) });
        return pr;
      }),
      mergeStyles: styles,
      defaultStyle,
      defaultDelete: !!info.default_delete_branch_after_merge,
    };
  }

  // ---------- Teapot tab ----------

  openPanel(preserveFocus, focus) {
    if (focus) this.focus = focus;
    if (this.panel) {
      this.panel.reveal(undefined, preserveFocus);
      this.postState();
      return;
    }
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(
      PANEL_TYPE,
      'Teapot',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] }
    );
    panel.iconPath = vscode.Uri.joinPath(media, 'tab.svg');
    panel.webview.html = this.html(panel.webview, media);
    panel.webview.onDidReceiveMessage((m) => this.guard(() => this.onMessage(m)));
    panel.onDidDispose(() => {
      if (this.panel === panel) { this.panel = null; this.panelReady = false; }
    });
    this.panel = panel;
    this.panelReady = false;
  }

  newPr(head) {
    const S = this.state;
    if (S.stage !== 'ready') return this.openPanel(false);
    this.openPanel(false, { section: 'new', head: head || undefined });
  }

  post(msg) {
    if (this.panel && this.panelReady) this.panel.webview.postMessage(msg);
  }

  postState() {
    if (!this.panel || !this.panelReady) return;
    this.post({ type: 'state', state: this.state, loading: this.loading, focus: this.focus, layout: this.ctx.globalState.get(LAYOUT_KEY) || null });
    this.focus = null;
  }

  // Messages from the webview are treated as untrusted input: every field is checked.
  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const unbusy = (p) => p.catch((e) => { this.post({ type: 'idle' }); throw e; });
    switch (m.type) {
      case 'ready':
        this.panelReady = true;
        return this.postState();
      case 'refresh':
        return this.refresh();
      case 'setToken':
        return this.setToken();
      case 'setUrl':
        return this.setUrl();
      case 'tokenPage':
        return this.openUrl(`${this.baseUrl()}/user/settings/applications`);
      case 'pickRepo':
        return this.pickRepo();
      case 'resetRepo':
        return this.resetRepo();
      case 'layout': {
        // Only sane numbers and short folder names are kept.
        const w = (v) => (Number.isFinite(v) && v >= 120 && v <= 3000 ? Math.round(v) : null);
        const closed = strList(m.closed).filter((x) => x.length < 300).slice(0, 500);
        return this.ctx.globalState.update(LAYOUT_KEY, { wl: w(m.wl), wm: w(m.wm), closed });
      }
      case 'more':
        return this.moreMenu();
      case 'showSidebar':
        return vscode.commands.executeCommand(`workbench.view.extension.${CONTAINER}`);
      case 'open':
        return this.openUrl(str(m.url));
      case 'copy':
        return this.copyLink(str(m.url));
      case 'copyText': {
        const text = str(m.text);
        if (!/^[0-9a-f]{7,64}$/i.test(text)) return;
        await vscode.env.clipboard.writeText(text);
        return vscode.window.setStatusBarMessage('Teapot: copied', 2000);
      }
      case 'push':
        return unbusy(this.push(str(m.branch) || undefined));
      case 'newBranch':
        return this.createBranch(str(m.from) || undefined);
      case 'viewChanges':
        return this.viewChanges(str(m.head), str(m.base) || undefined);
      case 'create':
        return unbusy(this.create({
          head: str(m.head), base: str(m.base), title: str(m.title), body: str(m.body), pushFirst: m.pushFirst === true,
        }));
      case 'merge':
        return unbusy(this.mergeFromPanel(m));
      case 'rebase':
        return unbusy(this.rebasePr(int(m.number)));
      case 'history':
        return this.history(str(m.branch)).catch((e) => this.post({ type: 'history', branch: str(m.branch), error: errorText(e) }));
      case 'commitFiles':
        return this.commitFiles(str(m.sha)).catch((e) => this.post({ type: 'commitFiles', sha: str(m.sha), error: errorText(e) }));
      case 'openCommitFile':
        return this.openCommitFile(str(m.sha), str(m.path));
      case 'openLocalChange':
        return this.openLocalChange(str(m.path));
      case 'checkout':
        return unbusy(this.checkout(str(m.branch)));
      case 'fetch':
        return unbusy(this.fetchRemote());
      case 'pull':
        return unbusy(this.pullCurrent());
      case 'stash':
        return unbusy(this.stash({ paths: strList(m.paths), scope: ['staged', 'unstaged'].includes(m.scope) ? m.scope : null }));
      case 'stashApply':
        return unbusy(this.stashApply(stashIndex(m.index), m.pop === true));
      case 'stashDrop':
        return unbusy(this.stashDrop(stashIndex(m.index)));
      case 'clone':
        return this.state.cloneUrl && vscode.commands.executeCommand('git.clone', this.state.cloneUrl);
      case 'showStashes':
        return vscode.commands.executeCommand(`${STASH_VIEW}.focus`);
      case 'locateClone':
        return this.locateClone();
      case 'openScm':
        return vscode.commands.executeCommand('workbench.view.scm');
      case 'stage':
        return unbusy(this.stageFiles(strList(m.paths), true));
      case 'unstage':
        return unbusy(this.stageFiles(strList(m.paths), false));
      case 'resolve':
        return unbusy(this.resolveConflict(str(m.path), m.side === 'theirs' ? 'theirs' : 'ours'));
      case 'commit':
        return unbusy(this.commit(str(m.message)));
      case 'openInUdv':
        return this.openInUdv(str(m.path), m.staged === true);
    }
  }

  // ---------- history, files, local work ----------

  // git run directly, for what the git extension API does not offer (stash, plain commit diffs).
  async gitRun(repo, args, attempt = 0) {
    const api = await this.git();
    const bin = (api && api.git && api.git.path) || 'git';
    try {
      return await new Promise((resolve, reject) => {
        execFile(bin, args, { cwd: repo.rootUri.fsPath, maxBuffer: 16 * 1048576, windowsHide: true, timeout: 120000 },
          // git writes some failures (CONFLICT lines) to stdout: show whichever explains it.
          (e, out, err) => (e ? reject(new Error((String(err || '').trim() || String(out || '').trim() || e.message).slice(0, 800))) : resolve(out)));
      });
    } catch (e) {
      // VS Code's own git may be refreshing the status at this very moment: wait and try again.
      if (/index\.lock/.test(e.message) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        return this.gitRun(repo, args, attempt + 1);
      }
      throw new Error(gitErrorText(e.message));
    }
  }


  cloneKey(owner, repo) {
    let host = '';
    try { host = new URL(this.baseUrl()).host.toLowerCase(); } catch { /* no URL yet */ }
    return `${host}/${owner}/${repo}`.toLowerCase();
  }

  // The remote of a local repository that points at owner/repo on this Gitea, if any.
  remoteFor(local, owner, repo) {
    const remote = local && this.giteaRemote(local);
    if (!remote) return null;
    const same = remote.parsed.owner.toLowerCase() === owner.toLowerCase() &&
      remote.parsed.repo.toLowerCase() === repo.toLowerCase();
    return same ? remote : null;
  }

  rememberClone(owner, repo, local) {
    const all = { ...(this.ctx.globalState.get(CLONES_KEY) || {}) };
    const key = this.cloneKey(owner, repo), dir = local.rootUri.fsPath;
    if (all[key] === dir) return;
    all[key] = dir;
    this.ctx.globalState.update(CLONES_KEY, all);
  }

  // A local clone of owner/repo: one VS Code already has open, or one remembered from before.
  async findClone(owner, repo) {
    const api = await this.git();
    if (!api) return null;
    for (const local of api.repositories) {
      const remote = this.remoteFor(local, owner, repo);
      if (remote) return { local, remoteName: remote.name };
    }
    const dir = (this.ctx.globalState.get(CLONES_KEY) || {})[this.cloneKey(owner, repo)];
    if (!dir || !fs.existsSync(path.join(dir, '.git')) || typeof api.openRepository !== 'function') return null;
    try {
      const local = await api.openRepository(vscode.Uri.file(dir));
      const remote = this.remoteFor(local, owner, repo);
      if (!remote) return null;
      this.watch(local);
      return { local, remoteName: remote.name };
    } catch {
      return null;
    }
  }

  // Opens a folder as a repository. When git refuses it, says why instead of "not a repository".
  async openClone(api, uri) {
    const local = await api.openRepository(uri);
    if (local) return local;
    const dir = uri.fsPath;
    let why = '';
    try {
      await this.gitRun({ rootUri: uri }, ['rev-parse', '--show-toplevel']);
    } catch (e) {
      why = String(e.message || e);
    }
    if (/dubious ownership|safe\.directory/i.test(why)) {
      // Typical when VS Code runs as Administrator and the folder belongs to your own user.
      const trust = 'Trust This Folder';
      const a = await vscode.window.showWarningMessage(
        `Git does not trust ${dir} yet.`,
        {
          modal: true,
          detail: 'The folder belongs to another Windows user than the one VS Code runs as ' +
            '(for example, VS Code runs as Administrator). Git blocks such folders until you mark them safe.\n\n' +
            `Trust This Folder runs: git config --global --add safe.directory ${dir.replace(/\\/g, '/')}\n` +
            'Only do this for a folder you cloned yourself.',
        },
        trust
      );
      if (a !== trust) return null;
      const bin = (api.git && api.git.path) || 'git';
      await new Promise((resolve, reject) => execFile(bin,
        ['config', '--global', '--add', 'safe.directory', dir.replace(/\\/g, '/')],
        { windowsHide: true, timeout: 30000 },
        (e, out, err) => (e ? reject(new Error(String(err || e.message).trim())) : resolve())));
      const again = await api.openRepository(uri);
      if (again) return again;
      throw new Error(`Git still refuses ${dir}. Reload the window (Developer: Reload Window) and try Locate Clone… again.`);
    }
    if (why) throw new Error(`${dir} is not a git repository: ${why}`);
    throw new Error(`VS Code did not open ${dir} as a repository. Pick the top folder of the clone, the one that has .git inside.`);
  }

  // Lets the user point at the folder where the picked repository is already cloned.
  async locateClone() {
    const S = this.state;
    if (S.stage !== 'ready') return;
    const api = await this.git();
    if (!api || typeof api.openRepository !== 'function') throw new Error('The built-in Git extension is not available');
    const pick = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: 'Use This Clone',
      title: `Where is ${S.owner}/${S.repo} on your computer? Pick its top folder (the one with .git)`,
    });
    if (!pick || !pick[0]) return;
    const local = await this.openClone(api, pick[0]);
    if (!local) return;
    if (path.resolve(local.rootUri.fsPath).toLowerCase() !== path.resolve(pick[0].fsPath).toLowerCase()) {
      throw new Error(`Pick the top folder of the clone: ${local.rootUri.fsPath}`);
    }
    if (!this.remoteFor(local, S.owner, S.repo)) {
      const other = this.giteaRemote(local);
      throw new Error(other
        ? `That folder is a clone of ${other.parsed.owner}/${other.parsed.repo}, not ${S.owner}/${S.repo}.`
        : `That folder has no remote on ${hostOf(S.baseUrl)}, so it is not a clone of ${S.owner}/${S.repo}.`);
    }
    this.rememberClone(S.owner, S.repo, local);
    await this.refresh();
    vscode.window.showInformationMessage(`Teapot: using the clone in ${local.rootUri.fsPath}`);
  }

  // Explains why a local copy is needed and offers to get or open one.
  async needClone(what) {
    const S = this.state;
    const locate = 'Locate Clone…', clone = 'Clone…';
    const a = await vscode.window.showInformationMessage(
      `To ${what}, Teapot needs your local clone of ${S.owner}/${S.repo}.`,
      {
        modal: true,
        detail: 'Already cloned it? Choose Locate Clone… and pick its folder: Teapot remembers it. ' +
          'Not yet? Choose Clone… to download a local copy.',
      },
      locate, ...(S.cloneUrl ? [clone] : [])
    );
    if (a === locate) return this.guard(() => this.locateClone());
    if (a === clone) return vscode.commands.executeCommand('git.clone', S.cloneUrl);
  }

  // The local repository of the selected Gitea repository, or an explanation.
  async localOrThrow() {
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    if (!t.local) {
      await this.needClone('do this');
      throw new Silent();
    }
    return t;
  }

  // Uncommitted changes, stashes and tracking state of the open folder.
  async localInfo(repo) {
    const st = repo.state;
    const rel = (u) => path.relative(repo.rootUri.fsPath, u.fsPath).split(path.sep).join('/');
    const changes = [];
    const addAll = (list, group) => (list || []).slice(0, 500).forEach((c) =>
      changes.push({ path: rel(c.uri), status: localStatus(c.status), group }));
    addAll(st.mergeChanges, 'conflict');
    addAll(st.indexChanges, 'staged');
    addAll(st.workingTreeChanges, 'unstaged');
    addAll(st.untrackedChanges, 'unstaged');
    let stashes = [];
    try {
      const out = await this.gitRun(repo, ['stash', 'list', '--format=%gd%x1f%s', '-n', '30']);
      stashes = out.split('\n').filter(Boolean).map((l) => {
        const [ref, msg] = l.split('\x1f');
        const m = /\{(\d+)\}/.exec(ref);
        return { index: m ? +m[1] : 0, message: msg || ref };
      });
    } catch { /* no stashes */ }
    const h = st.HEAD || {};
    return {
      root: repo.rootUri.fsPath,
      branch: h.name || null,
      detached: !h.name,
      upstream: h.upstream ? `${h.upstream.remote}/${h.upstream.name}` : null,
      ahead: h.ahead || 0,
      behind: h.behind || 0,
      changes,
      stashes,
    };
  }

  scheduleLocal(repo) {
    clearTimeout(this.localTimer);
    this.localTimer = setTimeout(async () => {
      if (this.state.stage !== 'ready' || !this.state.local || !sameRepo(repo, this.currentLocal)) return;
      this.state.local = await this.localInfo(repo);
      this.post({ type: 'local', local: this.state.local });
      this.stashTree.changed();
      this.stashView.description = this.state.local.stashes.length ? String(this.state.local.stashes.length) : '';
    }, 400);
  }

  // The commits of a branch. For any branch but the default one: only what the branch itself added
  // (not in the default branch), plus how far the default branch has moved on since.
  async history(branch) {
    const S = this.state;
    if (S.stage !== 'ready') return;
    const b = S.branches.find((x) => x.name === branch);
    if (!b) throw new Error(`There is no branch ${branch}`);
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    const own = branch !== S.defaultBranch;
    let commits, source, behind = null, exact = true;
    const remoteRef = t.local && t.remoteName ? await this.remoteRef(t, branch) : null;
    if (t.local && (b.local || remoteRef)) {
      source = 'local';
      const repo = t.local;
      const headRef = b.local ? branch : remoteRef;
      // The server copy of the default branch is the truth; the local one may be stale.
      const base = own
        ? (await this.remoteRef(t, S.defaultBranch)) ||
          ((await refsOf(repo)).some((r) => r.type === 0 && r.name === S.defaultBranch) ? S.defaultBranch : null)
        : null;
      const log = base
        ? await repo.log({ maxEntries: 300, range: `${base}..${headRef}` })
        : await repo.log({ maxEntries: HISTORY_SIZE, range: headRef });
      if (own && !base) exact = false;
      if (base) {
        behind = Number((await this.gitRun(repo, ['rev-list', '--count', `${headRef}..${base}`]).catch(() => '')).trim()) || 0;
      }
      // Commits the server does not have yet.
      let unpushed = new Set();
      if (b.local && t.remoteName) {
        const against = remoteRef || await this.remoteRef(t, S.defaultBranch);
        if (against) {
          const ahead = await repo.log({ maxEntries: 500, range: `${against}..${branch}` }).catch(() => []);
          unpushed = new Set(ahead.map((c) => c.hash));
        }
      }
      commits = log.map((c) => ({
        sha: c.hash, message: c.message || '', author: c.authorName || '',
        date: c.authorDate ? new Date(c.authorDate).toISOString() : null, parents: c.parents || [], unpushed: unpushed.has(c.hash),
      }));
    } else {
      source = 'server';
      const g = await this.client();
      let list;
      if (own) {
        const r = await g.ownCommits(t.owner, t.repo, branch, S.defaultBranch);
        list = r.commits;
        exact = r.exact;
      } else {
        list = await g.commits(t.owner, t.repo, branch, HISTORY_SIZE);
      }
      commits = (list || []).map((c) => ({
        sha: c.sha, message: (c.commit && c.commit.message) || '',
        author: (c.commit && c.commit.author && c.commit.author.name) || (c.author && c.author.login) || '',
        date: (c.commit && c.commit.author && c.commit.author.date) || null,
        parents: (c.parents || []).map((p) => p.sha), unpushed: false,
      }));
    }
    if (this.commitInfo.size > 5000) this.commitInfo.clear();
    for (const c of commits) {
      const old = this.commitInfo.get(c.sha);
      if (!old || old.source !== source) this.commitInfo.set(c.sha, { source, parents: c.parents, files: null });
    }
    this.post({ type: 'history', branch, source, commits, own, behind, exact, base: S.defaultBranch });
  }

  async remoteRef(t, name) {
    const full = `${t.remoteName}/${name}`;
    const refs = await refsOf(t.local);
    return refs.some((r) => r.type === 1 && (r.name === full || (r.remote === t.remoteName && r.name === name))) ? full : null;
  }

  // What Teapot knows about a commit. After a window reload the tab may ask about a commit
  // from its saved history: find it again in the clone or on the server instead of failing.
  async commitMeta(sha, t) {
    const known = this.commitInfo.get(sha);
    if (known) return known;
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error('Not a commit id');
    let info = null;
    if (t.local) {
      try {
        const line = (await this.gitRun(t.local, ['rev-list', '--parents', '-n', '1', sha, '--'])).trim();
        const [, ...parents] = line.split(/\s+/);
        info = { source: 'local', parents, files: null };
      } catch { /* not in the clone: ask the server */ }
    }
    if (!info) info = { source: 'server', parents: [], files: null };
    this.commitInfo.set(sha, info);
    return info;
  }

  async commitFiles(sha) {
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    const info = await this.commitMeta(sha, t);
    let files;
    if (info.source === 'local') {
      if (!t.local) throw new Error('The local repository is no longer open');
      const parent = info.parents[0];
      const args = parent
        ? ['diff-tree', '-r', '-M', '--name-status', '-z', parent, sha]
        : ['diff-tree', '-r', '-M', '--name-status', '-z', '--root', sha];
      files = parseNameStatus(await this.gitRun(t.local, args));
    } else {
      const d = await (await this.client()).commitFiles(t.owner, t.repo, sha);
      files = d.files;
      if (!info.parents.length && d.parents.length) info.parents = d.parents;
    }
    info.files = files.slice(0, 3000);
    this.post({ type: 'commitFiles', sha, files: info.files });
  }

  // VS Code diff of one file of a commit against its first parent.
  async openCommitFile(sha, file) {
    let info = this.commitInfo.get(sha);
    if (!info || !info.files) {
      await this.commitFiles(sha);   // the tab may show files from before a window reload
      info = this.commitInfo.get(sha);
    }
    const f = info && info.files && info.files.find((x) => x.path === file);
    if (!f) return;
    const t = await this.target();
    if (!t) return;
    const parent = info.parents[0] || null;
    const name = path.posix.basename(f.path);
    const title = `${name} (${sha.slice(0, 7)})`;
    let left, right;
    if (info.source === 'local') {
      if (!t.local) return;
      const api = await this.git();
      const root = t.local.rootUri.fsPath;
      const abs = (p) => {
        const full = path.resolve(root, p);
        if (full !== root && !full.startsWith(root + path.sep)) throw new Error('The file is outside the repository');
        return vscode.Uri.file(full);
      };
      left = api.toGitUri(abs(f.oldPath || f.path), f.status === 'A' || !parent ? EMPTY_TREE : parent);
      right = api.toGitUri(abs(f.path), f.status === 'D' ? EMPTY_TREE : sha);
    } else {
      const uri = (p, ref) => vscode.Uri.from({
        scheme: CONTENT_SCHEME, path: '/' + p,
        query: JSON.stringify({ owner: t.owner, repo: t.repo, ref: ref || '', path: p }),
      });
      left = uri(f.oldPath || f.path, f.status === 'A' ? '' : parent);
      right = uri(f.path, f.status === 'D' ? '' : sha);
    }
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
  }

  // Content of a file on the server, for diff views of commits that are not in a local clone.
  async serverFile(uri) {
    let q;
    try { q = JSON.parse(uri.query); } catch { return ''; }
    if (!q || !q.ref) return '';
    const t = await this.target();
    if (!t || t.owner !== q.owner || t.repo !== q.repo) return '';
    try {
      return await (await this.client()).raw(q.owner, q.repo, q.ref, q.path);
    } catch (e) {
      if (e.status === 404) return '';
      throw e;
    }
  }

  // Only files that git reports as changed may be staged or unstaged from the tab.
  async changedPaths(t, paths, groups) {
    const info = await this.localInfo(t.local);
    const known = new Set(info.changes.filter((c) => groups.includes(c.group)).map((c) => c.path));
    return paths.filter((p) => known.has(p));
  }

  async stageFiles(paths, stage) {
    const t = await this.localOrThrow();
    const list = await this.changedPaths(t, paths, stage ? ['unstaged', 'conflict'] : ['staged']);
    if (!list.length) return;
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100);
      await this.gitRun(t.local, stage ? ['add', '-A', '--', ...part] : ['restore', '--staged', '--', ...part]);
    }
    await t.local.status();
    this.scheduleLocal(t.local);
  }

  async commit(message) {
    const t = await this.localOrThrow();
    const S = this.state;
    message = message.trim();
    if (!message) throw new Error('Write a commit message first');
    const repo = t.local;
    await repo.status();
    const st = repo.state;
    await this.refuseOnConflicts(repo, 'commit');
    if (!(st.indexChanges || []).length) throw new Error('Nothing is staged. Stage the files you want to commit first.');
    const branch = st.HEAD && st.HEAD.name;
    if (!branch) throw new Error('You are not on a branch (detached HEAD). Create a branch first.');
    // Committing straight to the default branch is almost always a mistake.
    if (branch === S.defaultBranch) {
      const newB = 'Create a Branch First…', anyway = `Commit to ${branch}`;
      const a = await vscode.window.showWarningMessage(`You are on ${branch}, the main branch.`, {
        modal: true,
        detail: `Changes usually go to their own branch and reach ${branch} through a pull request. ` +
          'Create a branch first: your staged files move to it.',
      }, newB, anyway);
      if (a === newB) {
        const made = await this.createBranch(branch, { here: true });
        if (!made) return;
      } else if (a !== anyway) return;
    }
    await repo.commit(message);
    this.post({ type: 'committed' });
    this.scheduleLocal(repo);
    await this.refresh();
  }

  // Universal Diff Viewer shows images and documents side by side, with blink and zoom.
  async openInUdv(file, staged) {
    const t = await this.localOrThrow();
    if (!vscode.extensions.getExtension(UDV_ID)) {
      const get = 'Show in Extensions';
      const a = await vscode.window.showInformationMessage('Universal Diff Viewer is not installed.', get);
      if (a === get) await vscode.commands.executeCommand('workbench.extensions.search', UDV_ID);
      return;
    }
    const root = t.local.rootUri.fsPath;
    const full = path.resolve(root, file);
    if (!full.startsWith(root + path.sep)) return;
    await vscode.commands.executeCommand('universal_diff_viewer.openFile', vscode.Uri.file(full), staged ? 'staged' : 'working');
  }

  async openLocalChange(file) {
    const t = await this.localOrThrow();
    const root = t.local.rootUri.fsPath;
    const full = path.resolve(root, file);
    if (!full.startsWith(root + path.sep)) return;
    await vscode.commands.executeCommand('git.openChange', vscode.Uri.file(full));
  }

  // Switches branch and brings uncommitted work along, staged files staying staged.
  // Git carries the changes itself when it can; when a file clashes, the work goes through a stash.
  async checkout(branch) {
    const S = this.state;
    if (S.stage !== 'ready' || !branch) return;
    const t = await this.localOrThrow();
    const repo = t.local;
    if (repo.state.HEAD && repo.state.HEAD.name === branch) return this.post({ type: 'idle' });
    const b = S.branches.find((x) => x.name === branch);
    if (!b) throw new Error(`There is no branch ${branch}`);
    await this.refuseOnConflicts(repo, 'switch branches');
    const w = workState(repo);
    const from = (repo.state.HEAD && repo.state.HEAD.name) || 'detached HEAD';

    const doSwitch = async () => {
      if (b.local) return this.gitRun(repo, ['switch', branch]);
      // A server branch: a local branch that tracks it, like "git switch <name>".
      let ref = await this.remoteRef(t, branch);
      if (!ref) {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${branch}…` },
          () => repo.fetch(t.remoteName, branch));
        ref = await this.remoteRef(t, branch);
      }
      if (!ref) throw new Error(`${branch} was not found on ${t.remoteName}`);
      return this.gitRun(repo, ['switch', '--track', ref]);
    };

    let note = '';
    if (!w.changes) {
      await doSwitch();
    } else {
      try {
        await doSwitch();
      } catch (e) {
        if (!/overwritten|commit your changes or stash/i.test(e.message)) throw e;
        note = await this.carryThroughStash(repo, from, branch, doSwitch);
      }
    }
    await repo.status().catch(() => {});
    await this.refresh();
    this.focus = { branch, local: w.changes > 0 };
    this.postState();
    if (note) vscode.window.showWarningMessage(`Teapot: ${note}`);
    else if (w.changes) vscode.window.setStatusBarMessage(`Teapot: on ${branch}, your ${w.changes} change${w.changes === 1 ? '' : 's'} came along`, 5000);
  }

  // Stash, switch, and bring the work back. Nothing is lost: on any trouble the stash stays.
  async carryThroughStash(repo, from, branch, doSwitch) {
    const label = `Teapot: carried from ${from} to ${branch}`;
    await this.gitRun(repo, ['stash', 'push', '--include-untracked', '-m', label]);
    try {
      await doSwitch();
    } catch (e) {
      await this.gitRun(repo, ['stash', 'pop', '--index']).catch(() => {});
      throw e;
    }
    try {
      await this.gitRun(repo, ['stash', 'pop', '--index']);
      return '';
    } catch {
      // The staged part could not be restored exactly: bring the files back without it.
      try {
        await this.gitRun(repo, ['stash', 'pop']);
        return `Your changes came along to ${branch}, but some files are no longer staged. Stage them again.`;
      } catch {
        return `Switched to ${branch}. Some of your changes clash with it: resolve them in Local Changes. ` +
          `A copy is kept in the stash "${label}".`;
      }
    }
  }

  async fetchRemote() {
    const t = await this.localOrThrow();
    if (!t.remoteName) throw new Error('The folder has no Gitea remote');
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${t.remoteName}…` },
      () => t.local.fetch({ remote: t.remoteName, prune: true }));
    await this.refresh();
  }

  async pullCurrent() {
    const t = await this.localOrThrow();
    const h = t.local.state.HEAD;
    if (!h || !h.name) throw new Error('No branch is checked out (detached HEAD)');
    if (!h.upstream) throw new Error(`${h.name} does not track a server branch yet: push it first`);
    await this.refuseOnConflicts(t.local, 'pull');
    const w = workState(t.local);
    if (w.changes) {
      const go = 'Pull Anyway';
      const a = await vscode.window.showWarningMessage(`You have ${w.changes} uncommitted change${w.changes === 1 ? '' : 's'}.`,
        { modal: true, detail: 'Pulling may fail or mix the incoming commits with your edits. Commit or stash first to be safe.' }, go);
      if (a !== go) return this.post({ type: 'idle' });
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Pulling ${h.name}…` },
      () => t.local.pull());
    await this.refresh();
  }

  // Stash everything, or only some files: opts.paths (chosen files) or opts.scope ('staged' | 'unstaged').
  async stash(opts = {}) {
    const t = await this.localOrThrow();
    await this.refuseOnConflicts(t.local, 'stash');
    const info = await this.localInfo(t.local);
    if (!info.changes.length) {
      vscode.window.showInformationMessage('Teapot: nothing to stash');
      return this.post({ type: 'idle' });
    }
    const staged = new Set(info.changes.filter((c) => c.group === 'staged').map((c) => c.path));
    const unstaged = new Set(info.changes.filter((c) => c.group === 'unstaged').map((c) => c.path));
    let args = ['stash', 'push', '--include-untracked'];
    let paths = null, what = 'all uncommitted changes, new files included';
    if (opts.scope === 'staged') {
      if (!staged.size) throw new Error('Nothing is staged');
      args = ['stash', 'push', '--staged'];
      what = `the ${staged.size} staged file${staged.size === 1 ? '' : 's'}; unstaged changes stay`;
    } else if (opts.scope === 'unstaged') {
      // A file that is partly staged would take its staged part along: such files stay.
      paths = [...unstaged].filter((p) => !staged.has(p));
      const kept = unstaged.size - paths.length;
      if (!paths.length) throw new Error('Every unstaged file is also partly staged. Stash them one by one, or unstage them first.');
      what = `the ${paths.length} unstaged file${paths.length === 1 ? '' : 's'}; staged files stay` +
        (kept ? ` (${kept} partly staged file${kept === 1 ? '' : 's'} stay too)` : '');
    } else if (opts.paths && opts.paths.length) {
      const known = new Set([...staged, ...unstaged]);
      paths = opts.paths.filter((p) => known.has(p));
      if (!paths.length) throw new Error('These files have no uncommitted changes');
      what = paths.length === 1 ? paths[0] : `${paths.length} files`;
    }
    const msg = await vscode.window.showInputBox({
      title: `Teapot: Stash ${paths ? (paths.length === 1 ? '1 file' : `${paths.length} files`) : opts.scope === 'staged' ? 'staged files' : 'changes'}`,
      prompt: `Puts aside ${what}`,
      placeHolder: 'Message (optional)',
    });
    if (msg === undefined) return this.post({ type: 'idle' });
    if (msg.trim()) args.push('-m', msg.trim().slice(0, 200));
    if (paths) {
      // File names are taken literally ("*" or ":" in a name is not a pattern).
      args = ['--literal-pathspecs', ...args];
      // Many files go through a list file, so the command line stays short; it is still one stash.
      if (paths.length > 200) {
        const file = path.join(require('os').tmpdir(), `teapot-stash-${process.pid}-${Date.now()}.txt`);
        fs.writeFileSync(file, paths.join('\0'));
        try {
          await this.gitRun(t.local, [...args, `--pathspec-from-file=${file}`, '--pathspec-file-nul']);
        } finally {
          fs.rmSync(file, { force: true });
        }
      } else {
        await this.gitRun(t.local, [...args, '--', ...paths]);
      }
    } else {
      await this.gitRun(t.local, args);
    }
    this.post({ type: 'idle' });
    this.scheduleLocal(t.local);
  }

  async stashApply(index, pop) {
    const t = await this.localOrThrow();
    if (!(index >= 0)) throw new Error('Unknown stash');
    await this.refuseOnConflicts(t.local, 'apply a stash');
    try {
      await this.gitRun(t.local, ['stash', pop ? 'pop' : 'apply', `stash@{${index}}`]);
    } catch (e) {
      // Applied, but some files clash with this branch: that is work to finish, not a failure.
      const clashes = await this.conflictPaths(t.local);
      if (!clashes.length) throw new Error(`The stash could not be applied${pop ? ' and was kept' : ''}: ${e.message}`);
      await t.local.status().catch(() => {});
      this.scheduleLocal(t.local);
      this.focus = { local: true };
      this.postState();
      const list = clashes.slice(0, 5).join('\n') + (clashes.length > 5 ? `\n…and ${clashes.length - 5} more` : '');
      vscode.window.showWarningMessage(
        `Teapot: the stash was applied, but ${clashes.length} file${clashes.length === 1 ? '' : 's'} clash with this branch.`,
        { modal: true, detail: `${list}\n\nIn Local Changes → Conflicts choose for each file: Keep Current (the branch version) ` +
          `or Take Incoming (the stash version). The stash is kept until you delete it.` });
      return;
    }
    this.post({ type: 'idle' });
    this.scheduleLocal(t.local);
  }

  async refuseOnConflicts(repo, what) {
    const list = await this.conflictPaths(repo);
    if (list.length) {
      throw new Error(`Cannot ${what}: ${list.length} file${list.length === 1 ? ' is' : 's are'} in conflict ` +
        `(${list.slice(0, 2).join(', ')}${list.length > 2 ? ', …' : ''}). Resolve ${list.length === 1 ? 'it' : 'them'} first in ` +
        'Local Changes → Conflicts: Keep Current or Take Incoming.');
    }
  }

  async conflictPaths(repo) {
    try {
      return (await this.gitRun(repo, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    } catch {
      return [];
    }
  }

  // Settles one conflicted file: "ours" keeps the version of the current branch,
  // "theirs" takes the incoming one (stash or pulled commits). A side that deleted the file deletes it.
  async resolveConflict(file, side) {
    const t = await this.localOrThrow();
    const repo = t.local;
    if (!(await this.conflictPaths(repo)).includes(file)) throw new Error(`${file} is not in conflict`);
    const stages = (await this.gitRun(repo, ['ls-files', '-u', '-z', '--', file])).split('\0').filter(Boolean)
      .map((l) => Number(l.split(/\s+/)[2]));
    const stage = side === 'ours' ? 2 : 3;
    if (stages.includes(stage)) {
      await this.gitRun(repo, ['checkout', side === 'ours' ? '--ours' : '--theirs', '--', file]);
      await this.gitRun(repo, ['add', '--', file]);
    } else {
      await this.gitRun(repo, ['rm', '-q', '--', file]);
    }
    await repo.status().catch(() => {});
    this.scheduleLocal(repo);
  }

  // The files a stash holds, in the Changes view (tracked files; untracked ones are applied too).
  async stashShow(index) {
    const t = await this.localOrThrow();
    const s = this.state.local && this.state.local.stashes.find((x) => x.index === index);
    if (!s) throw new Error('Unknown stash');
    const ref = `stash@{${index}}`;
    const [headRef, mergeBase] = (await this.gitRun(t.local, ['rev-parse', ref, `${ref}^1`])).trim().split(/\s+/);
    const changes = await t.local.diffBetween(mergeBase, headRef);
    this.changesTree.show({ head: stashTitle(s.message).label, base: 'before the stash', repo: t.local, headRef, mergeBase, changes });
    await vscode.commands.executeCommand(`${CHANGES_VIEW}.focus`);
  }

  async stashDrop(index) {
    const t = await this.localOrThrow();
    const s = this.state.local && this.state.local.stashes.find((x) => x.index === index);
    if (!s) throw new Error('Unknown stash');
    const ok = await vscode.window.showWarningMessage(`Delete the stash "${s.message}"?`,
      { modal: true, detail: 'The stashed changes are lost. This cannot be undone.' }, 'Delete Stash');
    if (ok !== 'Delete Stash') return this.post({ type: 'idle' });
    await this.gitRun(t.local, ['stash', 'drop', `stash@{${index}}`]);
    this.post({ type: 'idle' });
    this.scheduleLocal(t.local);
  }

  // ---------- picking a repository ----------

  // The repository picked last time in this window opens again.
  restoreRepo() {
    const saved = this.ctx.workspaceState.get(REPO_KEY);
    if (saved && saved.base === this.baseUrl() && saved.owner && saved.repo) this.override = { owner: saved.owner, repo: saved.repo };
  }

  recent() {
    const base = this.baseUrl();
    return (this.ctx.globalState.get(RECENT_KEY) || []).filter((r) => r && r.base === base && r.owner && r.repo);
  }

  addRecent(owner, repo) {
    const base = this.baseUrl();
    const all = this.ctx.globalState.get(RECENT_KEY) || [];
    const same = (r) => r.base === base && r.owner.toLowerCase() === owner.toLowerCase() && r.repo.toLowerCase() === repo.toLowerCase();
    if (all[0] && same(all[0])) return;
    this.ctx.globalState.update(RECENT_KEY, [{ base, owner, repo }, ...all.filter((r) => r && !same(r))].slice(0, 20));
  }

  async resetRepo() {
    this.ctx.workspaceState.update(REPO_KEY, undefined);
    this.override = null;
    this.localPick = null;
    await this.refresh();
  }

  // Repositories in the open folders that have a remote on this Gitea.
  async localCandidates() {
    const api = await this.git();
    if (!api) return [];
    const out = [];
    for (const local of api.repositories) {
      const remote = this.giteaRemote(local);
      if (!remote) continue;
      const branch = local.state.HEAD && local.state.HEAD.name;
      out.push({
        label: `$(folder) ${remote.parsed.owner}/${remote.parsed.repo}`,
        description: path.basename(local.rootUri.fsPath) + (branch ? ` · ${branch}` : ''),
        owner: remote.parsed.owner,
        repo: remote.parsed.repo,
        local,
      });
    }
    return out;
  }

  async pickRepo() {
    if (!this.baseUrl()) return this.setUrl();
    if (!(await this.token())) return this.setToken();
    const g = await this.client();
    const locals = await this.localCandidates();

    const qp = vscode.window.createQuickPick();
    qp.title = 'Teapot: Gitea repository';
    qp.placeholder = 'Type a repository name or owner/repo, press Enter to open it';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.ignoreFocusOut = true;

    const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const fixed = [];
    if (this.override) fixed.push({ label: '$(folder-opened) Back to the repository of the open folder', reset: true, alwaysShow: true });
    if (locals.length) fixed.push(sep('Open folders'), ...locals);
    const key = (o, r) => `${o}/${r}`.toLowerCase();
    const shown = new Set(locals.map((l) => key(l.owner, l.repo)));
    if (this.state.stage === 'ready') shown.add(key(this.state.owner, this.state.repo));
    const recent = this.recent().filter((r) => !shown.has(key(r.owner, r.repo))).slice(0, 6);
    if (recent.length) {
      fixed.push(sep('Recent'), ...recent.map((r) => ({
        label: `$(history) ${r.owner}/${r.repo}`, owner: r.owner, repo: r.repo,
      })));
    }
    let results = [];
    const setItems = () => {
      qp.items = [...fixed, ...(results.length ? [sep(`Gitea · ${hostOf(this.baseUrl())}`), ...results] : [])];
    };
    setItems();

    let timer;
    let searchSeq = 0;
    let pendingAccept = false;
    let done = false;

    const choose = (item) => {
      done = true;
      qp.hide();
      return this.guard(() => this.useRepo(item));
    };

    // afterSearch: Enter was pressed before the server answered. The list selection has not
    // caught up with the new items yet, so take the first repository found.
    const accept = (afterSearch) => {
      const item = qp.selectedItems[0] || qp.activeItems[0] || (afterSearch === true ? results[0] : undefined);
      if (item) return choose(item);
      if (qp.busy) { pendingAccept = true; return; }
      const m = /^\s*([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/.exec(qp.value);
      if (m) return choose({ owner: m[1], repo: m[2], check: true });
      vscode.window.showWarningMessage(
        qp.value.trim()
          ? `Teapot: no Gitea repository matches "${qp.value.trim()}". Check the name and the token's permissions.`
          : 'Teapot: pick a repository from the list.'
      );
    };

    const search = async (q) => {
      const my = ++searchSeq;
      qp.busy = true;
      try {
        const list = await g.searchRepos(q);
        if (my !== searchSeq || done) return;
        results = list.map((r) => ({
          label: `$(repo) ${r.full_name}`,
          description: [r.private ? 'private' : '', r.archived ? 'archived' : ''].filter(Boolean).join(' · '),
          detail: r.description || undefined,
          alwaysShow: true,
          owner: r.owner.login,
          repo: r.name,
        }));
        setItems();
      } catch (e) {
        if (my !== searchSeq || done) return;
        results = [];
        setItems();
        vscode.window.showErrorMessage(`Teapot: search failed: ${errorText(e)}`);
      } finally {
        if (my === searchSeq && !done) {
          qp.busy = false;
          if (pendingAccept) { pendingAccept = false; accept(true); }
        }
      }
    };

    qp.onDidChangeValue((v) => {
      clearTimeout(timer);
      qp.busy = true;
      timer = setTimeout(() => search(v), 250);
    });
    qp.onDidAccept(() => accept(false));
    qp.onDidHide(() => { done = true; clearTimeout(timer); qp.dispose(); });
    qp.show();
    search('');
  }

  async useRepo(item) {
    if (item.reset) return this.resetRepo();
    if (item.local) {
      this.override = null;
      this.localPick = item.local;
    } else {
      if (item.check) {
        const info = await (await this.client()).repo(item.owner, item.repo);
        item = { owner: info.owner.login, repo: info.name };
      }
      this.override = { owner: item.owner, repo: item.repo };
      this.ctx.workspaceState.update(REPO_KEY, { base: this.baseUrl(), owner: item.owner, repo: item.repo });
      this.addRecent(item.owner, item.repo);
    }
    if (item.local) this.ctx.workspaceState.update(REPO_KEY, undefined);
    this.openPanel(true);
    const done = this.refresh();
    vscode.window.setStatusBarMessage(`$(sync~spin) Teapot: opening ${item.owner}/${item.repo}…`, done);
    await done;
  }

  // ---------- actions ----------

  // A plain push (never forced) of a local branch; the current branch when none is given.
  async pushBranch(name) {
    const t = await this.target();
    if (!t || !t.local || !t.remoteName) throw new Error('No local repository to push from');
    const branch = name || (t.local.state.HEAD && t.local.state.HEAD.name);
    if (!branch) throw new Error('No branch is checked out (detached HEAD)');
    if (!(await refsOf(t.local)).some((r) => r.type === 0 && r.name === branch)) throw new Error(`There is no local branch ${branch}`);
    const S = this.state;
    if (branch === S.defaultBranch) {
      const go = `Push to ${branch}`;
      const a = await vscode.window.showWarningMessage(`Push straight to ${branch}?`, {
        modal: true,
        detail: `${branch} is the main branch. Changes usually reach it through a pull request, and the server may refuse a direct push.`,
      }, go);
      if (a !== go) return null;
    }
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pushing ${branch} → ${t.remoteName}/${branch}…` },
        () => t.local.push(t.remoteName, branch, true)   // same name on the server, created if missing; never forced
      );
    } catch (e) {
      const msg = errorText(e);
      if (/rejected|non-fast-forward|fetch first|stale info/i.test(msg)) {
        throw new Error(`The server has newer commits on ${branch}. Pull first, then push again. Teapot never force-pushes.`);
      }
      throw e;
    }
    return branch;
  }

  async push(name) {
    const S = this.state;
    const t = await this.target();
    const head = t && t.local && t.local.state.HEAD && t.local.state.HEAD.name;
    const before = S.branches.find((b) => b.name === (name || head));
    const branch = await this.pushBranch(name);
    if (!branch) return this.post({ type: 'idle' });
    await this.refresh();
    const isNew = !before || !before.onServer;
    const hasPr = this.state.pulls && this.state.pulls.some((p) => p.head === branch);
    if (branch !== S.defaultBranch && !hasPr) {
      const pr = 'Create Pull Request';
      const a = await vscode.window.showInformationMessage(
        `Teapot: ${branch} ${isNew ? 'is now on the server' : 'is pushed'}.`, pr);
      if (a === pr) {
        this.focus = { section: 'new', head: branch };
        this.postState();
      }
    } else {
      vscode.window.setStatusBarMessage(`Teapot: ${branch} pushed`, 4000);
    }
  }

  // New branch, always on your computer (checked out); it reaches the server with the first push.
  // opts.here: branch off exactly where you are (HEAD), keeping staged and unstaged files as they are.
  async createBranch(from, opts = {}) {
    const S = this.state;
    if (S.stage !== 'ready') throw new Error('No repository selected');
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    // Branches are made on your computer and reach the server with the first push, as in any git client.
    if (!t.local) return this.needClone('create a branch');
    if (!from) {
      const items = branchPickItems(S, { local: true });
      const pick = await vscode.window.showQuickPick(items, {
        title: 'Teapot: New Branch (1/2) — start from',
        placeHolder: `Type to filter, Enter for ${S.defaultBranch}`,
        matchOnDescription: true,
      });
      if (!pick) return;
      from = pick.branch;
    }
    const names = new Set(S.branches.map((b) => b.name));
    const name = await vscode.window.showInputBox({
      title: opts.here ? `Teapot: New Branch — your changes move to it` : `Teapot: New Branch (2/2) — from ${from}`,
      prompt: 'The branch is created on your computer and checked out. It reaches the server when you push it.',
      placeHolder: 'feature/my-change',
      ignoreFocusOut: true,
      validateInput: (v) => branchNameError(v.trim()) || (names.has(v.trim()) ? 'This branch already exists' : null),
    });
    if (!name) return;
    const branch = name.trim();

    const repo = t.local;
    await this.refuseOnConflicts(repo, 'create a branch');
    const w = workState(repo);
    if (opts.here) {
      await repo.createBranch(branch, true);
      await this.refresh();
      return true;
    }
    if (w.changes) {
      const go = 'Create and Take Changes Along';
      const ok = await vscode.window.showWarningMessage(
        `You have ${w.changes} uncommitted change${w.changes === 1 ? '' : 's'}.`,
        { modal: true, detail: `They stay in your working folder and move to the new branch ${branch}. Commit or stash them first if they belong to the current branch.` },
        go
      );
      if (ok !== go) return;
    }
    const isLocal = (await refsOf(repo)).some((r) => r.type === 0 && r.name === from);
    const fromServer = !!t.remoteName && S.branches.some((b) => b.name === from && b.onServer);
    let ref = from;
    let note = '';
    if (fromServer) {
      // Start from the newest server version, like Fork does, not from a possibly stale local copy.
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Getting the latest ${from} from ${t.remoteName}…` },
          () => repo.fetch(t.remoteName, from)
        );
        // The commit, not the remote ref: a branch made from origin/x would track x and push there.
        const full = `${t.remoteName}/${from}`;
        const r = (await refsOf(repo)).find((x) => x.type === 1 && (x.name === full || (x.remote === t.remoteName && x.name === from)));
        if (!r || !r.commit) throw new Error(`${full} was not found after fetching`);
        ref = r.commit;
      } catch (e) {
        if (!isLocal) throw new Error(`Could not get ${from} from ${t.remoteName}: ${errorText(e)}`);
        note = ` Could not get the latest ${from} from the server, so your local copy was used.`;
      }
    } else if (!isLocal) {
      throw new Error(`${from} is not a local branch`);
    }
    await repo.createBranch(branch, true, ref);
    await this.refresh();
    const pushLabel = 'Push to Server';
    const a = await vscode.window.showInformationMessage(
      `Teapot: switched to the new branch ${branch} (from ${from}).${note}`, ...(t.remoteName ? [pushLabel] : [])
    );
    if (a === pushLabel) await this.push(branch);
    return true;
  }

  // Changed files of a branch against its base, from the common ancestor (like the Gitea compare page).
  async viewChanges(head, base, retried) {
    const S = this.state;
    if (S.stage !== 'ready' || !head) return;
    base = base || S.defaultBranch;
    if (head === base) return;
    const t = await this.target();
    if (!t || !t.local) {
      // Without a local clone the diff can only be shown by Gitea.
      return this.openUrl(`${S.repoUrl}/compare/${pathEnc(base)}...${pathEnc(head)}`);
    }
    const repo = t.local;
    let allRefs = [];
    const hasLocal = (n) => allRefs.some((r) => r.type === 0 && r.name === n);
    const refs = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Comparing ${head} with ${base}…` },
      async () => {
        // No fetch here: it could ask for a password just to show a diff. The clone is used as it is.
        allRefs = await refsOf(repo);
        // The local branch holds the newest work for head; the server copy holds the truth for base.
        const remoteRef = (n) => {
          const full = `${t.remoteName}/${n}`;
          return t.remoteName && allRefs.some((r) => r.type === 1 && (r.name === full || (r.remote === t.remoteName && r.name === n)))
            ? full : null;
        };
        const headRef = hasLocal(head) ? head : remoteRef(head);
        const baseRef = remoteRef(base) || (hasLocal(base) ? base : null);
        if (!headRef || !baseRef) {
          if (retried) throw new Error(`${!headRef ? head : base} is still not in your local clone`);
          return { missing: !headRef ? head : base };
        }
        const mergeBase = await repo.getMergeBase(baseRef, headRef);
        if (!mergeBase) throw new Error(`${head} and ${base} have no common history`);
        const changes = await repo.diffBetween(mergeBase, headRef);
        return { headRef, mergeBase, changes };
      }
    );
    if (refs.missing) {
      const fetchLabel = 'Fetch and Retry', webLabel = 'Compare in Gitea';
      const a = await vscode.window.showWarningMessage(
        `Teapot: ${refs.missing} is not in your local clone yet.`, ...(t.remoteName ? [fetchLabel] : []), webLabel);
      if (a === webLabel) return this.openUrl(`${S.repoUrl}/compare/${pathEnc(base)}...${pathEnc(head)}`);
      if (a === fetchLabel) {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching from ${t.remoteName}…` },
          () => repo.fetch(t.remoteName));
        return this.viewChanges(head, base, true);
      }
      return;
    }
    this.changesTree.show({ head, base, repo, ...refs });
    await vscode.commands.executeCommand(`${CHANGES_VIEW}.focus`);
    if (!refs.changes.length) vscode.window.showInformationMessage(`Teapot: ${head} has no changes against ${base}`);
  }

  async create({ head, base, title, body, pushFirst }) {
    if (!head || !base) throw new Error('Choose both branches');
    if (head === base) throw new Error('The branches must differ');
    if (!title.trim()) throw new Error('Enter a pull request title');
    const S = this.state;
    if (S.stage !== 'ready') throw new Error('No repository selected');
    const known = (name, needServer) => S.branches.some((b) => b.name === name && (!needServer || b.onServer));
    if (!known(base, true)) throw new Error(`Branch ${base} is not on the server`);
    if (!known(head, !pushFirst)) throw new Error(`Branch ${head} is not on the server: push it first`);
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    if (pushFirst) await this.pushBranch(head);
    const g = await this.client();
    const pr = await g.createPull(t.owner, t.repo, { head, base, title: title.trim(), body });
    this.post({ type: 'created' });
    this.focus = { pr: pr.number };
    await this.refresh();
    vscode.window
      .showInformationMessage(`Teapot: pull request #${pr.number} created: ${pr.title}`, 'Open in Gitea', 'Copy Link')
      .then((a) => {
        if (a === 'Open in Gitea') this.openUrl(pr.html_url);
        else if (a) this.copyLink(pr.html_url);
      });
  }

  mergeFromPanel(m) {
    const S = this.state;
    const p = S.stage === 'ready' && S.pulls.find((x) => x.number === int(m.number));
    if (!p) throw new Error('This pull request is no longer open');
    const style = str(m.style);
    if (!S.mergeStyles.some((s) => s.id === style)) throw new Error('Unknown merge style');
    const deleteBranch = m.deleteBranch === true;
    return this.merge({ number: p.number, title: p.title, head: p.head, base: p.base, style, deleteBranch, deleteLocal: deleteBranch && m.deleteLocal === true });
  }

  async mergeFromSidebar(number) {
    const S = this.state;
    if (S.stage !== 'ready') return;
    const p = S.pulls.find((x) => x.number === number);
    if (!p) return;
    if (p.blockers.length) {
      this.openPanel(false, { pr: p.number });
      return this.explainBlockers(p, p.blockers);
    }
    if (!S.mergeStyles.length) throw new Error('All merge styles are disabled in the repository settings');
    let style = S.defaultStyle;
    if (S.mergeStyles.length > 1) {
      const ordered = [...S.mergeStyles].sort((a, b) => (b.id === S.defaultStyle) - (a.id === S.defaultStyle));
      const pick = await vscode.window.showQuickPick(
        ordered.map((s) => ({ label: s.label, description: s.id === S.defaultStyle ? 'default' : '', id: s.id })),
        { title: `Teapot: merge style for #${p.number}`, placeHolder: `${p.head} → ${p.base}` }
      );
      if (!pick) return;
      style = pick.id;
    }
    return this.merge({ number: p.number, title: p.title, head: p.head, base: p.base, style, askDelete: true, deleteBranch: S.defaultDelete });
  }

  // Fresh check right before merging: the state shown in the menu may be stale.
  async freshBlockers(number) {
    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    const g = await this.client();
    const raw = await g.pull(t.owner, t.repo, number);
    if (raw.merged || raw.state !== 'open') throw new Error(`Pull request #${number} is already ${raw.merged ? 'merged' : 'closed'}`);
    const [baseBranch, status] = await Promise.all([
      g.branch(t.owner, t.repo, raw.base.ref),
      raw.head && raw.head.sha ? g.status(t.owner, t.repo, raw.head.sha).catch(() => '') : '',
    ]);
    const pr = describePull(raw, baseBranch.commit && baseBranch.commit.id, status);
    // A local copy of the branch whose tip differs from the server may hold work that would not be merged.
    let unpushed = false;
    const ref = t.local && t.remoteName && (await refsOf(t.local)).find((r) => r.type === 0 && r.name === pr.head);
    if (ref && ref.commit !== pr.sha) {
      let b = null;
      try { b = await t.local.getBranch(pr.head); } catch { /* gone */ }
      unpushed = !(b && b.upstream && !(b.ahead > 0));
    }
    return { pr, blockers: blockersOf(pr, { unpushed }) };
  }

  explainBlockers(pr, blockers) {
    const fixes = {
      rebase: 'Update Branch (Rebase)',
      push: 'Push',
      refresh: 'Check Again',
      open: 'Open in Gitea',
    };
    const fix = blockers.map((b) => b.fix).find((f) => fixes[f]);
    const actions = fix ? [fixes[fix]] : [];
    vscode.window.showWarningMessage(
      `Teapot: pull request #${pr.number} cannot be merged yet`,
      { modal: true, detail: blockers.map((b) => `• ${b.text}`).join('\n') },
      ...actions
    ).then((a) => this.guard(async () => {
      if (!a) return;
      if (fix === 'rebase') return this.rebasePr(pr.number);
      if (fix === 'push') return this.push(pr.head);
      if (fix === 'refresh') return this.refresh();
      if (fix === 'open') return this.openUrl(pr.url);
    }));
  }

  async rebasePr(number) {
    const S = this.state;
    const p = S.stage === 'ready' && S.pulls.find((x) => x.number === number);
    if (!p) return;
    const ok = await vscode.window.showWarningMessage(
      `Rebase ${p.head} onto the latest ${p.base}?`,
      {
        modal: true,
        detail: `Gitea rebases the branch of #${number} on the server and rewrites it (force push). ` +
          `If you work on ${p.head} locally, pull with rebase afterwards to avoid diverging history.`,
      },
      'Rebase'
    );
    if (ok !== 'Rebase') return this.post({ type: 'idle' });
    const t = await this.target();
    const g = await this.client();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Rebasing ${p.head} onto ${p.base}…` },
        () => g.updatePull(t.owner, t.repo, number, 'rebase')
      );
    } catch (e) {
      if (e.status === 409 || e.status === 422) {
        throw new Error(`The automatic rebase failed (probably conflicts). Rebase ${p.head} onto ${p.base} locally and push it. ${errorText(e)}`);
      }
      throw e;
    }
    this.focus = { pr: number };
    await this.refresh();
    const local = t.local && t.local.state.HEAD && t.local.state.HEAD.name === p.head;
    vscode.window.showInformationMessage(
      `Teapot: ${p.head} was rebased onto ${p.base}.` +
      (local ? ' Your local branch now differs from the server: pull with rebase.' : '')
    );
  }

  async merge({ number, title, head, base, style, deleteBranch, deleteLocal, askDelete }) {
    const check = await this.freshBlockers(number);
    if (check.blockers.length) {
      this.post({ type: 'idle' });
      await this.refresh();
      return this.explainBlockers(check.pr, check.blockers);
    }
    const t0 = await this.target();
    const hasLocalCopy = !!(t0 && t0.local && (await refsOf(t0.local)).some((r) => r.type === 0 && r.name === head));
    const mergeLabel = 'Merge';
    const mergeDeleteLabel = hasLocalCopy ? 'Merge and Delete Branches' : 'Merge and Delete Branch';
    const buttons = askDelete
      ? (deleteBranch ? [mergeDeleteLabel, mergeLabel] : [mergeLabel, mergeDeleteLabel])
      : [mergeLabel];
    const ok = await vscode.window.showWarningMessage(
      `Merge #${number} "${title}" into ${base}?`,
      {
        modal: true,
        detail: `Style: ${style}. ${head} is up to date with ${base}, has no conflicts and its checks passed.` +
          (askDelete
            ? ` "${mergeDeleteLabel}" also deletes ${head} on the server${hasLocalCopy ? ' and locally' : ''}.`
            : deleteBranch ? ` ${head} will be deleted on the server${deleteLocal && hasLocalCopy ? ' and locally' : ''}.` : ''),
      },
      ...buttons
    );
    if (!ok) return this.post({ type: 'idle' });
    if (askDelete) deleteBranch = deleteLocal = ok === mergeDeleteLabel;

    const t = await this.target();
    if (!t) throw new Error('No repository selected');
    const g = await this.client();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Merging #${number}…` },
      () => g.merge(t.owner, t.repo, number, { style, deleteBranch })
    );

    if (deleteLocal && hasLocalCopy && t.local) {
      await this.deleteLocalAfterMerge(t, head, base, check.pr.sha);
      await this.refresh();
      return;
    }
    await this.refresh();

    const switchLabel = `Switch to ${base} and Pull`;
    const actions = t.local ? [switchLabel] : [];
    const a = await vscode.window.showInformationMessage(`Teapot: #${number} was merged into ${base}`, ...actions);
    if (a === switchLabel) {
      if (workState(t.local).changes) {
        vscode.window.showWarningMessage(`Teapot: not switched to ${base}: you have uncommitted changes. Commit or stash them first.`);
        return;
      }
      try {
        await t.local.checkout(base);
        await t.local.pull();
      } catch (e) {
        vscode.window.showErrorMessage(`Teapot: could not switch to ${base}: ${errorText(e)}`);
      }
    }
  }

  // Deletes the local branch only when its tip is exactly what the server merged, so no work is lost.
  // Squash and rebase merges create new commits, which is why "git branch -d" alone would refuse.
  async deleteLocalAfterMerge(t, head, base, mergedSha) {
    const repo = t.local;
    const ref = (await refsOf(repo)).find((r) => r.type === 0 && r.name === head);
    if (!ref) return;
    if (!mergedSha || ref.commit !== mergedSha) {
      vscode.window.showWarningMessage(`Teapot: merged into ${base}, but the local branch ${head} was kept: it has commits that were not part of the merge.`);
      return;
    }
    if (repo.state.HEAD && repo.state.HEAD.name === head && workState(repo).changes) {
      vscode.window.showWarningMessage(`Teapot: merged into ${base}. The local branch ${head} was kept because it has uncommitted changes: commit or stash them, then delete it.`);
      return;
    }
    try {
      if (repo.state.HEAD && repo.state.HEAD.name === head) {
        await repo.checkout(base);
        await repo.pull().catch((e) => vscode.window.showWarningMessage(`Teapot: switched to ${base}, but pulling failed: ${errorText(e)}`));
      }
      await repo.deleteBranch(head, true);
      vscode.window.showInformationMessage(`Teapot: merged into ${base}; ${head} deleted on the server and locally.`);
    } catch (e) {
      vscode.window.showErrorMessage(`Teapot: could not delete the local branch ${head}: ${errorText(e)}`);
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(media, 'logo.svg'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Teapot</title>
<link rel="stylesheet" href="${css}">
</head>
<body data-logo="${logo}">
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

// ---------- sidebar menu ----------

class Tree {
  constructor(app) {
    this.app = app;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }
  changed() { this.emitter.fire(); }
}

class RepoTree extends Tree {
  getChildren(el) {
    if (el) return [];
    const S = this.app.state;
    if (S.stage === 'error') return [{ kind: 'error' }, { kind: 'retry' }, { kind: 'pick' }];
    if (S.stage !== 'ready') return []; // VS Code shows the welcome content with buttons (viewsWelcome)
    const items = [{ kind: 'open' }, { kind: 'repo' }];
    if (S.fromFolder && S.currentBranch) items.push({ kind: 'branch' });
    items.push({ kind: 'user' });
    return items;
  }

  getTreeItem(el) {
    const S = this.app.state;
    let item;
    switch (el.kind) {
      case 'error':
        item = new vscode.TreeItem('Could not load');
        item.description = S.message;
        item.tooltip = S.message;
        item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
        break;
      case 'retry':
        item = new vscode.TreeItem('Retry');
        item.iconPath = new vscode.ThemeIcon('refresh');
        item.command = { command: 'giteaPr.refresh', title: 'Retry' };
        break;
      case 'pick':
        item = new vscode.TreeItem('Choose Another Repository…');
        item.iconPath = new vscode.ThemeIcon('repo');
        item.command = { command: 'giteaPr.pickRepo', title: 'Choose Repository' };
        break;
      case 'open':
        item = new vscode.TreeItem('Open Teapot');
        item.description = S.pulls.length ? `${S.pulls.length} open PR${S.pulls.length === 1 ? '' : 's'}` : '';
        item.tooltip = 'Branches, commits, local changes and pull requests';
        item.iconPath = new vscode.ThemeIcon('window', new vscode.ThemeColor('textLink.foreground'));
        item.command = { command: 'giteaPr.open', title: 'Open Teapot' };
        break;
      case 'new': {
        item = new vscode.TreeItem('Create Pull Request');
        const head = S.currentBranch && S.currentBranch !== S.defaultBranch ? S.currentBranch : null;
        item.description = head ? `${head} → ${S.defaultBranch}` : '';
        item.tooltip = head && S.needsPush
          ? `Opens a prefilled form: ${head} → ${S.defaultBranch}. The branch can be pushed from there too.`
          : 'Opens a prefilled pull request form';
        item.iconPath = new vscode.ThemeIcon('git-pull-request-create', new vscode.ThemeColor('textLink.foreground'));
        item.command = { command: 'giteaPr.newPr', title: 'Create Pull Request' };
        break;
      }
      case 'repo':
        item = new vscode.TreeItem(`${S.owner}/${S.repo}`);
        item.description = S.overridden ? 'picked by hand' : S.folder ? `folder ${S.folder}` : '';
        item.tooltip = new vscode.MarkdownString(
          `**${escapeMd(`${S.owner}/${S.repo}`)}**${S.description ? `\n\n${escapeMd(S.description)}` : ''}` +
          `\n\nDefault branch: \`${escapeCode(S.defaultBranch)}\`\n\nClick to switch repository`
        );
        item.iconPath = new vscode.ThemeIcon('repo');
        item.contextValue = S.overridden ? 'repo.overridden' : 'repo';
        item.command = { command: 'giteaPr.pickRepo', title: 'Switch Repository' };
        break;
      case 'branch':
        item = branchItem(S, S.branches.find((b) => b.name === S.currentBranch) || { name: S.currentBranch, onServer: S.currentOnServer, local: true, message: '' }, true, 'current');
        break;
      case 'user':
        item = new vscode.TreeItem(S.user);
        item.description = hostOf(S.baseUrl);
        item.tooltip = `Signed in to ${S.baseUrl} as ${S.user}`;
        item.iconPath = new vscode.ThemeIcon('account');
        item.contextValue = 'user';
        break;
    }
    return item;
  }
}

// Stashes of the local clone, with Apply, Pop and Delete on each.
class StashTree extends Tree {
  getChildren(el) {
    const S = this.app.state;
    if (el || S.stage !== 'ready' || !S.local) return [];
    return S.local.stashes.map((st) => ({ stash: st }));
  }

  getTreeItem({ stash }) {
    const { label, branch } = stashTitle(stash.message);
    const item = new vscode.TreeItem(label || `stash@{${stash.index}}`);
    item.id = `stash:${stash.index}:${stash.message}`;
    item.description = branch ? `on ${branch}` : '';
    item.tooltip = new vscode.MarkdownString(`**${escapeMd(stash.message)}**\n\nstash@{${stash.index}} · click to see its files`);
    item.iconPath = new vscode.ThemeIcon('archive');
    item.contextValue = 'stash';
    item.command = { command: 'giteaPr.stashShow', title: 'Show Files', arguments: [{ stash }] };
    return item;
  }
}

// All refs. Newer VS Code versions no longer fill state.refs on their own: getRefs() asks git.
async function refsOf(repo) {
  if (typeof repo.getRefs === 'function') {
    try { return await repo.getRefs({}); } catch { /* fall back */ }
  }
  return repo.state.refs || [];
}

// Local branches with their tracking state. git is asked a few branches at a time.
async function localBranches(repo) {
  const refs = (await refsOf(repo)).filter((r) => r.type === 0 && r.name).slice(0, 300);
  // The checked-out branch is always listed, even if git has not reported refs yet.
  const head = repo.state.HEAD;
  if (head && head.name && !refs.some((r) => r.name === head.name)) refs.unshift({ type: 0, name: head.name, commit: head.commit });
  const out = [];
  for (let i = 0; i < refs.length; i += 8) {
    out.push(...await Promise.all(refs.slice(i, i + 8).map(async (r) => {
      // Newer VS Code versions return the tracking state with the ref itself: no extra git call.
      let b = 'upstream' in r || 'ahead' in r ? r : null;
      if (!b) {
        try { b = await repo.getBranch(r.name); } catch { /* deleted meanwhile */ }
      }
      const up = !!(b && b.upstream);
      return { name: r.name, commit: r.commit, upstream: up, ahead: (up && b.ahead) || 0, behind: (up && b.behind) || 0 };
    })));
  }
  return out;
}


// "On master: message" / "WIP on master: 1a2b3c message" -> { label, branch }
function stashTitle(message) {
  const m = /^(?:WIP on|On) ([^:]+): (.*)$/.exec(message || '');
  return m ? { label: m[2], branch: m[1] } : { label: message || '', branch: '' };
}

function branchItem(S, b, inRepo, group) {
  const current = b.name === S.currentBranch;
  const isDefault = b.name === S.defaultBranch;
  const unpushed = group !== 'remote' && (b.unpushed || (current && S.needsPush));
  const pr = S.pulls.find((p) => p.head === b.name);
  const item = new vscode.TreeItem(b.name);
  if (group) item.id = `${group}:${b.name}`;
  const notes = [];
  if (group !== 'remote') {
    if (b.local === false) notes.push('server only');
    else if (!b.onServer) notes.push('not on server');
    else if (b.ahead > 0) notes.push(`↑${b.ahead}`);
    if (b.behind > 0) notes.push(`↓${b.behind}`);
  }
  if (isDefault) notes.push('default');
  if (current) notes.push('current');
  if (pr) notes.push(`PR #${pr.number}`);
  item.description = notes.join(' · ');
  item.tooltip = new vscode.MarkdownString(
    `**${escapeMd(b.name)}**` + (b.message ? `\n\n${escapeMd(b.message)}` : '') +
    (unpushed ? '\n\nHas commits that are not on the server' : '') +
    (pr ? `\n\nPull request #${pr.number} is open` : '') +
    '\n\nClick to see its commits'
  );
  item.iconPath = current
    ? new vscode.ThemeIcon('git-branch', new vscode.ThemeColor(unpushed ? 'editorWarning.foreground' : 'textLink.foreground'))
    : isDefault
      ? new vscode.ThemeIcon('star-full')
      : new vscode.ThemeIcon(group === 'remote' ? 'cloud' : 'git-branch', unpushed ? new vscode.ThemeColor('editorWarning.foreground') : undefined);
  const ctx = ['branch'];
  if (unpushed && b.local !== false) ctx.push('push');
  if (!isDefault) ctx.push(pr ? 'hasPr' : 'canPr');
  if (b.onServer) ctx.push('remote');
  if (S.hasLocal && !isDefault) ctx.push('diff');
  item.contextValue = ctx.join('.');
  // Like Fork: a click shows the branch history; PR actions are on hover and right-click.
  item.command = { command: 'giteaPr.showBranch', title: 'Show Branch', arguments: [b.name] };
  if (S.hasLocal && !current) ctx.push('checkout');
  item.contextValue = ctx.join('.');
  return Object.assign(item, { branch: b.name });
}

// Quick pick items grouped like the Fork branch list.
function branchPickItems(S, { local, serverOnly }) {
  const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const item = (b, icon) => ({
    label: `$(${icon}) ${b.name}`,
    description: [b.name === S.currentBranch ? 'current' : '', !b.onServer ? 'not on server' : '', b.message].filter(Boolean).join(' · '),
    branch: b.name,
  });
  const out = [];
  const def = S.branches.find((b) => b.name === S.defaultBranch);
  if (def) out.push(sep('Default'), item(def, 'star-full'));
  const others = S.branches.filter((b) => b.name !== S.defaultBranch);
  const locals = local && !serverOnly ? others.filter((b) => b.local) : [];
  const remotes = others.filter((b) => b.onServer && !locals.includes(b));
  if (locals.length) out.push(sep('Local'), ...locals.map((b) => item(b, 'git-branch')));
  if (remotes.length) out.push(sep('Remote'), ...remotes.map((b) => item(b, 'cloud')));
  return out;
}

// Files changed on a branch since it left its base. Click a file to open the VS Code diff.
class ChangesTree extends Tree {
  constructor(app) {
    super(app);
    this.data = null;
  }

  show(data) {
    this.data = data;
    this.app.setContext('teapot.hasChanges', !!data);
    if (this.view) {
      this.view.description = data ? `${data.head} → ${data.base} · ${data.changes.length}` : '';
      this.view.message = data && !data.changes.length ? 'No changes.' : undefined;
    }
    this.changed();
  }

  getChildren(el) {
    if (el || !this.data) return [];
    return [...this.data.changes]
      .sort((a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath))
      .map((c) => ({ kind: 'change', c }));
  }

  getTreeItem({ c }) {
    const d = this.data;
    const rel = path.relative(d.repo.rootUri.fsPath, c.uri.fsPath).split(path.sep).join('/');
    const item = new vscode.TreeItem(c.uri);
    item.label = path.basename(rel);
    const dir = path.dirname(rel);
    const st = changeStatus(c.status);
    item.description = `${dir === '.' ? '' : dir}${dir === '.' ? '' : ' · '}${st.label}`;
    item.tooltip = `${rel} — ${st.label}`;
    item.iconPath = new vscode.ThemeIcon(st.icon, new vscode.ThemeColor(st.color));
    item.command = { command: 'giteaPr.openChange', title: 'Open Diff', arguments: [c] };
    return item;
  }

  async open(c) {
    const d = this.data;
    if (!d || !c) return;
    const api = await this.app.git();
    const rel = path.relative(d.repo.rootUri.fsPath, c.uri.fsPath).split(path.sep).join('/');
    // The git file system returns empty content for a side where the file does not exist.
    const left = api.toGitUri(c.originalUri || c.uri, d.mergeBase);
    const right = api.toGitUri(c.uri, d.headRef);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${rel} (${d.base} ↔ ${d.head})`, { preview: true });
  }
}

// git API Status values that diffBetween reports (A=1, R=3, C=4, M=5, D=6).
function changeStatus(s) {
  switch (s) {
    case 1: return { label: 'added', icon: 'diff-added', color: 'gitDecoration.addedResourceForeground', added: true };
    case 2: return { label: 'deleted', icon: 'diff-removed', color: 'gitDecoration.deletedResourceForeground', deleted: true };
    case 3: return { label: 'renamed', icon: 'diff-renamed', color: 'gitDecoration.renamedResourceForeground' };
    case 4: return { label: 'copied', icon: 'diff-added', color: 'gitDecoration.addedResourceForeground' };
    case 6: return { label: 'deleted', icon: 'diff-removed', color: 'gitDecoration.deletedResourceForeground', deleted: true };
    default: return { label: 'changed', icon: 'diff-modified', color: 'gitDecoration.modifiedResourceForeground' };
  }
}

class Silent extends Error {}

const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x && x.length < 4096).slice(0, 5000) : []);

const stashIndex = (v) => (Number.isInteger(v) && v >= 0 && v < 1000 ? v : -1);
const repoKey = (r) => r.rootUri.fsPath.toLowerCase();
const sameRepo = (a, b) => !!(a && b && repoKey(a) === repoKey(b));

// git API Status of an uncommitted change as one letter.
function localStatus(s) {
  if (s >= 12 && s <= 18) return '!';
  return { 0: 'M', 1: 'A', 2: 'D', 3: 'R', 4: 'C', 5: 'M', 6: 'D', 7: 'U', 9: 'A', 11: 'T' }[s] || 'M';
}

// "git diff-tree --name-status -z" output.
function parseNameStatus(out) {
  const parts = String(out || '').split('\0');
  const files = [];
  for (let i = 0; i < parts.length;) {
    const code = parts[i++];
    if (!code) continue;
    const st = code[0];
    if (st === 'R' || st === 'C') {
      const oldPath = parts[i++], p = parts[i++];
      if (p) files.push({ path: p, oldPath, status: st });
    } else {
      const p = parts[i++];
      if (p) files.push({ path: p, oldPath: null, status: st === 'T' ? 'M' : st });
    }
  }
  return files;
}

// Uncommitted work in the open folder: switching branches must not surprise anyone.
function workState(repo) {
  const st = repo.state;
  return {
    changes: (st.workingTreeChanges || []).length + (st.indexChanges || []).length + (st.mergeChanges || []).length + (st.untrackedChanges || []).length,
    conflicts: (st.mergeChanges || []).length,
  };
}

// git check-ref-format rules for a branch name, in short.
function branchNameError(name) {
  if (!name) return 'Enter a branch name';
  if (/\s/.test(name)) return 'No spaces';
  if (/[~^:?*[\\\x00-\x1f\x7f]/.test(name)) return 'Not allowed: ~ ^ : ? * [ \\';
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return 'Not allowed: .. @{ //';
  if (/^[-/.]|[/.]$|\.lock$|\/\.|\.lock\//.test(name) || name === '@') return 'Not a valid branch name';
  return null;
}

// ---------- merge safeguards ----------

function describePull(p, baseTip, status) {
  return {
    number: p.number,
    title: p.title,
    url: p.html_url,
    author: p.user && p.user.login,
    head: p.head && p.head.ref,
    base: p.base && p.base.ref,
    mergeable: p.mergeable !== false,
    draft: !!p.draft || /^\s*(\[?wip\]?|draft)\b/i.test(p.title || ''),
    // The branch is behind when its merge base is not the latest commit of the base branch.
    behind: !!(p.merge_base && baseTip && p.merge_base !== baseTip),
    checks: status || '',
    sha: (p.head && p.head.sha) || null,
    updated: p.updated_at || null,
  };
}

// Why a pull request cannot be merged, and what fixes it.
function blockersOf(pr, { unpushed }) {
  const out = [];
  if (pr.draft) out.push({ code: 'draft', short: 'draft', fix: 'open', text: 'The pull request is a draft (WIP): remove WIP/Draft from its title in Gitea' });
  if (unpushed) out.push({ code: 'unpushed', short: 'not pushed', fix: 'push', text: `${pr.head} has unpushed commits: push them first` });
  if (!pr.mergeable) out.push({ code: 'conflict', short: 'conflicts', fix: 'refresh', text: `Conflicts with ${pr.base} (or Gitea is still checking): rebase locally and resolve them` });
  else if (pr.behind) out.push({ code: 'behind', short: 'needs rebase', fix: 'rebase', text: `${pr.head} is behind ${pr.base}: update it (rebase) first` });
  if (pr.checks === 'failure' || pr.checks === 'error') out.push({ code: 'checks', short: 'checks failed', fix: 'open', text: 'Checks (CI) failed' });
  else if (pr.checks === 'pending') out.push({ code: 'pending', short: 'checks running', fix: 'refresh', text: 'Checks (CI) are still running: wait for them to finish' });
  return out;
}

// ---------- helpers ----------

function prNumber(x) {
  if (typeof x === 'number') return x;
  if (x && x.pr) return x.pr.number;
  return undefined;
}

function branchName(x) {
  if (typeof x === 'string') return x;
  if (x && x.branch) return x.branch;
  return undefined;
}

function str(v) {
  return typeof v === 'string' ? v.slice(0, 65536) : '';
}

function int(v) {
  return Number.isSafeInteger(v) && v > 0 ? v : -1;
}

// git's wording for the usual troubles, in plain words. The original text stays at the end.
function gitErrorText(msg) {
  if (/needs merge|resolve your current index first|unmerged|could not write index/i.test(msg)) {
    return 'There are unresolved conflicts. Resolve them first in Local Changes → Conflicts (Keep Current or Take Incoming).';
  }
  if (/index\.lock/.test(msg)) {
    return 'Another git process is busy in this folder (index.lock). Wait a moment and try again; ' +
      'if it keeps happening, close other git tools for this folder.';
  }
  return msg;
}

function errorText(e) {
  return (e && e.message) || String(e);
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url || ''; }
}

function pathEnc(s) {
  return String(s).split('/').map(encodeURIComponent).join('/');
}

function escapeMd(s) {
  return String(s || '').replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

function escapeCode(s) {
  return String(s || '').replace(/`/g, "'");
}

// True for http(s) links on the configured Gitea server (same origin, under its path).
function isServerUrl(url, base) {
  if (!url || !base) return false;
  try {
    const u = new URL(url);
    const b = new URL(base);
    if (!/^https?:$/.test(u.protocol) || u.origin !== b.origin) return false;
    const prefix = b.pathname.replace(/\/+$/, '');
    return !prefix || u.pathname === prefix || u.pathname.startsWith(prefix + '/');
  } catch {
    return false;
  }
}

function isSecureUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

// "https://git.example.com/user/login?x=1" -> "https://git.example.com". A sub-path (https://example.com/gitea) is kept.
// Credentials embedded in the URL are rejected so they never end up in settings.
function normalizeUrl(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password) return null;
  let p = u.pathname;
  const cut = p.search(/\/(user|explore|api|org|admin|notifications|repo)(\/|$)/);
  if (cut >= 0) p = p.slice(0, cut);
  return (u.origin + p).replace(/\/+$/, '');
}

function firstLine(s) {
  return String(s || '').split('\n')[0].trim();
}

module.exports = { activate, deactivate, normalizeUrl, describePull, blockersOf, isServerUrl, isSecureUrl, branchNameError, parseNameStatus, Teapot };
