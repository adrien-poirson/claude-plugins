// What the pane needs to know about a repository that git and GitHub can't
// tell it: which branch work merges into, how new branches are named, how
// to start and stop a dev server, the services every worktree shares, and
// so on. Read from an optional file at the root of the main checkout, every
// key optional; without it the pane still shows the worktrees, their
// changes, pull requests and sessions, with no server buttons.

export const CONFIG_FILE = '.claude/worktrees.json';

// A process every worktree shares (a database, emulators, a queue), shown
// at the top of the pane with whether it listens and from which folder,
// and with start and stop buttons when it says how.
export type Service = {
    name: string;
    port: number;
    // Run from the main checkout, left running with its output in a log.
    start?: string;
    // Undefined: the process listening on the port is sent SIGTERM.
    stop?: string;
};

// A worktree's dev server. Each command runs in the worktree's folder,
// through the login shell, with `{port}` replaced by its port (also in
// $PORT).
export type Server = {
    // Starts it, left running with its output in a log.
    start: string;
    // Undefined: the process listening on the port is sent SIGTERM.
    stop?: string;
    // What the open button opens.
    url: string;
    // The main checkout's port. Undefined: it picks one like a worktree.
    mainPort?: number;
    // The ports worktrees pick from, both ends included.
    portRange: [number, number];
};

// A path linked from the main checkout into each new worktree. With
// `dependsOn`, the pane warns when a worktree's copies of those files
// differ from the main checkout's (its packages changed, say), as the
// linked folder then no longer matches it; with `install`, it offers to
// replace the link with the worktree's own copy.
export type Link = {
    path: string;
    // Files whose difference means the link no longer fits, such as
    // package.json and the lockfile.
    dependsOn: string[];
    // Run in the worktree, through the login shell, once the link is gone.
    install?: string;
};

// A command of the repository's own, as a button on each worktree: build the
// app and put it on a device, say. Run in the worktree's folder through the
// login shell, its output in a log, with the worktree busy until it ends.
export type Action = {
    // The button's words.
    name: string;
    run: string;
};

export type Config = {
    // The branch work merges into. Undefined: the remote's default branch
    // (origin/HEAD), else the main checkout's own branch.
    baseBranch?: string;
    // A new worktree's branch: from an issue number (`{issue}`, and its
    // title as `{slug}`) or from the words typed (`{slug}`).
    branchName: { fromIssue: string; fromName: string };
    // Where new worktrees go, under the main checkout.
    worktreesDir: string;
    // Undefined: no dev server, and no server buttons.
    server?: Server;
    services: Service[];
    actions: Action[];
    // Folders or files linked from the main checkout into a new worktree
    // (node_modules, say), so it needs no install of its own. Given as a
    // plain path, or as a Link to be told when it stops fitting.
    link: Link[];
    // What a Claude agent runs to check a merge it resolved: shell commands,
    // or one sentence of instructions.
    checks: string[] | string;
    // The command that opens a folder (and files) in the editor. Undefined:
    // VS Code, from its app on macOS or `code` on the PATH.
    editor?: string;
    // The editor's name, on its buttons.
    editorName: string;
};

export const DEFAULT_URL = 'http://localhost:{port}';
export const DEFAULT_PORT_RANGE: [number, number] = [8100, 8199];

export const defaults = (): Config => ({
    branchName: { fromIssue: '{issue}-{slug}', fromName: '{slug}' },
    worktreesDir: '.claude/worktrees',
    services: [],
    actions: [],
    link: [],
    checks: [],
    editorName: 'VS Code',
});

const KEYS = ['baseBranch', 'branchName', 'worktreesDir', 'server', 'services', 'actions', 'link', 'checks', 'editor', 'editorName'];

const isPort = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

// A relative path that stays inside the repository.
const isInside = (path: string) => !path.startsWith('/') && !path.split('/').includes('..');

