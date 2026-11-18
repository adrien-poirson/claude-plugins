import type { Config } from '../hooks/config';

// A worktree of the repository, as the pane shows it.
export type Worktree = {
    path: string;
    branch: string;
    isMain: boolean;
    // The dev server's port: the config's mainPort for the main checkout,
    // else its `.dev-port`, or undefined until one is picked (or with no
    // server configured).
    port?: number;
    // The process listening on that port, and whether it runs from here.
    serverPid?: number;
    isServing: boolean;
    isPortTakenElsewhere: boolean;
    changed: number;
    ahead: number;
    lastCommit: string;
    lastCommitWhen: string;
    // When it was made, for a worktree (not the main checkout).
    createdAt?: number;
    // When its last commit was made.
    lastCommitAt: number;
    // Commits on the base branch it doesn't have yet.
    behind: number;
    // The files it changes from the base branch: its commits and what
    // isn't committed.
    touched: string[];
    // The files its commits would conflict on, merged into the base branch
    // now.
    conflictsWithBase: string[];
    // The config's links that no longer fit it: still the main checkout's,
    // while the files they depend on differ (see Link in config.ts).
    staleLinks?: { path: string; files: string[] }[];
};

// Two worktrees changing the same files: whether their commits would
// conflict merged together, or only touch the same files so far.
export type Overlap = {
    a: string;
    b: string;
    files: string[];
    conflicts: string[];
};

// A branch's latest CI run.
export type CiRun = {
    id: number;
    status: string;
    conclusion: string;
    url: string;
    startedAt: number;
};

export type Ci = {
    byBranch: Record<string, CiRun>;
    // Runs queued or running across the repository: the one CI line.
    inLine: number;
};

// A shared service from the config, and whether something listens on its
// port, from which folder.
export type ServiceStatus = {
    name: string;
    port: number;
    canStart: boolean;
    isRunning: boolean;
    pid?: number;
    folder?: string;
};

export type Overview = {
    repo?: string;
    // The base branch's name, as the pane says it.
    base: string;
    // What the worktrees are compared with: origin/<base>, <base>, or HEAD.
    baseRef?: string;
    worktrees: Worktree[];
    overlaps: Overlap[];
    services: ServiceStatus[];
    // The config as read from the main checkout, with its defaults.
    config?: Config;
    refreshedAt?: number;
    error?: string;
};

export type PullRequest = {
    number: number;
    state: 'OPEN' | 'MERGED' | 'CLOSED';
    url: string;
    checks: 'passing' | 'failing' | 'pending' | 'none';
    isDraft: boolean;
    // When it was merged, if it was.
    mergedAt?: number;
};

// A session's prompt cache, as its last model request left it: the cache
// lapses `ttlMs` after `at`, when the next message writes the whole context
// again.
export type CacheReading = {
    // When the last request of the main thread was sent.
    at: number;
    // 1 hour on a subscription, 5 minutes on an API key (inferred).
    ttlMs: number;
    model: string;
    // The prompt the next request sends again, in tokens.
    context: number;
    // What the last request read from the cache and wrote to it.
    read: number;
    written: number;
};

// A Claude session with this mod, as it reports itself.
export type Presence = {
    // Its prompt cache, once it has made a request.
    cache?: CacheReading;
    id: string;
    cwd: string;
    label: string;
    isWorking: boolean;
    updatedAt: number;
    // The desktop app's id for it (CLAUDE_CODE_HOST_SESSION_ID), if any.
    hostId?: string;
};

declare module 'claude-code' {
    interface PluginState {
        worktrees: {
            overview: Shaped<Overview>;
            prs: Shaped<Record<string, PullRequest>>;
            ci: Shaped<Ci>;
            sessions: Shaped<Presence[]>;
            note: string;
            isConfirmingRemove: boolean;
            busy: string[];
            since: string;
            removing: string;
            resolving: Shaped<Record<string, string>>;
            sizes: Shaped<Record<string, number>>;
        };
    }
}
