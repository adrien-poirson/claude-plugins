# worktrees

A Claude Code mod that adds a **Worktrees** pane: every git worktree of the repository you're in, side by side, for working on several branches at once with several Claude sessions. Open it with `/worktrees`.

## What it shows

For each worktree:

-   its branch, when it last changed and its size on disk;
-   the files changed, the commits ahead of the base branch and behind it;
-   whether its commits would **conflict** with the base branch, or with another worktree's, checked in memory with `git merge-tree` (nothing is written), and which worktrees **touch the same files** before they conflict;
-   its pull request (open, draft, merged, closed) and its latest CI run, with buttons to mark a draft ready, stop a run or retry the failed jobs;
-   the Claude sessions working in it, working or idle, with a dot for their **prompt cache**: the time left before it lapses (1h down to 0m), green, amber under 15 minutes, red under 5, hollow once lapsed. Pointing at it shows each session's countdown, context size and model. In the desktop app, **Open** jumps to that session;
-   with a dev server configured, its port, whether a server runs on it (from that folder), and buttons to start it, stop it and open it in the browser.

At the top: the shared services you configured (a database, emulators) and whether they run, how many CI runs are queued across the repository, and how much disk the worktrees take.

## What it does

-   **Pull the base branch in** (↓ and the number of commits) where nothing conflicts: a local merge, never a rebase, nothing pushed.
-   Where it conflicts, either **merge it in your editor** (the merge is started and left on its conflicts, the worktree opened with each conflicting file) or, as a separate choice, **have a Claude agent resolve it**, merge and check it, without pushing.
-   **Create a worktree** from the base branch, named after an issue number (its title becomes the branch name) or the words you type. Files listed in `.worktreeinclude` at the repository root (plain paths, one per line: local settings, secrets git ignores) are copied in from the main checkout, and the paths in `link` (such as `node_modules`) are linked to the main checkout's.
-   **Notice when a linked folder stops fitting**: a worktree that changes its packages still runs the main checkout's `node_modules`. The tile says so, and **Install its own** replaces the link with the worktree's own install (see [Linked folders](#linked-folders)).
-   **Remove** a worktree (its branch is kept), or all those whose pull request is merged, after asking.
-   **Tidy up on its own**: a worktree with nothing in it (no change, no commit of its own, no open pull request, no server, no session) for three days is archived, its folder removed and its branch kept, so `git worktree add` brings it back. One whose pull request was merged more than a day ago, with nothing uncommitted and nobody in it, goes too.
-   **Filter** the list to the worktrees active today, this week, or since a date.

Every Claude session that has the mod writes a small report (its folder, the start of its first prompt, busy or idle, and its last request's time and token counts) to `~/.claude/worktrees-pane/sessions`, which any session's pane reads. Servers are left running on their own, with their logs in `~/.claude/worktrees-pane/logs`.

## Install

Clone the repository and tell Claude Code to load this folder, in `~/.claude/settings.json`:

```bash
git clone https://github.com/adrien-poirson/claude-plugins.git ~/claude-plugins
```

```json
{
    "env": {
        "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/claude-plugins/worktrees"
    }
}
```

Then start a new session in a git repository and type `/worktrees`.

## Requirements

-   macOS or Linux;
-   `git` 2.38 or later (for `git merge-tree --write-tree`);
-   the GitHub CLI, `gh`, signed in, for pull requests, CI and issue titles. Without it, the rest still works;
-   `lsof`, to see which ports are served and from which folder;
-   on Linux, `xdg-open` for the browser buttons.

## Configure it for a repository

Without any config, the pane shows the worktrees, their git status, pull requests and sessions, compares them with the remote's default branch, and has no server buttons.

To tell it more, add `.claude/worktrees.json` at the root of the repository's **main checkout** (the worktrees read it from there, so it can stay untracked). Every key is optional:

```json
{
    "baseBranch": "develop",
    "branchName": { "fromIssue": "{issue}-{slug}", "fromName": "{slug}" },
    "worktreesDir": ".claude/worktrees",
    "server": {
        "start": "npm run dev -- --port {port}",
        "stop": "npm run stop",
        "url": "http://localhost:{port}",
        "mainPort": 3000,
        "portRange": [8100, 8199]
    },
    "services": [
        { "name": "Postgres", "port": 5432, "start": "docker compose up -d db", "stop": "docker compose stop db" }
    ],
    "actions": [{ "name": "iPad", "run": "./scripts/ipad.sh" }],
    "link": [{ "path": "node_modules", "dependsOn": ["package.json", "package-lock.json"], "install": "npm ci" }],
    "checks": ["npm run typecheck", "npm test"],
    "editor": "cursor",
    "editorName": "Cursor"
}
```

| Key | Default | What it is |
| --- | --- | --- |
| `baseBranch` | the remote's default branch (`origin/HEAD`), else the main checkout's branch | The branch work merges into: what worktrees are compared with, pulled from and created from. `origin/<baseBranch>` is used where it exists, else the local branch. |
| `branchName` | `{ "fromIssue": "{issue}-{slug}", "fromName": "{slug}" }` | How a new worktree's branch is named. `{issue}` is the issue number, `{slug}` the issue's title (or the words typed) in lower case with dashes, at most six words. Either template may be given alone, e.g. `{ "fromName": "feature/{slug}" }`. |
| `worktreesDir` | `.claude/worktrees` | Where new worktrees go, inside the main checkout. |
| `server` | none: no ports, no server buttons | A dev server per worktree. Its commands run in the worktree's folder through your login shell, with `{port}` replaced by the worktree's port, also in `$PORT`. |
| `server.start` | required within `server` | Starts the server, left running in the background with its output in a log. |
| `server.stop` | `SIGTERM` to the process on the port | Stops it. |
| `server.url` | `http://localhost:{port}` | What the open button opens. |
| `server.mainPort` | none: the main checkout picks a port like a worktree | The main checkout's own port. |
| `server.portRange` | `[8100, 8199]` | Each worktree takes the first port in the range that no other worktree holds and nothing listens on, when it is created or first started, and keeps it in an untracked `.dev-port` file (added to `.git/info/exclude`), so its URL never changes. |
| `services` | `[]` | Processes every worktree shares, each `{ "name", "port" }`, shown at the top with whether something listens on the port and from which folder. With `"start"` (run from the main checkout, in the background) it gets a start button; `"stop"` replaces sending `SIGTERM`. |
| `actions` | `[]` | Commands of your own, each `{ "name", "run" }`, as a button on every worktree (build the app and put it on a device, say). Run in the worktree's folder through your login shell, for ten minutes at most, with the output in a log; the pane says when it is done, or how it failed. |
| `link` | `[]` | Paths symlinked from the main checkout into each new worktree, such as `node_modules`, so it needs no install of its own. Each is a path, or `{ "path", "dependsOn", "install" }`: see [Linked folders](#linked-folders). |
| `checks` | none: the agent looks for the project's own checks | What the Claude agent resolving a conflict runs to check its merge: a list of commands, or one sentence of instructions. |
| `editor` | VS Code: its app's `code` on macOS, else `code` on the PATH | The command that opens a folder (and files) in your editor, run through your login shell. |
| `editorName` | `VS Code` | The editor's name, on its buttons. |

A key with a wrong value keeps its default, and the pane says which at the top; the other keys still apply.

## Linked folders

Linking `node_modules` from the main checkout saves an install, and a gigabyte or so, per worktree. Most branches don't touch their dependencies, so that's what you want. But every linked worktree then shares one folder:

-   adding or upgrading a package in a worktree (`npm install foo` there) changes that worktree's `package.json` and lockfile, but installs into the main checkout's `node_modules`, under every other worktree too;
-   when a dependency change reaches the main checkout and you install there, every older worktree runs the new versions, whatever its own lockfile says.

So a branch that changes its packages needs its own `node_modules`. Give the link the files it depends on, and how to install:

```json
{
    "link": [{ "path": "node_modules", "dependsOn": ["package.json", "yarn.lock"], "install": "yarn install" }]
}
```

-   `dependsOn`: files compared with the main checkout's on every refresh. While the worktree's `path` is still a link and any of them differs, its tile warns: *Its package.json, yarn.lock differ from the main checkout's, but node_modules is the main checkout's*.
-   `install`: with it, the warning has an **Install its own node_modules** button. It removes the link (only the link: never the main checkout's folder) and runs the command in the worktree, through your login shell. The worktree then has its own copy, and the warning goes away.

To do it by hand, in the worktree:

```bash
rm node_modules && yarn install
```

`rm` without `-r` removes the link and refuses a real folder, so it can't touch the main checkout's.

A plain path (`"link": ["node_modules"]`) is linked the same way, with no check.

## Tests

```bash
claude plugin test .
```

## Licence

MIT: free to use, change and share, at your own risk. See [`LICENSE`](LICENSE).
