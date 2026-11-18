# claude-plugins

Plugins for [Claude Code](https://claude.com/claude-code), each in a folder of its own, with its own README.

| Plugin | What it does |
| --- | --- |
| [worktrees](worktrees) | A pane of the repository's git worktrees, for running several Claude sessions in parallel: each worktree's changes, conflicts, pull request and CI, dev server, and the sessions working in it with their prompt cache. |

## Install one

Clone the repository, then point Claude Code at the plugin's folder in `~/.claude/settings.json`:

```json
{
    "env": {
        "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/claude-plugins/worktrees"
    }
}
```

Each plugin's README says what it needs and how to configure it.

## Licence

MIT: free to use, change and share, at your own risk. See [`LICENSE`](LICENSE).
