# Teapot

Teapot is a VS Code sidebar and editor tab for Gitea. Browse branches, commits and diffs like in Fork,
fetch, pull, push and stash, and create and merge pull requests safely, without digging through the
Gitea web UI.

## Install

```
code --install-extension teapot-0.1.0.vsix
```

Or in VS Code: Extensions → "…" → Install from VSIX… The `.vsix` file is attached to the GitHub release.

## First run

1. Click the **Teapot** icon in the activity bar. The **Teapot** tab opens next to your editors.
2. Click **Set Server URL** and enter your Gitea URL, for example `https://gitea.example.com`.
   Any link from your Gitea works: the extra path is trimmed.
3. Click **Open Token Page**, create a token with **repository: Read and Write** and **user: Read**.
4. Click **Paste Token**. The token is kept in VS Code's encrypted secret storage.

The URL can be changed later with **Teapot: Set Server URL** or the `giteaPr.url` user setting.

## The menu

The **Teapot** tab is where you work. It opens automatically with the Teapot sidebar (turn this off with
`giteaPr.openOnShow`) and has three tabs:

- **Branches & Commits** (the main screen, laid out like Fork):
  - The toolbar starts with your **current branch** and where it pushes, then **Fetch**, **Pull**, **Push**,
    **Stash**, **Stashes** and **New Branch**.
  - On the left: **Local Changes**, the default branch and your local branches. Branches of other people stay
    hidden: type part of a name in the search field to find one on the server. Double-click a branch to switch
    to it. Uncommitted work comes along, staged files stay staged; if a file clashes, Teapot moves the work
    through a stash and tells you, and nothing is lost.
  - **Local Changes**: Staged and Unstaged files. Click a file for the diff, double-click (or ＋/−) to stage
    or unstage it, **UDV** opens it in Universal Diff Viewer when that extension is installed. Write a message
    and **Commit** the staged files (Ctrl+Enter). On the default branch Teapot first offers a new branch.
  - In the middle: the latest commits of the selected branch; on the right: the selected commit and its files.
  - **Push** sends the branch to the server under the same name (created there on the first push, never
    forced) and then offers to create a pull request.
  - Without a local clone, commits and files come from Gitea. **Locate Clone…** points Teapot to a clone you
    already have (remembered per repository), **Clone…** downloads one.
- **Pull Requests**: open pull requests with merge controls and safeguards.
- **New PR**: the new pull request form. The *From* and *Into* fields are searchable: click or start
  typing, move with ↑↓ and press Enter. *Into* lists only branches that are on the server.

The sidebar is small on purpose:

- **Repository**: *Open Teapot* (with the number of open pull requests), the repository (click to switch),
  your current branch and the signed-in account.
- **Stashes**: your stashes. Hover to apply, pop or delete one; click it to see its files.
- **Changes**: appears after **Compare**: the files a branch changes since it left its base branch.

The "…" button on the tab has the rarely needed things: copy link, back to the folder's repository, another
clone folder, access token, server and sign-out.

## Merge safeguards

A pull request cannot be merged from Teapot while:

- its branch is behind the base branch (update it with **Update Branch (Rebase)** first);
- it has conflicts;
- it is a draft (WIP);
- its checks (CI) failed or are still running;
- your local branch has commits that are not pushed.

Each reason is shown next to the pull request with a button that fixes it. The state is checked again
on the server right before merging. Merging, deleting the branch and rebasing on the server (which
rewrites the branch) always ask for confirmation first. Teapot never force-pushes.

More safeguards:

- **Delete branch → and local** deletes your local copy after the merge only if its last commit is exactly
  the one that was merged; otherwise the branch is kept and Teapot tells you why. A branch with uncommitted
  changes is never deleted.
- Teapot does not switch branches over uncommitted changes without asking, and refuses while there are
  unresolved merge conflicts.
- New branch names are checked against git's rules, and an existing name is rejected.
- Checkout and Pull ask first when there are uncommitted changes (stash them, take them along, or cancel).
- Deleting a stash asks for confirmation. Teapot never runs a hard reset or a forced push.

## Security

- The token is stored only in VS Code secret storage, per server, and is sent only to that server.
  Requests do not follow redirects, so the token cannot leak to another host.
- `giteaPr.url` is read from user settings only: a workspace cannot point Teapot at another server.
  Teapot is disabled in untrusted workspaces.
- Plain `http://` URLs (other than localhost) require explicit confirmation, because the token would
  be sent unencrypted.
- The tab uses a strict Content Security Policy with a script nonce and renders server data as text
  only. Only links to the configured Gitea server are opened.
- **Teapot: Sign Out** deletes the stored token.

## Rebuild after changes

Only Python 3 is needed, no npm:

```
python build_vsix.py
```
