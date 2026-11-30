import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';

import type {
    CacheReading,
    Ci,
    CiRun,
    Overlap,
    Overview,
    Presence,
    PullRequest,
    ServiceStatus,
    Worktree,
} from '../types';
import {
    branchFor,
    checkStep,
    CONFIG_FILE,
    defaults,
    firstFreePort,
    parseConfig,
    slug,
    withPort,
} from './config';
import type { Action, Config, Link, Service } from './config';

// A pane of the repository's git worktrees, for working on several
// branches at once, with several Claude sessions: each worktree's dev
// server (its own port, kept in its `.dev-port`), its changes, its pull
// request and the sessions working in it, with the actions that go with
// them. What is particular to a repository (its base branch, its dev
// server, its shared services) comes from its config (see config.ts).
// Every session that has this mod reports where it works and whether it
// is busy, in a small file per session, so any session's pane shows them
// all.

type $ = EngineInterface;

const PANE = 'worktrees';
// Where a worktree keeps the port it picked, untracked.
const PORT_FILE = '.dev-port';
// How often the pane reads the worktrees and the servers again, how often
// it asks GitHub (slower: each is a network call), and how often each
// session says it is still there. A session silent for longer than
// PRESENCE_STALE has ended without saying so.
const REFRESH_MS = 15_000;
const PR_REFRESH_MS = 120_000;
const HEARTBEAT_MS = 60_000;
const PRESENCE_STALE = 5 * 60_000;

const overview = atom(
    { plugin: 'worktrees', key: 'overview' } as const,
    { base: '', worktrees: [], overlaps: [], services: [] },
    { shape: 'overview-5' }
);
const prs = atom({ plugin: 'worktrees', key: 'prs' } as const, {}, {
    shape: 'prs-3',
});
const ci = atom(
    { plugin: 'worktrees', key: 'ci' } as const,
    { byBranch: {}, inLine: 0 },
    { shape: 'ci-1' }
);
const sessions = atom({ plugin: 'worktrees', key: 'sessions' } as const, [], {
    shape: 'sessions-1',
});
const note = atom({ plugin: 'worktrees', key: 'note' } as const, '');
const isConfirmingRemove = atom(
    { plugin: 'worktrees', key: 'isConfirmingRemove' } as const,
    false
);
const busy = atom({ plugin: 'worktrees', key: 'busy' } as const, []);
// The time filter: which worktrees show (see SINCE), kept across sessions.
const since = atom({ plugin: 'worktrees', key: 'since' } as const, 'all');
// Each worktree's size on disk, in kilobytes: read apart from the rest,
// as it takes a couple of seconds (see SIZE_MS).
const sizes = atom({ plugin: 'worktrees', key: 'sizes' } as const, {}, {
    shape: 'sizes-1',
});
const SIZE_MS = 10 * 60_000;

// The worktrees a Claude agent is updating from the base branch, by path, with the
// agent's id: its turn.complete says it is done.
const resolving = atom({ plugin: 'worktrees', key: 'resolving' } as const, {}, {
    shape: 'resolving-1',
});

// The worktree whose x was pressed, asking before it goes.
const removing = atom({ plugin: 'worktrees', key: 'removing' } as const, '');

const DAY = 24 * 60 * 60_000;
const SINCE = [
    { value: 'all', label: 'All worktrees' },
    { value: 'today', label: 'Active today' },
    { value: '3', label: 'Active in the last 3 days' },
    { value: '7', label: 'Active in the last week' },
    { value: '30', label: 'Active in the last month' },
    { value: 'date', label: 'Active since a date' },
];

// The time a filter starts from; undefined shows them all. A date is
// written 'date:YYYY-MM-DD', and 'date' alone is one not given yet.
const sinceTime = (filter: string, now: number) => {
    if (filter === 'today') {
        const midnight = new Date(now);
        midnight.setHours(0, 0, 0, 0);
        return midnight.getTime();
    }
    if (/^\d+$/.test(filter)) return now - Number(filter) * DAY;
    if (filter.startsWith('date:')) {
        const [year, month, day] = filter.slice(5).split('-').map(Number);
        const at = new Date(year ?? 0, (month ?? 1) - 1, day ?? 1).getTime();
        return Number.isNaN(at) ? undefined : at;
    }
    return undefined;
};

const setSince = async ($: $, filter: string) => {
    await update($, since, () => filter);
    await $.store.set('since', filter);
};

// Quoted for the shell.
const q = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const run = async ($: $, argv: string[], cwd?: string, timeoutMs = 30_000) => {
    try {
        return await $.process.run(argv, { cwd, timeoutMs });
    } catch (error) {
        return { exitCode: -1, stdout: '', stderr: String(error) };
    }
};

// Through the person's login shell, for what needs their own PATH: tools
// a version manager (nvm, asdf, mise) puts there, which a bare process
// doesn't see.
let loginShell: string | undefined;
const shell = async ($: $, script: string, cwd?: string, timeoutMs = 120_000) => {
    loginShell ??= (await $.env.get('SHELL')) || '/bin/sh';
    return run($, [loginShell, '-lic', script], cwd, timeoutMs);
};

const git = async ($: $, cwd: string, ...args: string[]) =>
    (await run($, ['git', '-C', cwd, ...args])).stdout.trim();

// Where this machine keeps the sessions' reports and the servers' logs.
let home: string | undefined;
const stateDir = async ($: $) => {
    home ??= (await $.env.get('HOME')) ?? '/tmp';
    return `${home}/.claude/worktrees-pane`;
};

// macOS or not: what opens a URL, and how a file's birth time is read.
let isMac: boolean | undefined;
const onMac = async ($: $) => {
    isMac ??= (await run($, ['uname', '-s'])).stdout.trim() === 'Darwin';
    return isMac;
};

const openUrl = async ($: $, url: string) => run($, [(await onMac($)) ? 'open' : 'xdg-open', url]);

const exists = ($: $, path: string) =>
    $.fs
        .stat(path)
        .then(() => true)
        .catch(() => false);

// The repository's config, from its main checkout: worktrees share it, and
// one left untracked there still applies to them all.
const readConfig = async ($: $, main: string) => {
    const text = await $.fs.read(`${main}/${CONFIG_FILE}`).catch(() => undefined);
    return parseConfig(text);
};

// The config the pane last read, or the defaults before it has.
const configOf = (shown: Overview): Config => shown.config ?? defaults();

