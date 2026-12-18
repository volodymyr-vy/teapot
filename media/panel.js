(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const logoUrl = document.body.dataset.logo;

  let S = null;          // state from the extension
  let busy = false;      // an action is running (create, merge, push)
  let loading = true;    // a refresh is running
  let errorMsg = '';
  let pendingFocus = null;
  const saved = vscode.getState() || {};
  const form = saved.form || { key: '', head: '', base: '', title: '', body: '', titleTouched: false, lastCurrent: null };
  const prOpts = {};     // PR number -> {style, del, delLocal}
  let picker = null;     // open branch picker: {id, query, active}
  let view = saved.view || 'branches';   // 'branches' | 'pulls' | 'new'
  const sel = { branch: saved.branch || null, commit: null, local: false };
  let brFilter = '';
  let commitMsg = saved.commitMsg || '';
  const widths = { left: saved.wl || null, mid: saved.wm || null };
  const closed = new Set(saved.closed || []);
  let layoutLoaded = false;
  // Kept by the extension too, so it survives closing the tab and restarting VS Code.
  const saveLayout = () => { save(); send('layout', { wl: widths.left, wm: widths.mid, closed: [...closed] }); };   // collapsed branch folders, like "VV/BT"
  let hist = {};         // branch -> {loading, error, commits, source}
  let files = {};        // sha -> {loading, error, files}

  const save = () => vscode.setState({ form, view, branch: sel.branch, commitMsg, wl: widths.left, wm: widths.mid, closed: [...closed] });
  const send = (type, extra) => vscode.postMessage({ type, ...(extra || {}) });
  const act = (type, extra) => { busy = true; errorMsg = ''; render(); send(type, extra); };

  // Builds elements without innerHTML: everything that comes from the server is inserted as text.
  // Appends children, skipping null and false (plain append() would print "null").
  function add(el, ...kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : String(kid));
    }
    return el;
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    return add(el, kids);
  }

  const btn = (label, onclick, opts) =>
    h('button', { type: 'button', class: (opts && opts.cls) || '', id: (opts && opts.id) || undefined, title: opts && opts.title, disabled: opts && opts.disabled, onclick }, label);
  const link = (text, url, cls) =>
    h('a', { href: '#', class: cls, title: url, onclick: (e) => { e.preventDefault(); send('open', { url }); } }, text);
  const action = (text, fn) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); fn(); } }, text);
  const pathEnc = (s) => String(s).split('/').map(encodeURIComponent).join('/');
  const hostOf = (url) => { try { return new URL(url).host; } catch { return url || ''; } };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'state') {
      if (m.layout && !layoutLoaded) {
        layoutLoaded = true;
        widths.left = m.layout.wl || null;
        widths.mid = m.layout.wm || null;
        closed.clear();
        (m.layout.closed || []).forEach((k) => closed.add(k));
      }
      // New data from the server: cached histories may be stale.
      if (!S || m.state.rev !== S.rev) { hist = {}; files = {}; }
      S = m.state; busy = false; loading = !!m.loading;
      if (S.stage !== 'error') errorMsg = '';
      if (m.focus) pendingFocus = m.focus;
      syncForm(); syncSelection(); render(); applyFocus();
    } else if (m.type === 'loading') {
      loading = true; render();
    } else if (m.type === 'error') {
      busy = false; errorMsg = String(m.message || ''); render();
    } else if (m.type === 'committed') {
      commitMsg = ''; save(); busy = false; render();
    } else if (m.type === 'idle') {
      busy = false; render();
    } else if (m.type === 'created') {
      form.title = ''; form.body = ''; form.titleTouched = false; save();
    } else if (m.type === 'history') {
      hist[m.branch] = m.error ? { error: String(m.error) }
        : { commits: m.commits || [], source: m.source, own: !!m.own, behind: m.behind, exact: m.exact !== false, base: m.base };
      const list = hist[m.branch].commits;
      if (m.branch === sel.branch && list && list.length && !list.some((c) => c.sha === sel.commit)) selectCommit(list[0].sha, true);
      if (m.branch === sel.branch && list && !list.length) sel.commit = null;
      render();
    } else if (m.type === 'commitFiles') {
      files[m.sha] = m.error ? { error: String(m.error) } : { files: m.files || [] };
      render();
    } else if (m.type === 'local') {
      if (S && S.stage === 'ready') { S.local = m.local; render(); }
    }
  });

  // ---------- new pull request form ----------

  const branch = (name) => S.branches.find((b) => b.name === name);

  function defaultTitle(head) {
    const b = branch(head);
    return (b && b.message) || head || '';
  }

  function setHead(name) {
    form.head = name;
    if (!form.titleTouched) form.title = defaultTitle(name);
  }

  function syncForm() {
    if (!S || S.stage !== 'ready') return;
    const names = S.branches.map((b) => b.name);
    const onServer = S.branches.filter((b) => b.onServer).map((b) => b.name);
    const key = `${S.owner}/${S.repo}`;
    if (form.key !== key) Object.assign(form, { key, head: '', base: '', title: '', body: '', titleTouched: false, lastCurrent: null });

    if (!onServer.includes(form.base)) form.base = S.defaultBranch;
    // The branch was switched in VS Code: the form follows it.
    if (S.currentBranch && S.currentBranch !== form.lastCurrent && names.includes(S.currentBranch)) {
      form.lastCurrent = S.currentBranch;
      if (S.currentBranch !== form.base) setHead(S.currentBranch);
    }
    if (!names.includes(form.head) || form.head === form.base) setHead(names.find((n) => n !== form.base) || '');
    if (!form.titleTouched && !form.title) form.title = defaultTitle(form.head);
    save();
  }

  // ---------- branches & commits selection ----------

  function syncSelection() {
    if (!S || S.stage !== 'ready') return;
    // Another repository may have no local clone: Local Changes cannot stay selected.
    if (!S.local) sel.local = false;
    if (!sel.branch || !branch(sel.branch)) {
      sel.branch = (S.currentBranch && branch(S.currentBranch)) ? S.currentBranch : S.defaultBranch;
      sel.commit = null;
    }
    if (view === 'branches' && !sel.local) loadHistory(sel.branch);
    save();
  }

  function loadHistory(name) {
    if (!name || hist[name]) return;
    hist[name] = { loading: true };
    send('history', { branch: name });
  }

  function selectBranch(name) {
    sel.branch = name; sel.commit = null; sel.local = false; view = 'branches';
    save(); loadHistory(name); render();
    const h = hist[name];
    if (h && h.commits && h.commits.length) selectCommit(h.commits[0].sha);
  }

  function selectCommit(sha, quiet) {
    sel.commit = sha;
    if (!files[sha]) { files[sha] = { loading: true }; send('commitFiles', { sha }); }
    if (!quiet) render();
  }

  function setView(v) { view = v; picker = null; save(); if (v === 'branches') syncSelection(); render(); }

  function applyFocus() {
    if (!pendingFocus || !S || S.stage !== 'ready') return;
    const f = pendingFocus;
    if (f.local && !f.branch) {
      pendingFocus = null;
      if (S.local) { sel.local = true; view = 'branches'; save(); render(); }
      return;
    }
    if (f.branch) {
      pendingFocus = null;
      if (branch(f.branch)) selectBranch(f.branch);
      // After a switch with uncommitted work: show the files that came along.
      if (f.local && S.local) { sel.local = true; render(); }
      return;
    }
    if ((f.section === 'new' && view !== 'new') || (f.pr && view !== 'pulls')) {
      view = f.section === 'new' ? 'new' : 'pulls';
      save(); render();
    }
    pendingFocus = null;
    if (f.section === 'new' && f.head && f.head !== form.head && branch(f.head)) {
      if (f.head === form.base) form.base = S.defaultBranch !== f.head ? S.defaultBranch : form.head;
      form.titleTouched = false;
      setHead(f.head);
      save();
      render();
    }
    const el = document.getElementById(f.pr ? `pr-${f.pr}` : 'new');
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    if (f.section === 'new') {
      const title = document.getElementById('title');
      if (title) title.focus();
    }
  }

  // ---------- rendering ----------

  function render() {
    // Keep focus and caret so a refresh does not interrupt typing.
    const focused = document.activeElement && document.activeElement.id;
    const sel = focused && document.activeElement.selectionStart != null
      ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
    const panes = {};
    document.querySelectorAll('[data-scroll]').forEach((el) => { panes[el.dataset.scroll] = el.scrollTop; });

    app.replaceChildren(...[header(), loading ? h('div', { class: 'progress' }) : null,
      h('main', { class: S && S.stage === 'ready' && view === 'branches' ? 'wide' : '' }, ...body())].filter(Boolean));

    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
    document.querySelectorAll('[data-scroll]').forEach((el) => { if (panes[el.dataset.scroll]) el.scrollTop = panes[el.dataset.scroll]; });
    if (focused) {
      const el = document.getElementById(focused);
      if (el) { el.focus(); if (sel && el.setSelectionRange) el.setSelectionRange(sel[0], sel[1]); }
    }
  }

  function header() {
    const ready = S && S.stage === 'ready';
    const tab = (id, label) => h('button', { type: 'button', class: 'tab' + (view === id ? ' on' : ''), onclick: () => setView(id) }, label);
    return h('header', {},
      h('strong', { class: 'brand' }, h('img', { class: 'logo', src: logoUrl, alt: '' }), 'Teapot'),
      ready
        ? h('nav', { class: 'tabs' },
          tab('branches', 'Branches & Commits'),
          tab('pulls', ['Pull Requests', h('span', { class: 'count' }, String(S.pulls.length))]),
          tab('new', '＋ New PR'))
        : h('span', { class: 'chip' }, S && S.stage === 'noRepo' ? 'no repository selected' : 'Gitea'),
      h('span', { class: 'spacer' }),
      S && S.stage !== 'noUrl' && S.stage !== 'noToken' ? btn('⇄ Repository', () => send('pickRepo'), { title: 'Switch to another Gitea repository' }) : null,
      btn('↻', () => send('refresh'), { cls: 'icon', title: 'Reload from the server', disabled: loading }),
      btn('…', () => send('more'), { cls: 'icon', title: 'More: copy link, clone folder, Gitea account' }));
  }

  function body() {
    const out = [];
    if (errorMsg) {
      out.push(h('div', { class: 'banner error' },
        h('span', {}, errorMsg),
        action('dismiss', () => { errorMsg = ''; render(); })));
    }
    const connecting = () => empty('…', 'Connecting to Gitea', 'Loading the repository, branches and pull requests.');
    if (!S) return out.concat(connecting());

    switch (S.stage) {
      case 'loading':
        return out.concat(connecting());
      case 'noUrl':
        return out.concat(empty('⌁', 'Connect to Gitea',
          ['Enter your server URL, for example ', h('code', {}, 'https://gitea.example.com'), '. Any link from it works too.'],
          [btn('Set Server URL', () => send('setUrl'), { cls: 'primary' })]));
      case 'noToken':
        return out.concat(empty('⚿', S.bad ? 'The token was rejected' : 'An access token is needed',
          h('ol', { class: 'steps' },
            h('li', {}, 'Open the token page in Gitea'),
            h('li', {}, 'Create a token with ', h('b', {}, 'repository: Read and Write'), ' and ', h('b', {}, 'user: Read')),
            h('li', {}, 'Copy it and click "Paste Token"')),
          [btn('Open Token Page ↗', () => send('tokenPage')),
            btn('Paste Token', () => send('setToken'), { cls: 'primary' })],
          ['Server: ', S.baseUrl, ' · ', action('change', () => send('setUrl'))]));
      case 'noRepo':
        return out.concat(empty('⌥', 'No repository selected',
          [S.hasLocal
            ? ['The open folder has no remote on ', h('b', {}, hostOf(S.baseUrl)),
              S.remoteHosts && S.remoteHosts.length ? [' (its remotes point to ', S.remoteHosts.join(', '), ')'] : null,
              '. Choose a Gitea repository by hand.']
            : 'Open a folder with a git repository, or choose a Gitea repository by hand.'],
          [btn('Choose Repository…', () => send('pickRepo'), { cls: 'primary' })],
          ['Signed in as ', S.user, ' · ', hostOf(S.baseUrl)]));
      case 'error':
        return out.concat(empty('!', 'Could not load', S.message,
          [btn('Retry', () => send('refresh'), { cls: 'primary' }),
            btn('Switch Repository…', () => send('pickRepo')),
            btn('Server URL', () => send('setUrl')),
            btn('Token', () => send('setToken'))]));
    }

    out.push(repoBar(), toolbar());
    if (view === 'pulls') out.push(openPrs());
    else if (view === 'new') out.push(h('div', { class: 'narrow' }, newPr()));
    else out.push(forkView());
    return out;
  }

  function empty(icon, title, text, buttons, foot) {
    return [h('section', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon === '…' ? h('span', { class: 'spinner big' }) : icon),
      h('strong', {}, title),
      text ? h('div', { class: 'empty-text' }, text) : null,
      buttons ? h('div', { class: 'row center' }, buttons) : null,
      foot ? h('p', { class: 'muted small' }, foot) : null)];
  }

  function repoBar() {
    const source = S.overridden ? 'picked by hand' : S.fromFolder ? `folder ${S.folder}` : '';
    return h('div', { class: 'repobar' },
      link(`${S.owner}/${S.repo}`, S.repoUrl, 'repo-name'),
      source ? h('span', { class: 'tag' }, source) : null,
      S.description ? h('span', { class: 'muted ellipsis' }, S.description) : null,
      h('span', { class: 'spacer' }),
      h('span', { class: 'muted small' }, `${S.user} · ${hostOf(S.baseUrl)}`),
      btn('Open in Gitea ↗', () => send('open', { url: S.repoUrl }), { cls: 'small-btn' }));
  }

  // Fork-like toolbar. Everything except New Branch works on a local clone only.
  function toolbar() {
    const L = S.local;
    const tool = (icon, label, fn, opts) => h('button', {
      type: 'button', class: 'tool' + (opts && opts.hot ? ' hot' : ''), disabled: !!(opts && opts.disabled), title: opts && opts.title, onclick: fn,
    }, h('span', { class: 'tool-icon' }, icon), h('span', {}, label), opts && opts.count ? h('span', { class: 'count' }, String(opts.count)) : null);
    if (!L) {
      // Without a local copy there is nothing to branch, commit or push: say so plainly.
      return h('div', { class: 'banner info' },
        h('div', { class: 'info-text' },
          h('b', {}, 'Teapot does not know where your clone of this repository is.'),
          h('span', { class: 'muted' }, ' Until then it shows the repository from the server, without Fetch, Pull, Push, Stash, ' +
            'Local Changes or new branches. Already cloned it? Locate it once and Teapot remembers it.')),
        h('div', { class: 'row' },
          btn('📁 Locate Clone…', () => send('locateClone'), { cls: 'small-btn primary', title: 'Pick the folder where this repository is already cloned' }),
          S.cloneUrl ? btn('⇣ Clone…', () => send('clone'), { cls: 'small-btn', title: 'Download a local copy (git clone)' }) : null));
    }
    const cur = L.branch;
    const curInfo = cur && branch(cur);
    const unpushed = cur ? (curInfo && !curInfo.onServer ? 1 : L.ahead) : 0;
    const hasConflicts = L.changes.some((c) => c.group === 'conflict');
    // The branch you are on, big and first: everything below acts on it.
    const here = cur
      ? h('button', { type: 'button', class: 'current-branch', title: 'Show the commits of the current branch',
          onclick: () => selectBranch(cur) },
          h('span', { class: 'cb-label' }, 'Current branch'),
          h('span', { class: 'cb-name' }, '⎇ ', cur),
          h('span', { class: 'cb-up' }, L.upstream ? `↔ ${L.upstream}` : 'not on the server yet'))
      : h('div', { class: 'current-branch warn' }, h('span', { class: 'cb-label' }, 'Current branch'), h('span', { class: 'cb-name' }, 'Detached HEAD'));
    return h('div', { class: 'toolbar' },
      here,
      h('span', { class: 'divider' }),
      tool('⇣', 'Fetch', () => act('fetch'), { disabled: busy, title: 'Get new commits and branches from the server (git fetch --prune)' }),
      tool('↓', 'Pull', () => act('pull'), { disabled: busy || !L.upstream, count: L.behind, hot: L.behind > 0,
        title: L.upstream ? `Bring ${L.upstream} into ${cur}` : 'The current branch does not track a server branch yet' }),
      tool('↑', 'Push', () => act('push', { branch: cur }), { disabled: busy || !cur, count: curInfo && !curInfo.onServer ? 0 : L.ahead, hot: unpushed > 0,
        title: cur ? `Push ${cur} (never forced)` : 'No branch is checked out' }),
      h('span', { class: 'divider' }),
      tool('▤', 'Stash', () => act('stash'), { disabled: busy || !L.changes.length || hasConflicts,
        title: hasConflicts ? 'Resolve the conflicts in Local Changes first'
          : L.changes.length ? 'Put uncommitted changes aside' : 'Nothing to stash: no uncommitted changes' }),
      tool('🗄', 'Stashes', () => send('showStashes'), { count: L.stashes.length,
        title: L.stashes.length ? 'Show your stashes in the sidebar: apply, pop, delete, see files' : 'No stashes yet' }),
      tool('⎇', 'New Branch', () => send('newBranch', { from: sel.branch || cur || S.defaultBranch }), { title: 'Create a branch and switch to it' }),
      h('span', { class: 'spacer' }));
  }

  // ---------- Fork-like view: branches | commits | commit ----------

  function forkView() {
    const local = sel.local && !!S.local;
    const mid = h('div', { class: 'pane mid', 'data-scroll': 'mid' }, local ? localPane() : commitsPane());
    const fork = h('div', { class: 'fork' + (local ? ' two' : '') },
      branchPane(), gutter('left'), mid,
      local ? null : gutter('mid'),
      local ? null : h('div', { class: 'pane right', 'data-scroll': 'right' }, commitPane()));
    applyWidths(fork);
    return fork;
  }

  function branchPane() {
    const q = brFilter.trim();
    const rows = [];
    const row = (b, icon, depth, label) => {
      const m = match(q, b.name);
      if (!m) return null;
      const pr = S.pulls.find((p) => p.head === b.name);
      return h('button', {
        type: 'button', class: 'brow' + (!sel.local && sel.branch === b.name ? ' sel' : '') + (b.name === S.currentBranch ? ' current' : ''),
        title: `${b.name}${b.message ? '\n' + b.message : ''}${S.local && b.name !== S.currentBranch ? '\nDouble-click to switch to it' : ''}`, onclick: () => selectBranch(b.name),
        ondblclick: () => { if (S.local && b.name !== S.currentBranch) act('checkout', { branch: b.name }); },
      },
      depth ? h('span', { class: `indent d${Math.min(depth, 8)}` }) : null,
      h('span', { class: 'brow-icon' }, b.name === S.currentBranch ? '✓' : icon),
      h('span', { class: 'brow-name' }, label || highlighted(b.name, m.hits)),
      b.local && !b.onServer ? h('span', { class: 'tag-mini warn' }, 'new') : null,
      b.local && b.onServer && b.ahead > 0 ? h('span', { class: 'tag-mini warn' }, `↑${b.ahead}`) : null,
      b.local && b.behind > 0 ? h('span', { class: 'tag-mini' }, `↓${b.behind}`) : null,
      pr ? h('span', { class: 'tag-mini' }, `#${pr.number}`) : null);
    };
    const group = (title, list, icon) => {
      const items = list.map((b) => row(b, icon)).filter(Boolean);
      if (items.length) rows.push(h('div', { class: 'bgroup' }, title, h('span', { class: 'count' }, String(items.length))), ...items);
    };
    if (S.local) {
      const n = S.local.changes.length;
      rows.push(h('button', { type: 'button', class: 'brow changes' + (sel.local ? ' sel' : ''), onclick: () => { sel.local = true; render(); } },
        h('span', { class: 'brow-icon' }, '✎'), h('span', { class: 'brow-name' }, 'Local Changes'),
        n ? h('span', { class: 'tag-mini warn' }, String(n)) : h('span', { class: 'muted small' }, 'clean')));
    }
    const def = S.branches.filter((b) => b.name === S.defaultBranch);
    const others = S.branches.filter((b) => b.name !== S.defaultBranch);
    group('Default', def, '★');
    if (S.local) {
      const mine = others.filter((b) => b.local);
      // Like Fork: "VV/BT/x" sits in folder VV, then BT. Searching shows full names instead.
      if (q) group('Local', mine, '⎇');
      else if (mine.length) {
        rows.push(h('div', { class: 'bgroup' }, 'Local', h('span', { class: 'count' }, String(mine.length))));
        rows.push(...branchTree(mine, row));
      }
    }
    // Other people's branches stay hidden until you look for one by name.
    const serverOnly = others.filter((b) => b.onServer && !b.local);
    if (q) {
      const found = serverOnly.filter((b) => match(q, b.name));
      const shown = found.slice(0, 50);
      group(S.local ? 'On the server' : 'Branches', shown, '☁');
      if (found.length > shown.length) rows.push(h('p', { class: 'muted small pad' }, `${found.length - shown.length} more: type more of the name`));
    } else if (serverOnly.length) {
      rows.push(h('button', { type: 'button', class: 'brow hint', title: 'Type part of a branch name to find it on the server',
        onclick: () => { const f = document.getElementById('brfilter'); if (f) f.focus(); } },
        h('span', { class: 'brow-icon' }, '☁'),
        h('span', { class: 'brow-name muted' }, `${serverOnly.length} more on the server: type a name to find one`)));
    }
    return h('div', { class: 'pane left' },
      h('input', { id: 'brfilter', type: 'search', class: 'filter', placeholder: 'Find a branch, also on the server…', value: brFilter, autocomplete: 'off', spellcheck: 'false',
        oninput: (e) => { brFilter = e.target.value; render(); } }),
      h('div', { class: 'blist', 'data-scroll': 'left' }, rows.length ? rows : h('p', { class: 'muted small pad' }, `No branch matches "${q}"`)));
  }

  function branchTree(list, row) {
    const root = { dirs: new Map(), leaves: [] };
    for (const b of list) {
      const parts = b.name.split('/');
      let node = root;
      for (const dir of parts.slice(0, -1)) {
        if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), leaves: [] });
        node = node.dirs.get(dir);
      }
      node.leaves.push({ b, label: parts[parts.length - 1] });
    }
    const count = (n) => n.leaves.length + [...n.dirs.values()].reduce((a, d) => a + count(d), 0);
    const hasCurrent = (n) => n.leaves.some((l) => l.b.name === S.currentBranch) || [...n.dirs.values()].some(hasCurrent);
    const out = [];
    const walk = (node, prefix, depth) => {
      for (const [dir, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const key = prefix ? `${prefix}/${dir}` : dir;
        const isClosed = closed.has(key);
        out.push(h('button', {
          type: 'button', class: 'brow folder' + (isClosed && hasCurrent(child) ? ' has-current' : ''), title: key,
          onclick: () => { if (closed.has(key)) closed.delete(key); else closed.add(key); saveLayout(); render(); },
        },
        depth ? h('span', { class: `indent d${Math.min(depth, 8)}` }) : null,
        h('span', { class: 'brow-icon chev' }, isClosed ? '▸' : '▾'),
        h('span', { class: 'brow-name' }, '📁 ', dir),
        isClosed ? h('span', { class: 'muted small' }, String(count(child))) : null));
        if (!isClosed) walk(child, key, depth + 1);
      }
      for (const { b, label } of node.leaves.sort((x, y) => x.label.localeCompare(y.label))) {
        const r = row(b, '⎇', depth, label);
        if (r) out.push(r);
      }
    };
    walk(root, '', 0);
    return out;
  }

  function commitsPane() {
    const b = branch(sel.branch);
    if (!b) return h('p', { class: 'muted pad' }, 'Choose a branch.');
    const H = hist[b.name] || { loading: true };
    const pr = S.pulls.find((p) => p.head === b.name);
    const isDefault = b.name === S.defaultBranch;
    const isCurrent = b.name === S.currentBranch;
    const actions = [
      S.local && !isCurrent ? btn('✓ Checkout', () => act('checkout', { branch: b.name }), { cls: 'small-btn primary', disabled: busy, title: 'Switch to this branch (double-click works too)' }) : null,
      S.local && b.local && b.unpushed ? btn('↑ Push', () => act('push', { branch: b.name }), { cls: 'small-btn', disabled: busy }) : null,
      !isDefault && !pr ? btn('＋ Create PR', () => { pendingFocus = { section: 'new', head: b.name }; view = 'new'; save(); render(); applyFocus(); }, { cls: 'small-btn' }) : null,
      pr ? btn(`PR #${pr.number}`, () => { pendingFocus = { pr: pr.number }; view = 'pulls'; save(); render(); applyFocus(); }, { cls: 'small-btn' }) : null,
      !isDefault ? btn(`± Compare with ${S.defaultBranch}`, () => send('viewChanges', { head: b.name, base: S.defaultBranch }), { cls: 'small-btn', title: 'All files this branch changes' }) : null,
      b.onServer ? btn('↗', () => send('open', { url: `${S.repoUrl}/src/branch/${pathEnc(b.name)}` }), { cls: 'small-btn', title: 'Open in Gitea' }) : null,
    ];
    const head = h('div', { class: 'pane-head' },
      h('div', { class: 'pane-title' }, h('span', {}, isDefault ? '★ ' : '⎇ ', b.name), isCurrent ? h('span', { class: 'tag-mini accent' }, 'current') : null,
        H.source ? h('span', { class: 'muted small' }, H.source === 'local' ? 'local clone' : 'from the server') : null),
      h('div', { class: 'row wrap' }, actions));
    if (H.loading) return [head, h('div', { class: 'pad muted' }, h('span', { class: 'spinner' }), ' Loading commits…')];
    if (H.error) return [head, h('div', { class: 'banner error' }, H.error, btn('Retry', () => { delete hist[b.name]; loadHistory(b.name); render(); }, { cls: 'small-btn' }))];
    const n = H.commits.length;
    const summary = H.own ? h('div', { class: 'own-summary' },
      h('span', {}, n ? `${n}${n >= 300 ? '+' : ''} commit${n === 1 ? '' : 's'} only in this branch` : `No commits of its own yet (nothing that ${H.base} does not have)`),
      H.behind > 0 ? h('span', { class: 'muted', title: `Commits on ${H.base} that this branch does not have yet` }, ` · ${H.base} has ${H.behind} newer` ) : null,
      !H.exact ? h('span', { class: 'muted', title: `Teapot could not find where this branch left ${H.base}` }, ' · fork point not found, showing the latest commits') : null) : null;
    if (!n) return [head, summary || h('p', { class: 'muted pad' }, 'No commits.')];
    return [head, summary, h('div', { class: 'clist' }, H.commits.map((c) =>
      h('button', { type: 'button', class: 'crow' + (sel.commit === c.sha ? ' sel' : ''), onclick: () => selectCommit(c.sha) },
        h('span', { class: 'crow-subject' }, c.unpushed ? h('span', { class: 'tag-mini warn', title: 'Not on the server yet' }, '↑') : null, subject(c.message)),
        h('span', { class: 'crow-meta' }, c.author, ' · ', ago(c.date), ' · ', h('code', {}, c.sha.slice(0, 7)))))),
      !H.own && H.commits.length >= 60 ? h('p', { class: 'muted small pad' }, 'Latest 60 commits. ', link('Full history in Gitea ↗', `${S.repoUrl}/commits/branch/${pathEnc(b.name)}`)) : null];
  }

  function commitPane() {
    const H = hist[sel.branch];
    const c = sel.commit && H && H.commits && H.commits.find((x) => x.sha === sel.commit);
    if (!c) return h('p', { class: 'muted pad' }, H && H.loading ? '' : 'Choose a commit to see its files.');
    if (!files[c.sha]) { files[c.sha] = { loading: true }; send('commitFiles', { sha: c.sha }); }
    const F = files[c.sha];
    const body = c.message.split('\n').slice(1).join('\n').trim();
    return [
      h('div', { class: 'pane-head' },
        h('div', { class: 'pane-title' }, subject(c.message)),
        h('div', { class: 'muted small' }, c.author, ' · ', c.date ? new Date(c.date).toLocaleString() : '', ' · ',
          h('code', {}, c.sha.slice(0, 10)), ' ', action('copy', () => send('copyText', { text: c.sha })),
          ' · ', link('Gitea ↗', `${S.repoUrl}/commit/${c.sha}`)),
        body ? h('pre', { class: 'cbody' }, body) : null),
      F.loading ? h('div', { class: 'pad muted' }, h('span', { class: 'spinner' }), ' Loading files…')
        : F.error ? h('div', { class: 'banner error' }, F.error)
        : [h('div', { class: 'bgroup' }, 'Changed files', h('span', { class: 'count' }, String(F.files.length))),
          ...F.files.map((f) => fileRow(f, () => send('openCommitFile', { sha: c.sha, path: f.path })))],
    ];
  }

  function localPane() {
    const L = S.local;
    const staged = L.changes.filter((c) => c.group === 'staged');
    const conflicts = L.changes.filter((c) => c.group === 'conflict');
    const onDefault = L.branch && L.branch === S.defaultBranch;
    const commitBtn = btn(staged.length ? `✓ Commit ${staged.length} file${staged.length === 1 ? '' : 's'}` : '✓ Commit', () => {
      act('commit', { message: commitMsg });
    }, {
      cls: 'small-btn primary', id: 'commit-btn',
      disabled: busy || !staged.length || !commitMsg.trim() || conflicts.length > 0,
      title: conflicts.length ? 'Resolve the conflicts first'
        : !staged.length ? 'Stage the files to commit first (＋ or double-click)'
          : !commitMsg.trim() ? 'Write a commit message' : `Commit the staged files to ${L.branch}`,
    });
    const out = [h('div', { class: 'pane-head' },
      h('div', { class: 'pane-title' }, '✎ Local Changes', L.branch ? h('span', { class: 'muted small' }, `on ${L.branch}`) : null),
      h('div', { class: 'commit-box' },
        h('textarea', { id: 'commit-msg', rows: '2', placeholder: `Commit message${L.branch ? ` (on ${L.branch})` : ''}`, value: commitMsg, spellcheck: 'true',
          oninput: (e) => {
            commitMsg = e.target.value; save();
            const b = document.getElementById('commit-btn');
            if (b) b.disabled = busy || !staged.length || !commitMsg.trim() || conflicts.length > 0;
          },
          onkeydown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { const b = document.getElementById('commit-btn'); if (b && !b.disabled) b.click(); } } }),
        h('div', { class: 'row' }, commitBtn,
          onDefault ? h('span', { class: 'warn small' }, `You are on ${S.defaultBranch}: Teapot offers a new branch first`) : null)))];
    if (!L.changes.length) return out.concat(h('p', { class: 'muted pad' }, 'No uncommitted changes.'));
    if (conflicts.length) {
      out.push(h('div', { class: 'bgroup warnline' }, 'Conflicts', h('span', { class: 'count' }, String(conflicts.length))));
      out.push(h('p', { class: 'muted small pad' }, 'For each file: Keep Current keeps the version of this branch, ' +
        'Take Incoming takes the version that was applied (stash or pulled commits). Compare first with the diff or UDV.'));
      out.push(...conflicts.map(conflictRow));
    }
    const groups = [
      ['staged', 'Staged', '−', 'unstage', 'Unstage'],
      ['unstaged', 'Unstaged', '＋', 'stage', 'Stage'],
    ];
    for (const [id, title, sign, action, tip] of groups) {
      const list = L.changes.filter((c) => c.group === id);
      if (!list.length) continue;
      out.push(h('div', { class: 'bgroup' }, title, h('span', { class: 'count' }, String(list.length)),
        h('span', { class: 'spacer' }),
        btn('▤ Stash', () => act('stash', { scope: id }), { cls: 'mini', disabled: busy || conflicts.length > 0,
          title: conflicts.length ? 'Resolve the conflicts first' : `Put aside only the ${title.toLowerCase()} files` }),
        btn(action === 'stage' ? 'Stage All' : 'Unstage All', () => act(action, { paths: list.map((f) => f.path) }), { cls: 'mini', disabled: busy })));
      out.push(...list.map((f) => localRow(f, sign, action, tip, id === 'staged', conflicts.length > 0)));
    }
    return out;
  }

  function conflictRow(f) {
    const slash = f.path.lastIndexOf('/');
    const name = f.path.slice(slash + 1), dir = slash > 0 ? f.path.slice(0, slash) : '';
    const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
    return h('div', {
      class: 'frow lrow conflict', role: 'button', tabindex: '0', title: `${f.path}\nClick: diff`,
      onclick: () => send('openLocalChange', { path: f.path }),
    },
    h('span', { class: 'st st-X' }, '!'),
    h('span', { class: 'frow-name' }, name), dir ? h('span', { class: 'frow-dir' }, dir) : null,
    h('span', { class: 'row-tools always' },
      S.udv ? h('button', { type: 'button', class: 'mini', title: 'Compare in Universal Diff Viewer', onclick: stop(() => send('openInUdv', { path: f.path })) }, 'UDV') : null,
      h('button', { type: 'button', class: 'mini', disabled: busy, title: 'Keep the version of the current branch', onclick: stop(() => act('resolve', { path: f.path, side: 'ours' })) }, 'Keep Current'),
      h('button', { type: 'button', class: 'mini', disabled: busy, title: 'Take the incoming version (deletes the file if the incoming side deleted it)', onclick: stop(() => act('resolve', { path: f.path, side: 'theirs' })) }, 'Take Incoming')));
  }

  // Drag a gutter to resize the columns; double-click it to go back to the default width.
  function applyWidths(fork) {
    fork.style.setProperty('--wl', widths.left ? `${widths.left}px` : '');
    fork.style.setProperty('--wm', widths.mid ? `${widths.mid}px` : '');
  }

  function gutter(which) {
    return h('div', {
      class: 'gutter', role: 'separator', 'aria-orientation': 'vertical',
      title: 'Drag to resize · double-click to reset',
      ondblclick: () => { widths[which] = null; saveLayout(); render(); },
      onpointerdown: (e) => {
        e.preventDefault();
        const g = e.currentTarget, fork = g.parentElement;
        const prev = g.previousElementSibling;
        const start = e.clientX, startW = prev.getBoundingClientRect().width;
        const total = fork.getBoundingClientRect().width;
        const leftW = fork.firstElementChild.getBoundingClientRect().width;
        const max = which === 'left' ? Math.min(600, total - 520) : total - leftW - 280;
        g.setPointerCapture(e.pointerId);
        g.classList.add('drag');
        const move = (ev) => {
          widths[which] = Math.round(Math.max(which === 'left' ? 170 : 260, Math.min(max, startW + ev.clientX - start)));
          applyWidths(fork);
        };
        const up = () => {
          g.classList.remove('drag');
          g.removeEventListener('pointermove', move);
          g.removeEventListener('pointerup', up);
          saveLayout();
        };
        g.addEventListener('pointermove', move);
        g.addEventListener('pointerup', up);
      },
    });
  }

  // A changed file: click opens the diff, double-click stages or unstages it (as in UDV).
  function localRow(f, sign, action, tip, staged, blocked) {
    const slash = f.path.lastIndexOf('/');
    const name = f.path.slice(slash + 1), dir = slash > 0 ? f.path.slice(0, slash) : '';
    const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
    return h('div', {
      class: 'frow lrow', role: 'button', tabindex: '0',
      title: `${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}\nClick: diff · Double-click: ${tip.toLowerCase()}`,
      onclick: () => send('openLocalChange', { path: f.path }),
      ondblclick: () => { if (!busy) act(action, { paths: [f.path] }); },
      onkeydown: (e) => { if (e.key === 'Enter') send('openLocalChange', { path: f.path }); },
    },
    h('span', { class: `st st-${f.status === '!' ? 'X' : f.status}` }, f.status),
    h('span', { class: 'frow-name' }, name), dir ? h('span', { class: 'frow-dir' }, dir) : null,
    h('span', { class: 'row-tools' },
      S.udv ? h('button', { type: 'button', class: 'mini', title: 'Open in Universal Diff Viewer', onclick: stop(() => send('openInUdv', { path: f.path, staged })) }, 'UDV') : null,
      h('button', { type: 'button', class: 'mini', disabled: busy || blocked, title: blocked ? 'Resolve the conflicts first' : 'Stash only this file',
        onclick: stop(() => act('stash', { paths: [f.path] })) }, '▤'),
      h('button', { type: 'button', class: 'mini', title: tip, disabled: busy, onclick: stop(() => act(action, { paths: [f.path] })) }, sign)));
  }

  function fileRow(f, onclick) {
    const slash = f.path.lastIndexOf('/');
    const name = f.path.slice(slash + 1), dir = slash > 0 ? f.path.slice(0, slash) : '';
    return h('button', { type: 'button', class: 'frow', title: (f.oldPath ? `${f.oldPath} → ` : '') + f.path + ' — open the diff', onclick },
      h('span', { class: `st st-${f.status === '!' ? 'X' : f.status}` }, f.status),
      h('span', { class: 'frow-name' }, name), dir ? h('span', { class: 'frow-dir' }, dir) : null);
  }

  const subject = (msg) => String(msg || '').split('\n')[0];

  function ago(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    const units = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
    let v = s / 60;
    for (const [n, u] of units) {
      if (v < n) { const k = Math.floor(v); return `${k} ${u}${k === 1 ? '' : 's'} ago`; }
      v /= n;
    }
    return '';
  }

  // ---------- branch picker (type to filter, grouped like Fork) ----------

  // Fuzzy match: a substring wins, otherwise the letters in order. Returns matched positions or null.
  function match(q, name) {
    if (!q) return { score: 0, hits: [] };
    const n = name.toLowerCase(), lq = q.toLowerCase();
    const at = n.indexOf(lq);
    if (at >= 0) return { score: 1000 - at - (n.length - lq.length) / 100, hits: [...Array(lq.length).keys()].map((i) => at + i) };
    const hits = [];
    let j = 0;
    for (let i = 0; i < n.length && j < lq.length; i++) if (n[i] === lq[j]) { hits.push(i); j++; }
    if (j < lq.length) return null;
    return { score: 100 - (hits[hits.length - 1] - hits[0]), hits };
  }

  function pickerGroups(mode, q) {
    const def = S.branches.filter((b) => b.name === S.defaultBranch && (mode === 'head' || b.onServer));
    const others = S.branches.filter((b) => b.name !== S.defaultBranch);
    const rank = (b) => (b.name === S.currentBranch ? 1 : 0);
    const groups = [
      { title: 'Default', icon: '★', list: def },
      mode === 'head' && S.hasLocal ? { title: 'Local', icon: '⎇', list: others.filter((b) => b.local).sort((a, b) => rank(b) - rank(a)) } : null,
      { title: S.remoteName ? `Remote · ${S.remoteName}` : 'Remote', icon: '☁', list: others.filter((b) => b.onServer) },
    ].filter(Boolean);
    for (const g of groups) {
      g.list = g.list.map((b) => ({ b, m: match(q, b.name) })).filter((x) => x.m);
      if (q) g.list.sort((a, b) => b.m.score - a.m.score);
    }
    return groups.filter((g) => g.list.length);
  }

  function highlighted(name, hits) {
    if (!hits.length) return [name];
    const set = new Set(hits);
    const out = [];
    let run = '', on = false;
    for (let i = 0; i < name.length; i++) {
      const hit = set.has(i);
      if (hit !== on && run) { out.push(on ? h('mark', {}, run) : run); run = ''; }
      on = hit; run += name[i];
    }
    if (run) out.push(on ? h('mark', {}, run) : run);
    return out;
  }

  function badges(b) {
    const out = [];
    if (b.name === S.currentBranch) out.push(h('span', { class: 'tag-mini accent' }, 'current'));
    if (b.local && !b.onServer) out.push(h('span', { class: 'tag-mini warn' }, 'not pushed'));
    else if (b.local && b.ahead > 0) out.push(h('span', { class: 'tag-mini warn' }, `↑${b.ahead}`));
    const pr = S.pulls.find((p) => p.head === b.name);
    if (pr) out.push(h('span', { class: 'tag-mini' }, `PR #${pr.number}`));
    return out;
  }

  function closePicker(refocus) {
    const id = picker && picker.id;
    picker = null;
    render();
    if (refocus && id) { const el = document.getElementById(id); if (el) el.focus(); }
  }

  function branchPicker(id, mode, value, onchange) {
    const open = picker && picker.id === id;
    const b = branch(value);
    const field = h('button', {
      type: 'button', id, class: 'picker-field' + (open ? ' open' : ''), 'aria-haspopup': 'listbox', 'aria-expanded': open ? 'true' : 'false',
      title: 'Click or start typing to search branches',
      onclick: () => { picker = open ? null : { id, query: '', active: 0 }; render(); if (picker) focusSearch(id); },
      onkeydown: (e) => {
        if (open) return;
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey)) {
          e.preventDefault();
          picker = { id, query: e.key.length === 1 && e.key !== ' ' ? e.key : '', active: 0 };
          render(); focusSearch(id);
        }
      },
    },
    h('span', { class: 'picker-icon' + (b && b.local && b.unpushed ? ' warn' : ''), title: b && b.local && b.unpushed ? 'Has commits that are not on the server' : '' },
      value === S.defaultBranch ? '★' : '⎇'),
    h('span', { class: 'picker-name', title: value || '' }, value || 'Choose a branch'),
    h('span', { class: 'picker-caret' }, '▾'));

    const wrap = h('div', { class: 'picker' }, field);
    if (!open) return wrap;

    const groups = pickerGroups(mode, picker.query);
    const flat = groups.flatMap((g) => g.list.map((x) => x.b.name));
    if (picker.active >= flat.length) picker.active = Math.max(0, flat.length - 1);
    const choose = (name) => { picker = null; onchange(name); const el = document.getElementById(id); if (el) el.focus(); };

    const search = h('input', {
      id: `${id}-q`, type: 'text', class: 'picker-search', value: picker.query, placeholder: 'Filter branches…', autocomplete: 'off', spellcheck: 'false',
      'aria-controls': `${id}-list`,
      oninput: (e) => { picker.query = e.target.value; picker.active = 0; render(); },
      onkeydown: (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); picker.active = Math.min(flat.length - 1, picker.active + 1); render(); scrollActive(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); picker.active = Math.max(0, picker.active - 1); render(); scrollActive(); }
        else if (e.key === 'Enter') { e.preventDefault(); if (flat[picker.active]) choose(flat[picker.active]); }
        else if (e.key === 'Escape') { e.preventDefault(); closePicker(true); }
        else if (e.key === 'Tab') closePicker(false);
      },
    });

    let i = 0;
    const list = h('div', { class: 'picker-list', id: `${id}-list`, role: 'listbox' },
      groups.map((g) => [
        h('div', { class: 'picker-group' }, g.title),
        g.list.map(({ b: x, m }) => {
          const idx = i++;
          return h('div', {
            class: 'picker-option' + (idx === picker.active ? ' active' : '') + (x.name === value ? ' selected' : ''),
            role: 'option', 'aria-selected': x.name === value ? 'true' : 'false',
            onmousedown: (e) => { e.preventDefault(); choose(x.name); },
            onmousemove: () => { if (picker.active !== idx) { picker.active = idx; render(); } },
          },
          h('span', { class: 'picker-icon' }, g.icon),
          h('span', { class: 'picker-main' },
            h('span', { class: 'picker-name' }, h('span', {}, highlighted(x.name, m.hits)), badges(x)),
            x.message ? h('span', { class: 'picker-msg' }, x.message) : null));
        }),
      ]),
      flat.length ? null : h('div', { class: 'picker-empty' }, `No branch matches "${picker.query}"`));

    const foot = mode === 'head' && S.hasLocal
      ? h('div', { class: 'picker-foot' }, btn('＋ New Branch…', () => { picker = null; render(); send('newBranch', {}); }, { cls: 'small-btn' }),
        h('span', { class: 'muted small' }, '↑↓ to move · Enter to choose · Esc to close'))
      : h('div', { class: 'picker-foot' }, h('span', { class: 'muted small' }, '↑↓ to move · Enter to choose · Esc to close'));
    add(wrap, h('div', { class: 'picker-pop' }, search, list, foot));
    return wrap;
  }

  function focusSearch(id) {
    const el = document.getElementById(`${id}-q`);
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }

  function scrollActive() {
    const el = document.querySelector('.picker-option.active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }

  // A click outside an open picker closes it.
  document.addEventListener('mousedown', (e) => {
    if (picker && !e.target.closest('.picker')) closePicker(false);
  });

  function newPr() {
    const sec = h('section', { class: 'card', id: 'new' }, h('h2', {}, 'New pull request'));
    if (S.branches.length < 2) {
      add(sec, h('p', { class: 'muted' }, 'The server has only one branch: create a branch and push it to open a pull request.'));
      return sec;
    }
    const existing = S.pulls.find((p) => p.head === form.head && p.base === form.base);
    const headInfo = branch(form.head);
    const pushFirst = !!(headInfo && headInfo.local && (headInfo.unpushed || (form.head === S.currentBranch && S.needsPush)));

    add(sec, 
      h('div', { class: 'branches' },
        h('div', {},
          h('label', { for: 'head' }, 'From branch'),
          branchPicker('head', 'head', form.head, (v) => { setHead(v); save(); render(); })),
        btn('⇄', () => {
          const oldHead = branch(form.head);
          const newHead = form.base;
          // Only a branch that is already on the server can be the target.
          form.base = oldHead && oldHead.onServer ? oldHead.name : S.defaultBranch;
          form.titleTouched = false; setHead(newHead); save(); render();
        }, { cls: 'icon swap', title: 'Swap branches' }),
        h('div', {},
          h('label', { for: 'base' }, 'Into branch'),
          branchPicker('base', 'base', form.base, (v) => {
            form.base = v;
            if (form.head === v) setHead(S.branches.map((b) => b.name).find((n) => n !== v) || '');
            save(); render();
          }))));

    if (form.head === form.base) {
      add(sec, h('p', { class: 'warn' }, 'Choose two different branches.'));
      return sec;
    }

    if (existing) {
      add(sec, h('div', { class: 'banner' },
        h('span', {}, `Pull request #${existing.number} is already open for these branches.`),
        btn('Show', () => { pendingFocus = { pr: existing.number }; applyFocus(); })));
      return sec;
    }

    add(sec, 
      h('label', { for: 'title' }, 'Title'),
      h('input', { id: 'title', type: 'text', value: form.title, placeholder: 'What was done', maxlength: '255',
        oninput: (e) => { form.title = e.target.value; form.titleTouched = true; save(); render(); } }),
      h('label', { for: 'body' }, 'Description (optional)'),
      h('textarea', { id: 'body', rows: '3', value: form.body,
        oninput: (e) => { form.body = e.target.value; save(); } }),
      pushFirst ? h('p', { class: 'muted small' }, `${form.head} is pushed first (a plain push, never forced).`) : null,
      h('div', { class: 'row' },
        btn(pushFirst ? '⇡ Push and Create PR' : 'Create PR', () =>
          act('create', { head: form.head, base: form.base, title: form.title, body: form.body, pushFirst }),
        { cls: 'primary', disabled: busy || !form.title.trim(), title: !form.title.trim() ? 'Enter a title' : '' }),
        S.hasLocal ? btn('± View Changes', () => send('viewChanges', { head: form.head, base: form.base }), { title: 'List the changed files and open diffs in VS Code' }) : null,
        headInfo && headInfo.onServer
          ? link('compare in Gitea ↗', `${S.repoUrl}/compare/${pathEnc(form.base)}...${pathEnc(form.head)}`, 'small')
          : null));
    return sec;
  }

  function openPrs() {
    const sec = h('section', { class: 'card', id: 'pulls' }, h('h2', {}, `Open pull requests · ${S.pulls.length}`));
    if (S.pulls.length === 0) {
      add(sec, h('div', { class: 'none' }, h('p', { class: 'muted' }, 'No open pull requests.')));
      return sec;
    }
    // Pull requests from the current branch first.
    const list = [...S.pulls].sort((a, b) => (b.head === S.currentBranch) - (a.head === S.currentBranch));
    for (const p of list) add(sec, prCard(p));
    return sec;
  }

  const FIX_LABEL = { rebase: '↻ Update Branch (Rebase)', push: '⇡ Push', refresh: 'Check Again', open: 'Open in Gitea ↗' };

  function fixButton(p, b) {
    const label = FIX_LABEL[b.fix];
    if (!label) return null;
    const run = {
      rebase: () => act('rebase', { number: p.number }),
      push: () => act('push', { branch: p.head }),
      refresh: () => send('refresh'),
      open: () => send('open', { url: p.url }),
    }[b.fix];
    return btn(label, run, { cls: 'small-btn', disabled: busy && b.fix !== 'open' });
  }

  function prCard(p) {
    const o = prOpts[p.number] || (prOpts[p.number] = { style: S.defaultStyle, del: S.defaultDelete, delLocal: S.defaultDelete });
    const hasLocalCopy = S.branches.some((b) => b.name === p.head && b.local);
    const blocked = p.blockers.length > 0;
    const chips = [];
    if (p.draft) chips.push(h('span', { class: 'badge warn' }, 'Draft'));
    if (p.checks === 'success') chips.push(h('span', { class: 'badge ok' }, '✓ Checks passed'));
    if (!blocked) chips.push(h('span', { class: 'badge ok' }, '✓ Ready to merge'));

    return h('div', { class: 'pr' + (p.head === S.currentBranch ? ' mine' : '') + (blocked ? ' blocked' : ''), id: `pr-${p.number}` },
      h('div', { class: 'pr-head' },
        h('div', { class: 'pr-title' }, link(`#${p.number} ${p.title}`, p.url)),
        h('div', { class: 'pr-tools' },
          S.hasLocal ? btn('±', () => send('viewChanges', { head: p.head, base: p.base }), { cls: 'icon', title: 'View changes in VS Code' }) : null,
          btn('↗', () => send('open', { url: p.url }), { cls: 'icon', title: 'Open in Gitea' }),
          btn('⧉', () => send('copy', { url: p.url }), { cls: 'icon', title: 'Copy link' }))),
      h('div', { class: 'muted small' }, h('code', {}, p.head), ' → ', h('code', {}, p.base), p.author ? ` · ${p.author}` : '',
        p.head === S.currentBranch ? ' · from your branch' : ''),
      chips.length ? h('div', { class: 'chips' }, chips) : null,
      blocked
        ? h('ul', { class: 'blockers' }, p.blockers.map((b) =>
          h('li', {}, h('span', {}, '⚠ ', b.text), fixButton(p, b))))
        : null,
      S.mergeStyles.length
        ? h('div', { class: 'merge-row' },
          h('select', { title: 'Merge style', disabled: blocked, onchange: (e) => { o.style = e.target.value; } },
            S.mergeStyles.map((s) => h('option', { value: s.id, selected: s.id === o.style }, s.label))),
          h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: o.del, disabled: blocked, onchange: (e) => { o.del = o.delLocal = e.target.checked; render(); } }),
            ' delete branch'),
          hasLocalCopy
            ? h('label', { class: 'check', title: 'After merging, switch to the base branch and delete your local copy too (only if it holds nothing else)' },
              h('input', { type: 'checkbox', checked: o.del && o.delLocal, disabled: blocked || !o.del, onchange: (e) => { o.delLocal = e.target.checked; } }),
              ' and local')
            : null,
          btn('Merge', () => act('merge', { number: p.number, style: o.style, deleteBranch: o.del, deleteLocal: o.del && o.delLocal && hasLocalCopy }), {
            cls: 'primary',
            disabled: busy || blocked,
            title: blocked ? 'Fix the issues above first' : 'Merge after confirmation',
          }))
        : h('p', { class: 'muted small' }, 'All merge styles are disabled in the repository settings.'));
  }

  render();
  send('ready');
})();