// The config the file holds, each key it gets wrong left at its default and
// named in `problems`, so one typo doesn't cost the rest. No file (or an
// empty one) is no problem.
export const parseConfig = (text: string | undefined) => {
    const config = defaults();
    const problems: string[] = [];
    if (text === undefined || text.trim() === '') return { config, problems };
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        problems.push(`${CONFIG_FILE} is not valid JSON: ${String(error)}`);
        return { config, problems };
    }
    if (!isObject(raw)) {
        problems.push(`${CONFIG_FILE} should hold an object.`);
        return { config, problems };
    }
    const wrong = (key: string, what: string) =>
        problems.push(`${CONFIG_FILE}: "${key}" should be ${what}; using the default.`);
    for (const key of Object.keys(raw)) {
        if (!KEYS.includes(key)) problems.push(`${CONFIG_FILE}: unknown key "${key}", ignored.`);
    }
    const { baseBranch, branchName, worktreesDir, server, services, actions, link, checks, editor, editorName } = raw;

    if (baseBranch !== undefined) {
        if (isText(baseBranch)) config.baseBranch = baseBranch.trim();
        else wrong('baseBranch', 'a branch name');
    }
    if (branchName !== undefined) {
        const { fromIssue, fromName } = isObject(branchName) ? branchName : ({} as Record<string, unknown>);
        const isTemplate = (one: unknown, needs: string[]) =>
            one === undefined || (isText(one) && needs.some((part) => one.includes(part)));
        if (isObject(branchName) && isTemplate(fromIssue, ['{issue}']) && isTemplate(fromName, ['{slug}'])) {
            if (fromIssue !== undefined) config.branchName.fromIssue = fromIssue as string;
            if (fromName !== undefined) config.branchName.fromName = fromName as string;
        } else wrong('branchName', '{ "fromIssue": "...{issue}...", "fromName": "...{slug}..." }');
    }
    if (worktreesDir !== undefined) {
        if (isText(worktreesDir) && isInside(worktreesDir)) config.worktreesDir = worktreesDir.replace(/\/+$/, '');
        else wrong('worktreesDir', 'a folder inside the repository');
    }
    if (server !== undefined) {
        const { start, stop, url, mainPort, portRange } = isObject(server) ? server : ({} as Record<string, unknown>);
        const isRange = (one: unknown): one is [number, number] =>
            Array.isArray(one) && one.length === 2 && isPort(one[0]) && isPort(one[1]) && one[0] <= one[1];
        if (
            isObject(server) &&
            isText(start) &&
            (stop === undefined || isText(stop)) &&
            (url === undefined || isText(url)) &&
            (mainPort === undefined || isPort(mainPort)) &&
            (portRange === undefined || isRange(portRange))
        ) {
            config.server = {
                start,
                stop: stop as string | undefined,
                url: (url as string | undefined) ?? DEFAULT_URL,
                mainPort: mainPort as number | undefined,
                portRange: isRange(portRange) ? [portRange[0], portRange[1]] : DEFAULT_PORT_RANGE,
            };
        } else {
            wrong('server', '{ "start", and optionally "stop", "url", "mainPort", "portRange" }');
        }
    }
    if (services !== undefined) {
        const isService = (one: unknown) =>
            isObject(one) &&
            isText(one.name) &&
            isPort(one.port) &&
            (one.start === undefined || isText(one.start)) &&
            (one.stop === undefined || isText(one.stop));
        if (Array.isArray(services) && services.every(isService)) {
            config.services = (services as Service[]).map(({ name, port, start, stop }) => ({ name, port, start, stop }));
        } else wrong('services', 'a list of { "name", "port", and optionally "start", "stop" }');
    }
    if (actions !== undefined) {
        const isAction = (one: unknown) => isObject(one) && isText(one.name) && isText(one.run);
        if (
            Array.isArray(actions) &&
            actions.every(isAction) &&
            new Set((actions as Action[]).map(({ name }) => name)).size === actions.length
        ) {
            config.actions = (actions as Action[]).map(({ name, run }) => ({ name, run }));
        } else wrong('actions', 'a list of { "name", "run" }, each name once');
    }
    if (link !== undefined) {
        const isLink = (one: unknown) =>
            (isText(one) && isInside(one)) ||
            (isObject(one) &&
                isText(one.path) &&
                isInside(one.path) &&
                (one.dependsOn === undefined || (isTextList(one.dependsOn) && one.dependsOn.every(isInside))) &&
                (one.install === undefined || isText(one.install)));
        if (Array.isArray(link) && link.every(isLink)) {
            config.link = link.map((one) =>
                typeof one === 'string'
                    ? { path: one, dependsOn: [] }
                    : {
                          path: one.path as string,
                          dependsOn: (one.dependsOn as string[] | undefined) ?? [],
                          install: one.install as string | undefined,
                      }
            );
        } else {
            wrong('link', 'a list of paths inside the repository, or of { "path", "dependsOn", "install" }');
        }
    }
    if (checks !== undefined) {
        if (isText(checks) || isTextList(checks)) config.checks = checks;
        else wrong('checks', 'a list of commands, or a sentence');
    }
    if (editor !== undefined) {
        if (isText(editor)) config.editor = editor;
        else wrong('editor', 'a shell command');
    }
    if (editorName !== undefined) {
        if (isText(editorName)) config.editorName = editorName;
        else wrong('editorName', 'a name');
    }
    return { config, problems };
};

// A command or URL for one port: `{port}` replaced wherever it appears.
export const withPort = (template: string, port: number) => template.replaceAll('{port}', String(port));

// Lower case words joined by dashes, at most six: a branch name's part.
export const slug = (text: string) =>
    text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .split('-')
        .slice(0, 6)
        .join('-');

// A new worktree's branch, from the template the config gives.
export const branchFor = (config: Config, asked: { issue?: string; slug: string }) => {
    const template = asked.issue ? config.branchName.fromIssue : config.branchName.fromName;
    return template.replaceAll('{issue}', asked.issue ?? '').replaceAll('{slug}', asked.slug);
};

// The first port in the range nothing holds: neither another worktree nor
// a process listening on it.
export const firstFreePort = (range: [number, number], isTaken: (port: number) => boolean) => {
    for (let port = range[0]; port <= range[1]; port++) {
        if (!isTaken(port)) return port;
    }
    return undefined;
};

// The step of a Claude agent's merge that checks it, as the config says.
export const checkStep = (checks: Config['checks']) => {
    if (typeof checks === 'string') return `Check the merge: ${checks}`;
    if (checks.length === 0) {
        return "Check the merge with the project's own checks (its type-check and the tests next to the files involved), if you can tell what they are.";
    }
    return `Check the merge: run ${checks.map((one) => `\`${one}\``).join(', then ')}.`;
};