// The base branch, as the config gives it or the remote's default branch,
// and the ref to compare with: the remote's copy where there is one.
const baseOf = async ($: $, main: string, config: Config) => {
    let branch = config.baseBranch;
    if (!branch) {
        const remoteHead = await git($, main, 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD');
        branch = remoteHead.replace(/^origin\//, '') || (await git($, main, 'branch', '--show-current'));
    }
    if (!branch) return { branch: 'its branch', ref: 'HEAD', hasRemote: false };
    if (await git($, main, 'rev-parse', '--verify', '-q', `origin/${branch}`)) {
        return { branch, ref: `origin/${branch}`, hasRemote: true };
    }
    if (await git($, main, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)) {
        return { branch, ref: branch, hasRemote: false };
    }
    return { branch: 'its branch', ref: 'HEAD', hasRemote: false };
};

// The base branch brought up to date from the remote, where it has one.
const fetchBase = async ($: $, cwd: string, base: string) => {
    if (await git($, cwd, 'rev-parse', '--verify', '-q', `origin/${base}`)) {
        await run($, ['git', '-C', cwd, 'fetch', '-q', 'origin', base], undefined, 60_000);
        return `origin/${base}`;
    }
    return base;
};

// The ports something listens on, and the folder each listener runs from.
const listeners = async ($: $) => {
    const found = await run($, ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']);
    const pidOf = new Map<number, number>();
    let pid = 0;
    for (const line of found.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        if (line.startsWith('n')) {
            const port = Number(line.slice(line.lastIndexOf(':') + 1));
            if (port && !pidOf.has(port)) pidOf.set(port, pid);
        }
    }
    const pids = [...new Set(pidOf.values())];
    const folderOf = new Map<number, string>();
    if (pids.length > 0) {
        const cwds = await run($, [
            'lsof',
            '-a',
            '-d',
            'cwd',
            '-Fn',
            '-p',
            pids.join(','),
        ]);
        for (const line of cwds.stdout.split('\n')) {
            if (line.startsWith('p')) pid = Number(line.slice(1));
            if (line.startsWith('n')) folderOf.set(pid, line.slice(1));
        }
    }
    return { pidOf, folderOf };
};

const isUnder = (folder: string | undefined, root: string) =>
    folder !== undefined && (folder === root || folder.startsWith(root + '/'));

const lines = (text: string) => text.split('\n').filter(Boolean);

// merge-tree --name-only: exit 1 on a conflict, the tree's id on the first
// line, the conflicted files after it.
const conflictsOf = (merged: { exitCode: number; stdout: string }) =>
    merged.exitCode === 1 ? lines(merged.stdout).slice(1) : [];

// The worktrees that change the same files, each pair once, and whether
// their commits conflict with each other. What isn't committed yet counts
// for the overlap, the early warning, though git can only try the merge
// on commits.
const overlapsOf = async ($: $, worktrees: Worktree[]) => {
    const found: Overlap[] = [];
    for (const [index, a] of worktrees.entries()) {
        for (const b of worktrees.slice(index + 1)) {
            const shared = new Set(b.touched);
            const files = a.touched.filter((file) => shared.has(file));
            if (files.length === 0) continue;
            const both = a.ahead > 0 && b.ahead > 0;
            const merged = both
                ? await run($, ['git', '-C', a.path, 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', b.branch])
                : undefined;
            found.push({
                a: a.branch,
                b: b.branch,
                files,
                conflicts: merged ? conflictsOf(merged) : [],
            });
        }
    }
    return found;
};

// The worktrees of the repository the session works in, each read from git
// and its dev server from the ports.
const readOverview = async ($: $): Promise<Overview> => {
    const root = await $.session.root();
    const top = await git($, root, 'rev-parse', '--show-toplevel');
    if (!top) {
        return {
            base: '',
            worktrees: [],
            overlaps: [],
            services: [],
            error: 'This session is not in a git repository.',
        };
    }
    const list = await git($, top, 'worktree', 'list', '--porcelain');
    const entries: { path: string; branch: string }[] = [];
    for (const block of list.split('\n\n')) {
        const path = /^worktree (.+)$/m.exec(block)?.[1];
        if (!path || /^prunable/m.test(block)) continue;
        const branch =
            /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? '(detached)';
        entries.push({ path, branch });
    }
    const main = entries[0]?.path ?? top;
    const { config, problems } = await readConfig($, main);
    const { branch: baseName, ref: base } = await baseOf($, main, config);
    const { pidOf, folderOf } = await listeners($);
    const mac = await onMac($);

    const worktrees = await Promise.all(
        entries.map(async ({ path, branch }): Promise<Worktree> => {
            const isMain = path === main;
            // A port only means something with a server to run on it.
            const port = config.server
                ? isMain && config.server.mainPort
                    ? config.server.mainPort
                    : await keptPort($, path)
                : undefined;
            const pid = port ? pidOf.get(port) : undefined;
            const isServing = pid !== undefined && isUnder(folderOf.get(pid), path);
            const [status, ahead, last, born, committed, merged, behind] = await Promise.all([
                git($, path, 'status', '--porcelain'),
                git($, path, 'rev-list', '--count', `${base}..HEAD`),
                git($, path, 'log', '-1', '--format=%s%x00%cr%x00%ct'),
                // When it was made: its .git file is written then, once.
                isMain
                    ? Promise.resolve(undefined)
                    : run($, mac ? ['stat', '-f', '%B', `${path}/.git`] : ['stat', '-c', '%W', `${path}/.git`]),
                git($, path, 'diff', '--name-only', `${base}...HEAD`),
                // Its commits merged into the base as it is now, in memory:
                // git writes nothing and touches no checkout (merge-tree).
                run($, ['git', '-C', path, 'merge-tree', '--write-tree', '--name-only', '--no-messages', base, 'HEAD']),
                git($, path, 'rev-list', '--count', `HEAD..${base}`),
            ]);
            const uncommitted = status
                ? status.split('\n').map((line) => line.slice(3).split(' -> ').pop() ?? '')
                : [];
            const touched = [...new Set([...lines(committed), ...uncommitted])].filter(Boolean);
            const [lastCommit = '', lastCommitWhen = '', lastCommitAt = ''] = last.split('\0');
            return {
                path,
                branch,
                isMain,
                port,
                serverPid: isServing ? pid : undefined,
                isServing,
                isPortTakenElsewhere: pid !== undefined && !isServing,
                changed: status ? status.split('\n').length : 0,
                ahead: Number(ahead) || 0,
                lastCommit,
                lastCommitWhen,
                createdAt: born ? Number(born.stdout.trim()) * 1000 || undefined : undefined,
                touched,
                conflictsWithBase: conflictsOf(merged),
                lastCommitAt: Number(lastCommitAt) * 1000 || 0,
                behind: Number(behind) || 0,
                staleLinks: isMain ? [] : await staleLinksIn($, path, main, config.link),
            };
        })
    );

    const overlaps = await overlapsOf($, worktrees);
    const services = config.services.map((service): ServiceStatus => {
        const pid = pidOf.get(service.port);
        return {
            name: service.name,
            port: service.port,
            canStart: Boolean(service.start),
            isRunning: pid !== undefined,
            pid,
            folder: pid ? folderOf.get(pid) : undefined,
        };
    });
    return {
        repo: main,
        base: baseName,
        baseRef: base,
        worktrees,
        overlaps,
        services,
        config,
        error: problems.length > 0 ? problems.join(' ') : undefined,
        refreshedAt: await $.clock.now(),
    };
};

// The links of a worktree that no longer fit it: still a link to the main
// checkout's copy, while the files it depends on differ from the main
// checkout's (its packages changed, say). cmp, not a read: a lockfile can be
// large, and only whether it differs matters.
const staleLinksIn = async ($: $, path: string, main: string, links: Link[]) => {
    const stale: { path: string; files: string[] }[] = [];
    for (const link of links) {
        if (link.dependsOn.length === 0) continue;
        const isLinked = (await run($, ['test', '-L', `${path}/${link.path}`])).exitCode === 0;
        if (!isLinked) continue;
        const files: string[] = [];
        for (const file of link.dependsOn) {
            // 0 the same, 1 different, 2 one of them missing: different only
            // when one side has it.
            const compared = await run($, ['cmp', '-s', `${main}/${file}`, `${path}/${file}`]);
            if (compared.exitCode === 1) files.push(file);
            if (compared.exitCode === 2 && (await exists($, `${main}/${file}`)) !== (await exists($, `${path}/${file}`))) {
                files.push(file);
            }
        }
        if (files.length > 0) stale.push({ path: link.path, files });
    }
    return stale;
};

// The port a checkout keeps in its `.dev-port`, if it has picked one.
const keptPort = async ($: $, path: string) => {
    const kept = await $.fs.read(`${path}/${PORT_FILE}`).catch(() => '');
    return Number(kept.trim()) || undefined;
};

// The port a checkout keeps, or the first free one in the range, picked
// now and kept: neither another worktree's nor one something listens on.
// `.dev-port` is added to the repository's own exclude list, so it never
// shows as a change, whatever its .gitignore says.
const pickPort = async ($: $, path: string, config: Config) => {
    const server = config.server;
    if (!server) return undefined;
    const main = (await read($, overview)).repo ?? path;
    if (path === main && server.mainPort) return server.mainPort;
    const kept = await keptPort($, path);
    if (kept) return kept;
    const list = await git($, path, 'worktree', 'list', '--porcelain');
    const held = new Set<number>();
    for (const line of lines(list)) {
        if (!line.startsWith('worktree ')) continue;
        const port = await keptPort($, line.slice('worktree '.length));
        if (port) held.add(port);
    }
    if (server.mainPort) held.add(server.mainPort);
    const { pidOf } = await listeners($);
    const port = firstFreePort(server.portRange, (one) => held.has(one) || pidOf.has(one));
    if (!port) return undefined;
    await $.fs.write(`${path}/${PORT_FILE}`, `${port}\n`);
    const common = await git($, path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (common) {
        const exclude = `${common}/info/exclude`;
        const listed = await $.fs.read(exclude).catch(() => '');
        if (!lines(listed).some((line) => line.trim() === `/${PORT_FILE}` || line.trim() === PORT_FILE)) {
            await $.fs.write(exclude, `${listed}${listed && !listed.endsWith('\n') ? '\n' : ''}${PORT_FILE}\n`);
        }
    }
    return port;
};

const readPullRequests = async ($: $, repo: string) => {
    const found = await run(
        $,
        [
            'gh',
            'pr',
            'list',
            '--state',
            'all',
            '--limit',
            '60',
            '--json',
            'number,headRefName,state,url,statusCheckRollup,isDraft,mergedAt',
        ],
        repo
    );
    if (found.exitCode !== 0) return undefined;
    const byBranch: Record<string, PullRequest> = {};
    type Check = { conclusion?: string; state?: string; status?: string };
    const list = JSON.parse(found.stdout) as {
        number: number;
        headRefName: string;
        state: PullRequest['state'];
        url: string;
        statusCheckRollup: Check[];
        isDraft: boolean;
        mergedAt: string | null;
    }[];
    // Newest first: a branch's latest pull request wins.
    for (const pr of list) {
        if (byBranch[pr.headRefName]) continue;
        const results = pr.statusCheckRollup.map(
            (check) => check.conclusion || check.state || check.status || ''
        );
        const checks: PullRequest['checks'] =
            results.length === 0
                ? 'none'
                : results.some((r) => /FAIL|ERROR|CANCEL|TIMED_OUT/.test(r))
                  ? 'failing'
                  : results.every((r) => /SUCCESS|NEUTRAL|SKIPPED/.test(r))
                    ? 'passing'
                    : 'pending';
        byBranch[pr.headRefName] = {
            number: pr.number,
            state: pr.state,
            url: pr.url,
            checks,
            isDraft: pr.isDraft,
            mergedAt: pr.mergedAt ? Date.parse(pr.mergedAt) : undefined,
        };
    }
    return byBranch;
};

// Each branch's latest CI run, and how many runs are in the line. One call
// for the whole repository, every couple of minutes.
const readCi = async ($: $, repo: string): Promise<Ci | undefined> => {
    const found = await run(
        $,
        ['gh', 'run', 'list', '--limit', '60', '--json', 'databaseId,headBranch,status,conclusion,url,startedAt,event'],
        repo
    );
    if (found.exitCode !== 0) return undefined;
    const list = JSON.parse(found.stdout) as {
        databaseId: number;
        headBranch: string;
        status: string;
        conclusion: string;
        url: string;
        startedAt: string;
        event: string;
    }[];
    const byBranch: Record<string, CiRun> = {};
    for (const one of list) {
        // A run skipped (a workflow that only runs on pull requests, say)
        // says nothing: the branch's latest real run is the one that counts.
        if (one.conclusion === 'skipped' || byBranch[one.headBranch]) continue;
        byBranch[one.headBranch] = {
            id: one.databaseId,
            status: one.status,
            conclusion: one.conclusion,
            url: one.url,
            startedAt: Date.parse(one.startedAt) || 0,
        };
    }
    const inLine = list.filter((one) =>
        ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(one.status)
    ).length;
    return { byBranch, inLine };
};

const isRunning = (ciRun: CiRun) => ciRun.status !== 'completed';

const ciLabel = (ciRun: CiRun, now: number) => {
    if (ciRun.status === 'in_progress') {
        const minutes = Math.max(1, Math.round((now - ciRun.startedAt) / 60_000));
        return `CI running, ${minutes} min`;
    }
    if (isRunning(ciRun)) return 'CI waiting its turn';
    return `CI ${ciRun.conclusion === 'success' ? 'passed' : ciRun.conclusion.replace('_', ' ') || 'done'}`;
};

// A few files by name, the rest counted.
const listed = (files: string[]) =>
    files.length <= 3
        ? files.join(', ')
        : `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`;

const stopCi = async ($: $, repo: string, ciRun: CiRun) => {
    const stopped = await runGh($, repo, ["run", "cancel", String(ciRun.id)]);
    return stopped.exitCode === 0 ? 'CI run stopped.' : `Could not stop it: ${stopped.stderr.trim()}`;
};

// Only the jobs that failed, where there are any: the rest already passed.
const retryCi = async ($: $, repo: string, ciRun: CiRun) => {
    const args = ["run", "rerun", String(ciRun.id)];
    if (ciRun.conclusion === "failure") args.push('--failed');
    const again = await runGh($, repo, args);
    return again.exitCode === 0
        ? 'CI run queued again. It waits its turn in the line.'
        : `Could not retry it: ${again.stderr.trim()}`;
};

// Ready for review, which may run CI: refused while it conflicts with the
// base branch, as that run would only test what can't be merged.
const markReady = async ($: $, repo: string, pr: PullRequest, worktree: Worktree, base: string) => {
    if (worktree.conflictsWithBase.length > 0) {
        return `${worktree.branch} conflicts with ${base}: update it from ${base} first.`;
    }
    const ready = await runGh($, repo, ['pr', 'ready', String(pr.number)]);
    return ready.exitCode === 0
        ? `PR #${pr.number} is ready: CI runs it in its turn.`
        : `Could not mark it ready: ${ready.stderr.trim()}`;
};

const runGh = ($: $, repo: string, args: string[]) => run($, ['gh', ...args], repo);

// du counts a link as a link: a worktree whose node_modules is linked to
// the main checkout's (the config's `link`) costs only its own files.
const refreshSizes = async ($: $) => {
    const { worktrees } = await read($, overview);
    const found: Record<string, number> = {};
    for (const worktree of worktrees) {
        if (worktree.isMain) continue;
        const measured = await run($, ['du', '-sk', worktree.path], undefined, 120_000);
        const kb = Number(measured.stdout.split('\t')[0]);
        if (kb) found[worktree.path] = kb;
    }
    await update($, sizes, () => found);
};

const size = (kb: number) =>
    kb >= 1024 * 1024
        ? `${(kb / 1024 / 1024).toFixed(1)} GB`
        : `${Math.max(1, Math.round(kb / 1024))} MB`;

const readSessions = async ($: $) => {
    const dir = `${await stateDir($)}/sessions`;
    const now = await $.clock.now();
    const files = await $.fs.list(dir).catch(() => []);
    const found: Presence[] = [];
    for (const file of files) {
        if (!file.name.endsWith('.json')) continue;
        try {
            const presence = JSON.parse(
                await $.fs.read(`${dir}/${file.name}`)
            ) as Presence;
            if (now - presence.updatedAt < PRESENCE_STALE) found.push(presence);
        } catch {
            // A report half written, or gone meanwhile.
        }
    }
    return found;
};

const refresh = async ($: $) => {
    const shown = await readOverview($);
    const present = await readSessions($);
    await update($, overview, () => shown);
    await update($, sessions, () => present);
};

const refreshPullRequests = async ($: $) => {
    const { repo } = await read($, overview);
    if (!repo) return;
    const [found, runs] = await Promise.all([readPullRequests($, repo), readCi($, repo)]);
    if (found) await update($, prs, () => found);
    if (runs) await update($, ci, () => runs);
};

// This session's own report: where it works, whether it is busy, and its
// prompt cache.
let label = '';
let isWorking = false;
let cache: CacheReading | undefined;
const report = async ($: $) => {
    const dir = `${await stateDir($)}/sessions`;
    await run($, ['mkdir', '-p', dir]);
    const presence: Presence = {
        id: await $.session.id(),
        cwd: await $.session.root(),
        label,
        isWorking,
        cache,
        updatedAt: await $.clock.now(),
        // The desktop app's own id for it, which its claude:// link opens;
        // none in a terminal.
        hostId: await $.env.get('CLAUDE_CODE_HOST_SESSION_ID'),
    };
    await $.fs.write(`${dir}/${presence.id}.json`, JSON.stringify(presence));
};

// Runs an action on one worktree, marked busy meanwhile, then reads the
// worktrees again and says how it went. Started on a timer, not in the
// press that asks for it: a press has ten seconds, and starting a server
// or reading every worktree again can take longer.
const act = (
    $: $,
    path: string,
    action: () => Promise<string | undefined>
) => {
    $.clock.after(0, () => void acting($, path, action));
};

const acting = async (
    $: $,
    path: string,
    action: () => Promise<string | undefined>
) => {
    await update($, busy, (list) => [...list, path]);
    try {
        const said = await action();
        if (said !== undefined) await update($, note, () => said);
    } catch (error) {
        await update($, note, () => String(error));
    } finally {
        await update($, busy, (list) => list.filter((one) => one !== path));
        await refresh($);
    }
};

// A command run in the background from a folder, left running on its own
// (nohup, its output to a log) so it outlives this session and its pane.
const startInBackground = async ($: $, cwd: string, command: string, logName: string, env = '') => {
    const logs = `${await stateDir($)}/logs`;
    const log = `${logs}/${logName.replaceAll('/', '-')}.log`;
    const started = await shell(
        $,
        `cd ${q(cwd)} && mkdir -p ${q(logs)} && ` +
            `(${env}nohup /bin/sh -c ${q(command)} > ${q(log)} 2>&1 < /dev/null &)`
    );
    return { ...started, log };
};

const startServer = async ($: $, worktree: Worktree, config: Config) => {
    if (!config.server) return undefined;
    const port = worktree.port ?? (await pickPort($, worktree.path, config));
    if (!port) {
        const [first, last] = config.server.portRange;
        return `No free port for ${worktree.branch} between ${first} and ${last}.`;
    }
    const started = await startInBackground(
        $,
        worktree.path,
        withPort(config.server.start, port),
        worktree.branch,
        `PORT=${port} `
    );
    return started.exitCode === 0
        ? `Starting ${worktree.branch} on ${withPort(config.server.url, port)} (log: ${started.log})`
        : `Could not start ${worktree.branch}: ${started.stderr.trim().slice(-300)}`;
};

// The config's stop command where it gives one, else SIGTERM to what
// listens on the port.
const stopServer = async ($: $, worktree: Worktree, config: Config) => {
    if (!worktree.serverPid) return undefined;
    const stopped =
        config.server?.stop && worktree.port
            ? await shell($, `PORT=${worktree.port} ${withPort(config.server.stop, worktree.port)}`, worktree.path)
            : await run($, ['kill', String(worktree.serverPid)]);
    return stopped.exitCode === 0
        ? `Stopped ${worktree.branch}'s server.`
        : `Could not stop it: ${stopped.stderr.trim().slice(-300)}`;
};

// One of the config's actions, waited for: how it ended is what the person
// wants to know. Ten minutes at most, the longest a command may run.
const runAction = async ($: $, worktree: Worktree, action: Action) => {
    const logs = `${await stateDir($)}/logs`;
    const log = `${logs}/${`${worktree.branch}-${slug(action.name) || 'action'}`.replaceAll('/', '-')}.log`;
    await run($, ['mkdir', '-p', logs]);
    await update($, note, () => `${action.name}: running on ${worktree.branch} (log: ${log})`);
    const ended = await shell(
        $,
        `/bin/sh -c ${q(action.run)} > ${q(log)} 2>&1 < /dev/null`,
        worktree.path,
        10 * 60_000
    );
    if (ended.exitCode === 0) return `${action.name}: done on ${worktree.branch}.`;
    // -1: it never started or ran out of time, which the log can't say.
    const why =
        ended.exitCode === -1
            ? ended.stderr.trim()
            : (await run($, ['tail', '-n', '8', log])).stdout.trim().slice(-300);
    return `${action.name}: failed on ${worktree.branch} (log: ${log}). ${why}`;
};

// A shared service, started from the main checkout or stopped.
const startService = async ($: $, service: Service, repo: string) => {
    if (!service.start) return undefined;
    const started = await startInBackground($, repo, service.start, `service-${slug(service.name)}`);
    return started.exitCode === 0
        ? `Starting ${service.name} (log: ${started.log})`
        : `Could not start ${service.name}: ${started.stderr.trim().slice(-300)}`;
};

const stopService = async ($: $, service: Service, status: ServiceStatus, repo: string) => {
    if (!status.pid) return undefined;
    const stopped = service.stop
        ? await shell($, service.stop, repo)
        : await run($, ['kill', String(status.pid)]);
    return stopped.exitCode === 0
        ? `Stopped ${service.name}.`
        : `Could not stop ${service.name}: ${stopped.stderr.trim().slice(-300)}`;
};

// A new worktree from the base branch, named after an issue (its number)
// or the words given, with what the config links from the main checkout,
// and its port picked.
const createWorktree = async ($: $, asked: string) => {
    const shown = await read($, overview);
    const { repo } = shown;
    if (!repo) return 'No repository.';
    const config = configOf(shown);
    const words = asked.trim();
    let branch = slug(words) ? branchFor(config, { slug: slug(words) }) : '';
    if (/^\d+$/.test(words)) {
        const issue = await run($, ['gh', 'issue', 'view', words, '--json', 'title', '-q', '.title'], repo);
        if (issue.exitCode !== 0) return `No issue #${words} found.`;
        branch = branchFor(config, { issue: words, slug: slug(issue.stdout) });
    }
    if (!branch) return 'Give it a name or an issue number.';
    const valid = await run($, ['git', 'check-ref-format', '--branch', branch]);
    if (valid.exitCode !== 0) return `${branch} is not a valid branch name.`;
    const path = `${repo}/${config.worktreesDir}/${branch}`;
    // With no base branch found, from the main checkout's HEAD.
    const from = shown.baseRef === 'HEAD' ? 'HEAD' : await fetchBase($, repo, shown.base);
    const isKnown = Boolean(await git($, repo, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`));
    const added = await run(
        $,
        isKnown
            ? ['git', '-C', repo, 'worktree', 'add', path, branch]
            : ['git', '-C', repo, 'worktree', 'add', '-b', branch, path, from]
    );
    if (added.exitCode !== 0) return `Could not create it: ${added.stderr.trim()}`;
    for (const one of config.link) {
        if (await exists($, `${repo}/${one.path}`)) {
            await run($, ['mkdir', '-p', `${path}/${one.path}`.replace(/\/[^/]+$/, '')]);
            await run($, ['ln', '-s', `${repo}/${one.path}`, `${path}/${one.path}`]);
        }
    }
    // `git worktree add` leaves out the files git ignores, and only Claude
    // Code's own worktrees read .worktreeinclude, so the files it lists
    // (local settings, secrets, test users) are copied here from the main
    // checkout. The list holds plain paths, not patterns, and a file already
    // in the worktree is left as it is.
    await shell(
        $,
        `cd ${q(repo)} && [ -f .worktreeinclude ] && grep -v '^[[:space:]]*#' .worktreeinclude | while read -r file; do ` +
            `[ -n "$file" ] && [ -f "$file" ] && [ ! -e ${q(path)}/"$file" ] && ` +
            `mkdir -p ${q(path)}/"$(dirname "$file")" && cp -p "$file" ${q(path)}/"$file"; done; true`
    );
    const port = await pickPort($, path, config);
    return `Created ${branch}${port ? ` on port ${port}` : ''}, from ${shown.base}.`;
};

// The worktrees whose pull request is merged: done with.
const mergedOf = (worktrees: Worktree[], byBranch: Record<string, PullRequest>) =>
    worktrees.filter(
        (worktree) =>
            !worktree.isMain && byBranch[worktree.branch]?.state === 'MERGED'
    );

const removeMerged = async ($: $) => {
    const shown = await read($, overview);
    const done = mergedOf(shown.worktrees, await read($, prs));
    const said: string[] = [];
    for (const worktree of done) {
        await stopServer($, worktree, configOf(shown));
        // Never forced: one with changes not committed stays, and says so.
        const removed = await run($, ['git', '-C', worktree.path, 'worktree', 'remove', worktree.path]);
        said.push(
            removed.exitCode === 0
                ? `Removed ${worktree.branch}.`
                : `Kept ${worktree.branch}: ${removed.stderr.trim()}`
        );
    }
    return said.join(' ') || 'Nothing to remove.';
};

// A worktree with nothing in it: no change, no commit of its own, no pull
// request open, no server and no session. Left so for ARCHIVE_AFTER, it is
// archived: its folder removed, its branch kept, so nothing is lost and
// `git worktree add` brings it back. Some sessions don't report (started
// before this mod), so the time counts from when it was made or when
// anything was last seen in it, whichever is later.
const ARCHIVE_AFTER = 3 * 24 * 60 * 60_000;
const ARCHIVE_CHECK_MS = 60 * 60_000;
// A worktree whose pull request is merged is removed this long after.
const REMOVE_MERGED_AFTER = 24 * 60 * 60_000;

const isEmpty = (
    worktree: Worktree,
    byBranch: Record<string, PullRequest>,
    present: Presence[]
) =>
    !worktree.isMain &&
    worktree.changed === 0 &&
    worktree.ahead === 0 &&
    !worktree.isServing &&
    byBranch[worktree.branch]?.state !== 'OPEN' &&
    !present.some((one) => isUnder(one.cwd, worktree.path));

// When each worktree was last seen in use, kept across sessions.
const lastUsed = async ($: $) =>
    ((await $.store.get('lastUsed')) ?? {}) as Record<string, number>;

// How long an empty worktree has been empty, and keeps the time anything
// is seen in the others.
const emptyFor = async ($: $) => {
    const { worktrees } = await read($, overview);
    const byBranch = await read($, prs);
    const present = await read($, sessions);
    const now = await $.clock.now();
    const used = await lastUsed($);
    const empty = new Map<string, number>();
    for (const worktree of worktrees) {
        if (worktree.isMain) continue;
        if (!isEmpty(worktree, byBranch, present)) {
            used[worktree.path] = now;
            continue;
        }
        const since = Math.max(worktree.createdAt ?? now, used[worktree.path] ?? 0);
        empty.set(worktree.path, now - since);
    }
    // Forget the worktrees that are gone.
    for (const path of Object.keys(used)) {
        if (!worktrees.some((one) => one.path === path)) delete used[path];
    }
    await $.store.set('lastUsed', used);
    return empty;
};

const archive = async ($: $, worktree: Worktree) => {
    const removed = await run($, ['git', '-C', worktree.path, 'worktree', 'remove', worktree.path]);
    return removed.exitCode === 0
        ? `Archived ${worktree.branch}: its folder is gone, its branch kept.`
        : `Kept ${worktree.branch}: ${removed.stderr.trim()}`;
};

// Archives the worktrees empty for longer than ARCHIVE_AFTER. Every
// session runs it; two archiving the same one at once is harmless, the
// second finding it gone. Only once the pull requests are known, so one
// with a pull request open is never taken for empty.
const archiveEmpty = async ($: $) => {
    await refresh($);
    if (Object.keys(await read($, prs)).length === 0) await refreshPullRequests($);
    if (Object.keys(await read($, prs)).length === 0) return;
    const { worktrees } = await read($, overview);
    const empty = await emptyFor($);
    const said: string[] = [];
    const byBranch = await read($, prs);
    const present = await read($, sessions);
    const now = await $.clock.now();
    for (const worktree of worktrees) {
        if ((empty.get(worktree.path) ?? 0) > ARCHIVE_AFTER) {
            said.push(await archive($, worktree));
            continue;
        }
        // Done with: its pull request merged a while ago, and nothing left
        // in it or using it. A change not committed keeps it (git refuses).
        const mergedAt = byBranch[worktree.branch]?.mergedAt;
        if (
            !worktree.isMain &&
            mergedAt !== undefined &&
            now - mergedAt > REMOVE_MERGED_AFTER &&
            worktree.changed === 0 &&
            !worktree.isServing &&
            !present.some((one) => isUnder(one.cwd, worktree.path))
        ) {
            said.push(await archive($, worktree));
        }
    }
    if (said.length > 0) {
        await update($, note, () => said.join(' '));
        await refresh($);
    }
};

// Removes a worktree outright, after the person said so: its server
// stopped, its folder gone (with what isn't committed, which they were
// told), its branch kept.
// A link replaced by the worktree's own copy: the link removed (never what
// it points to: `rm` without -r refuses a folder), then the config's
// install run in the worktree. An install can take minutes.
const installOwn = async ($: $, worktree: Worktree, link: Link) => {
    if (!link.install) return undefined;
    const target = `${worktree.path}/${link.path}`;
    if ((await run($, ['test', '-L', target])).exitCode !== 0) return `${link.path} in ${worktree.branch} is not a link any more.`;
    const removed = await run($, ['rm', target]);
    if (removed.exitCode !== 0) return `Could not remove the link: ${removed.stderr.trim()}`;
    const installed = await shell($, link.install, worktree.path, 15 * 60_000);
    return installed.exitCode === 0
        ? `${worktree.branch} has its own ${link.path} now.`
        : `${link.path}'s link is gone, but ${link.install} failed: ${installed.stderr.trim().slice(-300)}`;
};

const removeOne = async ($: $, worktree: Worktree) => {
    await stopServer($, worktree, configOf(await read($, overview)));
    const argv = ['git', '-C', worktree.path, 'worktree', 'remove'];
    if (worktree.changed > 0) argv.push('--force');
    const removed = await run($, [...argv, worktree.path]);
    return removed.exitCode === 0
        ? `Removed ${worktree.branch}. Its branch is kept.`
        : `Could not remove ${worktree.branch}: ${removed.stderr.trim()}`;
};

// Shows another session in the app, by its claude:// link, and has it open
// its own Worktrees pane (each session draws its own), so the pane stays
// in view: it watches for a note left under its id (see FOLLOW_MS).
const jumpTo = async ($: $, one: Presence) => {
    const dir = `${await stateDir($)}/follow`;
    await run($, ['mkdir', '-p', dir]);
    await $.fs.write(`${dir}/${one.id}`, String(await $.clock.now()));
    const opened = await openUrl($, `claude://claude.ai/epitaxy/${one.hostId}`);
    return opened.exitCode === 0 ? undefined : `Could not open it: ${opened.stderr.trim()}`;
};

// How often a session looks for that note: often, as the person waits on
// it, and cheap, one look for a file that is mostly not there.
const FOLLOW_MS = 1_500;

const followIfAsked = async ($: $) => {
    const asked = `${await stateDir($)}/follow/${await $.session.id()}`;
    const isAsked = await $.fs.stat(asked).then(() => true).catch(() => false);
    if (!isAsked) return;
    await run($, ["rm", "-f", asked]);
    await $.ui.open({ id: PANE, title: 'Worktrees' });
    await refresh($);
    await refreshPullRequests($);
};

// The base branch merged in, where git can do it alone: nothing
// conflicts, nothing is left uncommitted, and nobody is working in it.
// Merged, not rebased, so a branch already pushed is never rewritten.
// Local only: no push, no CI.
const updateFromBase = async ($: $, worktree: Worktree, base: string) => {
    const from = await fetchBase($, worktree.path, base);
    const merged = await run($, ['git', '-C', worktree.path, 'merge', '--no-edit', from], undefined, 60_000);
    if (merged.exitCode === 0) return `${worktree.branch} is up to date with ${base}. Nothing was pushed.`;
    await run($, ['git', '-C', worktree.path, 'merge', '--abort']);
    return `Could not merge ${base} into ${worktree.branch}, so nothing changed: ${merged.stdout.trim().split('\n').pop()}`;
};

// VS Code's command line, inside its macOS app: `code` is often not on
// the PATH a desktop app's process sees.
const VS_CODE_MAC = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';

// Opens a folder, and files in it, in the editor: the config's command
// through the login shell, else VS Code from its app or the PATH.
const openInEditor = async ($: $, config: Config, folder: string, files: string[] = []) => {
    const paths = [folder, ...files].map(q).join(' ');
    if (config.editor) return shell($, `${config.editor} ${paths}`);
    if ((await onMac($)) && (await exists($, VS_CODE_MAC))) return run($, [VS_CODE_MAC, folder, ...files]);
    return shell($, `code ${paths}`);
};

// The base branch merged in by hand, where it conflicts: the merge is
// started and left stopped on its conflicts, and the worktree opened in
// the editor with each conflicting file, where a merge editor shows both
// sides. The person resolves them there and commits; nothing is pushed. A
// merge already stopped there (pressed again) is only opened again, never
// started anew.
const mergeInEditor = async ($: $, worktree: Worktree, base: string, config: Config) => {
    const editor = config.editorName;
    const merging = await git($, worktree.path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    if (!merging) {
        if (worktree.changed > 0) return `${worktree.branch} has changes not committed: commit them first.`;
        const from = await fetchBase($, worktree.path, base);
        const merged = await run($, ['git', '-C', worktree.path, 'merge', '--no-edit', from], undefined, 60_000);
        if (merged.exitCode === 0) return `${base} merged into ${worktree.branch} without a conflict after all. Nothing was pushed.`;
    }
    const conflicted = lines(await git($, worktree.path, 'diff', '--name-only', '--diff-filter=U'));
    if (!merging && conflicted.length === 0) {
        // Stopped for something other than a conflict: leave nothing half done.
        await run($, ['git', '-C', worktree.path, 'merge', '--abort']);
        return `Could not merge ${base} into ${worktree.branch}, so nothing changed.`;
    }
    const files = conflicted.map((file) => `${worktree.path}/${file}`);
    const opened = await openInEditor($, config, worktree.path, files);
    if (opened.exitCode !== 0) {
        return `${worktree.branch} is mid-merge, but ${editor} would not open: ${opened.stderr.trim().slice(-300)}`;
    }
    return conflicted.length > 0
        ? `${base} is merging into ${worktree.branch} in ${editor}: resolve ${conflicted.length} file${conflicted.length > 1 ? 's' : ''}, then commit. To give up, run git merge --abort there.`
        : `${worktree.branch} is mid-merge with no conflict left: commit it in ${editor}.`;
};

// What a Claude agent is asked, to merge the base branch into a worktree
// that conflicts with it.
const resolvePrompt = (worktree: Worktree, base: string, from: string, config: Config) => `You are in the git worktree at ${worktree.path}, on branch ${worktree.branch}. Merging ${base} into it conflicts in: ${worktree.conflictsWithBase.join(', ')}.

1. ${from.startsWith('origin/') ? `Run \`git fetch origin ${base}\`, then \`git merge ${from}\`.` : `Run \`git merge ${from}\`.`}
2. Resolve each conflict keeping what both sides meant: read the commits on each side (\`git log -p --merge -- <file>\`) before choosing. Never drop a change you don't understand.
3. ${checkStep(config.checks)}
4. Commit the merge with git's own message.

Don't rebase, don't push, and change nothing beyond the conflicts. If a conflict can't be resolved with confidence, run \`git merge --abort\` and say which file and why. End with one short paragraph: what conflicted, how you resolved it, and what the checks said.`;

const resolveWithClaude = async ($: $, worktree: Worktree) => {
    const shown = await read($, overview);
    const base = shown.base;
    const from = (await git($, worktree.path, 'rev-parse', '--verify', '-q', `origin/${base}`)) ? `origin/${base}` : base;
    const { agentId } = await $.agent.spawn({
        prompt: resolvePrompt(worktree, base, from, configOf(shown)),
        description: `Merge ${base} into ${worktree.branch}`,
        cwd: worktree.path,
    });
    if (!agentId) return 'Could not start a Claude agent.';
    await update($, resolving, (all) => ({ ...all, [worktree.path]: agentId }));
    return `A Claude agent is merging ${base} into ${worktree.branch}. It shows in this session's tasks.`;
};

const days = (ms: number) => {
    const left = Math.ceil(ms / (24 * 60 * 60_000));
    return left <= 1 ? 'within a day' : `in ${left} days`;
};

// The prompt cache's countdown: the time left, from 1h down to 0m, and a dot that goes from
// green to amber under 15 minutes and red under 5, hollow once it has lapsed
// (the next message then writes the whole context again).
const cacheLeft = (reading: CacheReading, now: number) =>
    Math.max(0, reading.at + reading.ttlMs - now);

const cacheTime = (ms: number) => {
    const minutes = Math.ceil(ms / 60_000);
    return minutes >= 60 ? '1h' : `${minutes}m`;
};

const cacheColor = (ms: number) =>
    ms <= 0 ? 'subtle' : ms < 5 * 60_000 ? 'error' : ms < 15 * 60_000 ? 'warning' : 'success';

const tokens = (count: number) =>
    count >= 1000 ? `${Math.round(count / 1000)}k` : `${count}`;

const clockTime = (at: number) => {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

// One session's cache, in a line for the hover card.
const cacheLine = (reading: CacheReading, now: number) => {
    const left = cacheLeft(reading, now);
    const shared = reading.read + reading.written;
    const share = shared > 0 ? Math.round((reading.read / shared) * 100) : 0;
    return [
        left > 0
            ? `${cacheTime(left)} left, until ${clockTime(reading.at + reading.ttlMs)}`
            : `lapsed at ${clockTime(reading.at + reading.ttlMs)}: the next message writes ${tokens(reading.context)} again`,
        `${tokens(reading.context)} context`,
        `${share}% read from the cache last time`,
        reading.model.replace(/^claude-/, ''),
    ].join(' · ');
};

const isPaneUp = async ($: $) =>
    (await $.ui.panes()).some((pane) => pane.id === PANE);

export const register: Register = (on) => {
    on('session.start', async ($, e, next) => {
        const started = await next(e);
        await $.command.register({
            name: 'worktrees',
            description: "Show the repository's worktrees, their servers and sessions",
        });
        void report($);
        const kept = await $.store.get('since');
        if (typeof kept === 'string') await update($, since, () => kept);
        // The session's report, kept fresh; and, while the pane is up, what
        // it shows.
        $.clock.every(HEARTBEAT_MS, () => void report($));
        $.clock.every(REFRESH_MS, async () => {
            if (await isPaneUp($)) await refresh($);
        });
        $.clock.every(PR_REFRESH_MS, async () => {
            if (await isPaneUp($)) await refreshPullRequests($);
        });
        $.clock.every(SIZE_MS, async () => {
            if (await isPaneUp($)) await refreshSizes($);
        });
        $.clock.every(ARCHIVE_CHECK_MS, () => void archiveEmpty($));
        $.clock.every(FOLLOW_MS, () => void followIfAsked($));
        return started;
    });

    on('turn.start', async ($, e, next) => {
        if (e.agentId === undefined) {
            // Named after the first thing the person typed: a notice the
            // engine starts a turn with is wrapped in a tag, and isn't one.
            const typed = e.text.trim();
            if (!label && typed && !typed.startsWith('<')) {
                label = typed.replace(/\s+/g, ' ').slice(0, 60);
            }
            isWorking = true;
            void report($);
        }
        return next(e);
    });

    // Each request of the main thread reads the cache and keeps it warm for
    // another hour (five minutes on an API key, where no rate limits are
    // reported), counted from when it was sent. A subagent's requests have
    // their own cache, and don't keep this one warm.
    on('turn.step', async function* ($, e, next) {
        const sentAt = await $.clock.now();
        const response = yield* next(e);
        const usage = response.usage;
        if (e.agentId === undefined && usage) {
            const { rateLimits } = await $.session.usage();
            cache = {
                at: sentAt,
                ttlMs: rateLimits.length > 0 ? 60 * 60_000 : 5 * 60_000,
                model: usage.model,
                context:
                    usage.input_tokens +
                    usage.cache_read_input_tokens +
                    usage.cache_creation_input_tokens +
                    usage.output_tokens,
                read: usage.cache_read_input_tokens,
                written: usage.cache_creation_input_tokens,
            };
            void report($);
        }
        return response;
    });

    on('turn.complete', async ($, e, next) => {
        const agentId = e.agentId;
        if (agentId !== undefined) {
            const all = await read($, resolving);
            const path = Object.keys(all).find((one) => all[one] === agentId);
            if (path) {
                await update($, resolving, (them) => {
                    const left = { ...them };
                    delete left[path];
                    return left;
                });
                await update($, note, () => e.answer.slice(-600));
                act($, path, async () => undefined);
            }
        }
        if (e.agentId === undefined) {
            isWorking = false;
            void report($);
        }
        return next(e);
    });

    on('session.end', async ($, e, next) => {
        const dir = `${await stateDir($)}/sessions`;
        await run($, ['rm', '-f', `${dir}/${await $.session.id()}.json`]);
        return next(e);
    });

    on('command.run', { command: 'worktrees' }, async ($) => {
        await $.ui.open({ id: PANE, title: 'Worktrees' });
        act($, 'refresh', async () => {
            await refreshPullRequests($);
            await refreshSizes($);
            return undefined;
        });
        return { text: 'Worktrees pane opened.' };
    });

    on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
        const { Box, Text, Button, Input, Link, Select } = $.ui.resolve(e);
        const shown = await read($, overview);
        const byBranch = await read($, prs);
        const runs = await read($, ci);
        const present = await read($, sessions);
        const said = await read($, note);
        const confirming = await read($, isConfirmingRemove);
        const working = await read($, busy);
        const me = await $.session.id();
        const merged = mergedOf(shown.worktrees, byBranch);
        const used = await lastUsed($);
        const now = await $.clock.now();
        const filter = await read($, since);
        const agents = await read($, resolving);
        const measured = await read($, sizes);
        const total = Object.values(measured).reduce((sum, kb) => sum + kb, 0);
        const asking = await read($, removing);
        const from = sinceTime(filter, now);
        // Shown: the main checkout, anything in use now (a server, a
        // session), and what was active since the filter's time: a commit,
        // made, or last seen in use.
        const isShown = (worktree: Worktree) =>
            from === undefined ||
            worktree.isMain ||
            worktree.isServing ||
            present.some((one) => isUnder(one.cwd, worktree.path)) ||
            Math.max(worktree.lastCommitAt, worktree.createdAt ?? 0, used[worktree.path] ?? 0) >= from;
        const visible = shown.worktrees.filter(isShown);
        const hidden = shown.worktrees.length - visible.length;

        const config = configOf(shown);
        const base = shown.base || 'the base branch';
        // The shared services, each with whether it runs and from where: a
        // worktree's folder, or the main checkout.
        const serviceLine = (service: ServiceStatus) =>
            service.isRunning
                ? `${service.name} running${service.folder ? `, from ${service.folder.replace(shown.repo ?? '', '') || 'the main checkout'}` : ''}`
                : `${service.name} not running`;
        const services = shown.services ?? [];
        const allRunning = services.every((service) => service.isRunning);
        const extras = [
            runs.inLine > 0 ? `${runs.inLine} CI run${runs.inLine > 1 ? 's' : ''} in the line` : '',
            total > 0 ? `worktrees take ${size(total)}` : '',
        ].filter(Boolean);

        return (
            <Box flexDirection="column" gap={1}>
                <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" gap={1}>
                    <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                        {services.length > 0 ? (
                            <Text color={allRunning ? 'success' : 'warning'}>
                                {services
                                    .map((service) => `${service.isRunning ? '● ' : '○ '}${serviceLine(service)}`)
                                    .join('  ·  ')}
                                {extras.map((one) => `  ·  ${one}`).join('')}
                            </Text>
                        ) : (
                            extras.length > 0 && <Text dimColor>{extras.join('  ·  ')}</Text>
                        )}
                        {services.map((status) => {
                            const service = config.services.find((one) => one.name === status.name);
                            if (!service || working.includes(`service:${status.name}`) || !shown.repo) return null;
                            const repo = shown.repo;
                            if (status.isRunning) {
                                return (
                                    <Button
                                        key={`service-stop:${status.name}`}
                                        label={`Stop ${status.name}`}
                                        onPress={() => act($, `service:${status.name}`, () => stopService($, service, status, repo))}
                                    />
                                );
                            }
                            return status.canStart ? (
                                <Button
                                    key={`service-start:${status.name}`}
                                    label={`Start ${status.name}`}
                                    onPress={() => act($, `service:${status.name}`, () => startService($, service, repo))}
                                />
                            ) : null;
                        })}
                    </Box>
                    <Box flexDirection="row" gap={1}>
                        <Button
                            key="refresh"
                            label="Refresh"
                            onPress={() =>
                                act($, 'refresh', async () => {
                                    await refreshPullRequests($);
                                    await refreshSizes($);
                                    return '';
                                })
                            }
                        />
                        {merged.length > 0 && (
                            <Button
                                key="remove-merged"
                                label={`Remove merged (${merged.length})`}
                                onPress={() => update($, isConfirmingRemove, () => true)}
                            />
                        )}
                    </Box>
                </Box>

                <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                    <Select
                        key="since"
                        label="Show"
                        options={SINCE}
                        value={filter.startsWith('date') ? 'date' : filter}
                        onSelect={(value) => setSince($, value)}
                    />
                    {filter.startsWith('date') && (
                        <Input
                            key="since-date"
                            placeholder="YYYY-MM-DD"
                            value={filter.slice(5)}
                            submitLabel="Apply"
                            onSubmit={(value) =>
                                /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
                                    ? setSince($, `date:${value.trim()}`)
                                    : update($, note, () => 'Write the date as YYYY-MM-DD.')
                            }
                        />
                    )}
                    {hidden > 0 && (
                        <Text dimColor>
                            {hidden} older worktree{hidden > 1 ? 's' : ''} hidden
                        </Text>
                    )}
                </Box>

                {shown.error && <Text color="error">{shown.error}</Text>}
                {said && <Text dimColor>{said}</Text>}

                {confirming && (
                    <Box flexDirection="column" borderStyle="round" borderColor="warning" padding={1} gap={1}>
                        <Text>
                            Remove these worktrees? Their PRs are merged. One with
                            changes not committed is kept.
                        </Text>
                        {merged.map((worktree) => (
                            <Text key={worktree.path}>  {worktree.branch}</Text>
                        ))}
                        <Box flexDirection="row" gap={1}>
                            <Button
                                key="remove-confirm"
                                label="Remove them"
                                variant="primary"
                                onPress={async () => {
                                    await update($, isConfirmingRemove, () => false);
                                    act($, 'remove-merged', () => removeMerged($));
                                }}
                            />
                            <Button
                                key="remove-cancel"
                                label="Cancel"
                                onPress={() => update($, isConfirmingRemove, () => false)}
                            />
                        </Box>
                    </Box>
                )}

                {visible.map((worktree) => {
                    const pr = byBranch[worktree.branch];
                    const ciRun = runs.byBranch[worktree.branch];
                    const crossing = shown.overlaps.filter(
                        (overlap) => overlap.a === worktree.branch || overlap.b === worktree.branch
                    );
                    const here = present.filter(
                        (one) =>
                            isUnder(one.cwd, worktree.path) &&
                            // A session in the main checkout isn't in a worktree
                            // nested under it.
                            !shown.worktrees.some(
                                (other) =>
                                    other.path !== worktree.path &&
                                    other.path.length > worktree.path.length &&
                                    isUnder(one.cwd, other.path)
                            )
                    );
                    // The tile's cache dot follows the session in it whose
                    // cache lapses first, while any is still warm.
                    const cached = here
                        .filter((one) => one.cache)
                        .sort(
                            (a, b) =>
                                (cacheLeft(a.cache!, now) || Infinity) -
                                (cacheLeft(b.cache!, now) || Infinity)
                        );
                    const soonest = cached[0]?.cache
                        ? cacheLeft(cached[0].cache, now)
                        : undefined;
                    const cacheScope = `cache:${worktree.path}`.slice(-64);
                    const isBusy = working.includes(worktree.path);
                    const emptySince = isEmpty(worktree, byBranch, present)
                        ? Math.max(worktree.createdAt ?? now, used[worktree.path] ?? 0)
                        : undefined;
                    const url =
                        config.server && worktree.port ? withPort(config.server.url, worktree.port) : undefined;
                    const sharing = crossing.filter((overlap) => overlap.conflicts.length === 0);
                    const canPull =
                        !worktree.isMain && worktree.behind > 0 && worktree.conflictsWithBase.length === 0;
                    const canResolve =
                        !worktree.isMain && worktree.behind > 0 && worktree.conflictsWithBase.length > 0;
                    // As VS Code's pull: an arrow down, and how many commits it brings.
                    const pullButton = canPull && !isBusy && !agents[worktree.path] && (
                        <Button
                            key={`update:${worktree.path}`}
                            plain
                            onPress={() =>
                                worktree.changed > 0
                                    ? update($, note, () => `${worktree.branch} has changes not committed: commit them first.`)
                                    : here.some((one) => one.isWorking)
                                      ? update($, note, () => `A session is working in ${worktree.branch}: update it when it's done.`)
                                      : act($, worktree.path, () => updateFromBase($, worktree, shown.base))
                            }
                        >
                            ↓ {worktree.behind}
                        </Button>
                    );
                    return (
                        <Box
                            key={worktree.path}
                            flexDirection="column"
                            borderStyle="round"
                            borderColor={worktree.isServing ? 'success' : 'subtle'}
                            paddingX={1}
                        >
                            {/* The name, when it last changed and its size, and ✕ at the
                                far end, away from the other controls. */}
                            <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                                <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap" flexShrink={1}>
                                    <Text weight="bold">
                                        {worktree.branch}
                                        {worktree.isMain ? '  (main checkout)' : ''}
                                    </Text>
                                    {worktree.lastCommitWhen && (
                                        <Text size="caption" dimColor>
                                            {worktree.lastCommitWhen}
                                        </Text>
                                    )}
                                    {measured[worktree.path] !== undefined && (
                                        <Text
                                            size="caption"
                                            color={measured[worktree.path]! > 200 * 1024 ? 'warning' : 'subtle'}
                                        >
                                            {size(measured[worktree.path]!)}
                                        </Text>
                                    )}
                                </Box>
                                {soonest !== undefined && (
                                    <Box hover={{ scope: cacheScope }}>
                                        <Text size="caption" color={cacheColor(soonest)}>
                                            {soonest > 0 ? '●' : '○'} {cacheTime(soonest)}
                                        </Text>
                                    </Box>
                                )}
                                {!worktree.isMain && !isBusy && (
                                    <Button
                                        key={`x:${worktree.path}`}
                                        plain
                                        onPress={() => update($, removing, () => worktree.path)}
                                    >
                                        ✕
                                    </Button>
                                )}
                            </Box>
                            {/* The cache dot's details, shown while it is pointed at: each
                                session's countdown, context and model. */}
                            {cached.length > 0 && (
                                <Box
                                    flexDirection="column"
                                    display="none"
                                    hover={{ scope: cacheScope, display: 'flex' }}
                                    borderStyle="round"
                                    borderColor="subtle"
                                    paddingX={1}
                                >
                                    <Text size="caption" weight="bold">
                                        Prompt cache
                                    </Text>
                                    {cached.map((one) => (
                                        <Text key={`cache:${one.id}`} size="caption">
                                            <Text color={cacheColor(cacheLeft(one.cache!, now))}>
                                                {cacheLeft(one.cache!, now) > 0 ? '● ' : '○ '}
                                            </Text>
                                            {one.id === me ? 'This session' : one.label || 'A session'}
                                            {': '}
                                            <Text dimColor>{cacheLine(one.cache!, now)}</Text>
                                        </Text>
                                    ))}
                                </Box>
                            )}
                            {/* Where it stands on the left, what can be done on the right,
                                together: pull, the server, the editor. A Button given a
                                label draws the label, so the glyphs go without. */}
                            <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1} flexWrap="wrap">
                                <Text dimColor>
                                    {config.server && (
                                        <Text color={worktree.isServing ? 'success' : worktree.isPortTakenElsewhere ? 'warning' : 'subtle'}>
                                            {worktree.isServing
                                                ? `● :${worktree.port}`
                                                : worktree.isPortTakenElsewhere
                                                  ? `:${worktree.port} taken by another folder`
                                                  : worktree.port
                                                    ? `○ :${worktree.port}`
                                                    : '○ no port'}
                                        </Text>
                                    )}
                                    {config.server ? ' · ' : ''}
                                    {worktree.changed > 0 ? `${worktree.changed} changed · ` : 'clean · '}
                                    {worktree.ahead} ahead
                                    {worktree.behind > 0 ? `, ${worktree.behind} behind` : ''}
                                </Text>
                                <Box flexDirection="row" gap={2} alignItems="center">
                                    {pullButton}
                                    {config.server && !isBusy && worktree.isServing && (
                                        <Button
                                            key={`stop:${worktree.path}`}
                                            plain
                                            onPress={() => act($, worktree.path, () => stopServer($, worktree, config))}
                                        >
                                            ■
                                        </Button>
                                    )}
                                    {config.server && !isBusy && !worktree.isServing && !worktree.isPortTakenElsewhere && (
                                        <Button
                                            key={`start:${worktree.path}`}
                                            plain
                                            onPress={() => act($, worktree.path, () => startServer($, worktree, config))}
                                        >
                                            ▶
                                        </Button>
                                    )}
                                    {url && worktree.isServing && (
                                        <Button
                                            key={`browser:${worktree.path}`}
                                            plain
                                            onPress={() => void openUrl($, url)}
                                        >
                                            ↗
                                        </Button>
                                    )}
                                    {/* None in an overview kept from before there were actions. */}
                                    {!isBusy &&
                                        (config.actions ?? []).map((action) => (
                                            <Button
                                                key={`action:${action.name}:${worktree.path}`}
                                                plain
                                                onPress={() =>
                                                    act($, worktree.path, () => runAction($, worktree, action))
                                                }
                                            >
                                                {action.name}
                                            </Button>
                                        ))}
                                    <Button
                                        key={`code:${worktree.path}`}
                                        plain
                                        onPress={() => void openInEditor($, config, worktree.path)}
                                    >
                                        {config.editorName}
                                    </Button>
                                </Box>
                            </Box>
                            {worktree.lastCommit && <Text dimColor>{worktree.lastCommit}</Text>}
                            {asking === worktree.path && (
                                <Box flexDirection="column" borderStyle="round" borderColor="error" paddingX={1} marginY={1}>
                                    <Text>
                                        Remove {worktree.branch}? Its folder is deleted
                                        {worktree.isServing ? ' and its server stopped' : ''}; its branch is kept.
                                    </Text>
                                    {worktree.changed > 0 && (
                                        <Text color="error">
                                            Its {worktree.changed} change{worktree.changed > 1 ? 's' : ''} not committed will be lost.
                                        </Text>
                                    )}
                                    {here.length > 0 && (
                                        <Text color="error">
                                            {here.length > 1 ? `${here.length} sessions are` : 'A session is'} working in it.
                                        </Text>
                                    )}
                                    <Box flexDirection="row" gap={1} marginTop={1}>
                                        <Button
                                            key={`x-confirm:${worktree.path}`}
                                            label="Remove it"
                                            variant="primary"
                                            onPress={async () => {
                                                await update($, removing, () => '');
                                                act($, worktree.path, () => removeOne($, worktree));
                                            }}
                                        />
                                        <Button
                                            key={`x-cancel:${worktree.path}`}
                                            label="Cancel"
                                            onPress={() => update($, removing, () => '')}
                                        />
                                    </Box>
                                </Box>
                            )}
                            {pr && (
                                <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                                    <Link href={pr.url} label={`PR #${pr.number}`} />
                                    <Text color={pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'subtle' : 'text'}>
                                        {pr.state === 'OPEN' && pr.isDraft ? 'draft, no CI' : pr.state.toLowerCase()}
                                    </Text>
                                    {pr.state === 'OPEN' && pr.isDraft && !working.includes(`ci:${worktree.branch}`) && (
                                        <Button
                                            key={`ready:${worktree.path}`}
                                            label="Mark ready"
                                            onPress={() => act($, `ci:${worktree.branch}`, () => markReady($, shown.repo ?? worktree.path, pr, worktree, base))}
                                        />
                                    )}
                                    {ciRun && pr.state === 'OPEN' && (
                                        <Link href={ciRun.url} label={ciLabel(ciRun, now)} />
                                    )}
                                    {ciRun && pr.state === 'OPEN' && !working.includes(`ci:${worktree.branch}`) && (
                                        isRunning(ciRun) ? (
                                            <Button
                                                key={`ci-stop:${worktree.path}`}
                                                label="Stop CI"
                                                onPress={() => act($, `ci:${worktree.branch}`, () => stopCi($, shown.repo ?? worktree.path, ciRun))}
                                            />
                                        ) : ciRun.conclusion === "failure" || ciRun.conclusion === "cancelled" || ciRun.conclusion === "timed_out" ? (
                                            <Button
                                                key={`ci-retry:${worktree.path}`}
                                                label={ciRun.conclusion === "failure" ? 'Retry failed jobs' : 'Run CI again'}
                                                onPress={() => act($, `ci:${worktree.branch}`, () => retryCi($, shown.repo ?? worktree.path, ciRun))}
                                            />
                                        ) : null
                                    )}
                                </Box>
                            )}
                            {pr?.state === 'MERGED' && !worktree.isMain && asking !== worktree.path && !isBusy && (
                                <Box flexDirection="row" gap={1} alignItems="center">
                                    <Text color="merged">
                                        Merged: done with
                                        {pr.mergedAt && worktree.changed === 0 ? ', removed a day after' : ''}
                                    </Text>
                                    <Button
                                        key={`done:${worktree.path}`}
                                        label="Remove worktree"
                                        variant="primary"
                                        onPress={() => update($, removing, () => worktree.path)}
                                    />
                                </Box>
                            )}
                            {worktree.conflictsWithBase.length > 0 && (
                                <Text color="error">
                                    ✕ Conflicts with {base}: {listed(worktree.conflictsWithBase)}
                                </Text>
                            )}
                            {crossing
                                .filter((overlap) => overlap.conflicts.length > 0)
                                .map((overlap) => {
                                    const other = overlap.a === worktree.branch ? overlap.b : overlap.a;
                                    return (
                                        <Text key={`x:${other}`} color="error">
                                            ✕ Conflicts with {other}: {listed(overlap.conflicts)}
                                        </Text>
                                    );
                                })}
                            {sharing.length > 0 && (
                                <Text color="warning">
                                    △ Same files as{' '}
                                    {sharing
                                        .map((overlap) => {
                                            const other = overlap.a === worktree.branch ? overlap.b : overlap.a;
                                            return `${other} (${listed(overlap.files)})`;
                                        })
                                        .join(', ')}
                                </Text>
                            )}
                            {(worktree.staleLinks ?? []).map((stale) => {
                                const link = config.link.find((one) => one.path === stale.path);
                                return (
                                    <Box key={`stale:${stale.path}`} flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
                                        <Text color="warning">
                                            △ Its {listed(stale.files)} differ from the main checkout's, but {stale.path} is the main
                                            checkout's
                                        </Text>
                                        {link?.install && !isBusy && (
                                            <Button
                                                key={`install:${worktree.path}:${stale.path}`}
                                                label={`Install its own ${stale.path}`}
                                                onPress={() =>
                                                    here.some((one) => one.isWorking)
                                                        ? update($, note, () => `A session is working in ${worktree.branch}: install it when it's done.`)
                                                        : act($, worktree.path, () => installOwn($, worktree, link))
                                                }
                                            />
                                        )}
                                    </Box>
                                );
                            })}
                            {emptySince !== undefined && (
                                <Text color="warning">
                                    Nothing in it · archived{' '}
                                    {days(Math.max(0, emptySince + ARCHIVE_AFTER - now))}
                                </Text>
                            )}
                            {here.map((one) => (
                                <Box key={one.id} flexDirection="row" gap={1} alignItems="center">
                                    <Text color={one.isWorking ? 'claude' : 'subtle'}>
                                        {one.isWorking ? '◆ working: ' : '◇ idle: '}
                                        {one.id === me ? 'this session' : one.label || 'a session'}
                                    </Text>
                                    {one.id !== me && one.hostId && (
                                        <Button
                                            key={`open:${one.id}`}
                                            label="Open"
                                            onPress={() => act($, `open:${one.id}`, () => jumpTo($, one))}
                                        />
                                    )}
                                </Box>
                            ))}
                            {(isBusy || agents[worktree.path] || canResolve || emptySince !== undefined) && (
                                <Box flexDirection="row" gap={1} flexWrap="wrap" marginTop={1}>
                                    {isBusy && <Text dimColor>Working on it...</Text>}
                                    {agents[worktree.path] && (
                                        <Text color="claude">◆ Claude is merging {base} in…</Text>
                                    )}
                                    {/* Where the base conflicts: merged by hand in the
                                        editor, or, as a separate choice, by a Claude agent. */}
                                    {canResolve && !isBusy && !agents[worktree.path] && (
                                        <Button
                                            key={`merge-code:${worktree.path}`}
                                            label={`Merge ${base} in ${config.editorName}`}
                                            variant="primary"
                                            onPress={() => act($, worktree.path, () => mergeInEditor($, worktree, shown.base, config))}
                                        />
                                    )}
                                    {canResolve && !isBusy && !agents[worktree.path] && (
                                        <Button
                                            key={`resolve:${worktree.path}`}
                                            label="Resolve with Claude"
                                            onPress={() =>
                                                worktree.changed > 0
                                                    ? update($, note, () => `${worktree.branch} has changes not committed: commit them first.`)
                                                    : here.some((one) => one.isWorking)
                                                      ? update($, note, () => `A session is working in ${worktree.branch}: resolve it when it's done.`)
                                                      : act($, worktree.path, () => resolveWithClaude($, worktree))
                                            }
                                        />
                                    )}
                                    {emptySince !== undefined && !isBusy && (
                                        <Button
                                            key={`archive:${worktree.path}`}
                                            label="Archive now"
                                            onPress={() => act($, worktree.path, () => archive($, worktree))}
                                        />
                                    )}
                                </Box>
                            )}
                        </Box>
                    );
                })}

                <Input
                    key="new-worktree"
                    label={`New worktree from ${base}`}
                    placeholder="An issue number, or a name"
                    submitLabel="Create"
                    onSubmit={(value) =>
                        act($, 'new', () => createWorktree($, value))
                    }
                />
                {working.includes('new') && <Text dimColor>Creating it...</Text>}
            </Box>
        );
    });
};
