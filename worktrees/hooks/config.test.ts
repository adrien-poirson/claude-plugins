import { describe, expect, test } from 'claude-code/testing';

import { branchFor, checkStep, defaults, firstFreePort, parseConfig, slug, withPort } from './config';

// The repository's config: what each key defaults to, what a file sets,
// and how a key it gets wrong falls back without costing the others.

describe('no config', () => {
    test('a missing or empty file is the defaults, with no problem', async () => {
        for (const text of [undefined, '', '  \n']) {
            const { config, problems } = parseConfig(text);
            expect(problems).toEqual([]);
            expect(config).toEqual(defaults());
        }
    });

    test('the defaults: no server, no services, nothing linked, VS Code', async () => {
        const config = defaults();
        expect(config.baseBranch).toBeUndefined();
        expect(config.server).toBeUndefined();
        expect(config.services).toEqual([]);
        expect(config.link).toEqual([]);
        expect(config.checks).toEqual([]);
        expect(config.editor).toBeUndefined();
        expect(config.editorName).toBe('VS Code');
        expect(config.worktreesDir).toBe('.claude/worktrees');
        expect(config.branchName).toEqual({ fromIssue: '{issue}-{slug}', fromName: '{slug}' });
    });
});

describe('a full config', () => {
    test('every key is read', async () => {
        const { config, problems } = parseConfig(
            JSON.stringify({
                baseBranch: 'develop',
                branchName: { fromIssue: 'feature/{issue}-{slug}', fromName: 'feature/{slug}' },
                worktreesDir: 'trees/',
                server: {
                    start: 'npm run dev -- --port {port}',
                    stop: 'npm run stop',
                    url: 'http://127.0.0.1:{port}/app',
                    mainPort: 3000,
                    portRange: [3100, 3150],
                },
                services: [{ name: 'Postgres', port: 5432, start: 'docker compose up -d db' }],
                link: [
                    'vendor/bundle',
                    { path: 'node_modules', dependsOn: ['package.json', 'package-lock.json'], install: 'npm ci' },
                ],
                checks: ['npm run typecheck', 'npm test'],
                editor: 'cursor',
                editorName: 'Cursor',
            })
        );
        expect(problems).toEqual([]);
        expect(config.baseBranch).toBe('develop');
        expect(config.branchName.fromIssue).toBe('feature/{issue}-{slug}');
        expect(config.worktreesDir).toBe('trees');
        expect(config.server).toEqual({
            start: 'npm run dev -- --port {port}',
            stop: 'npm run stop',
            url: 'http://127.0.0.1:{port}/app',
            mainPort: 3000,
            portRange: [3100, 3150],
        });
        expect(config.services).toEqual([
            { name: 'Postgres', port: 5432, start: 'docker compose up -d db', stop: undefined },
        ]);
        expect(config.link).toEqual([
            { path: 'vendor/bundle', dependsOn: [] },
            { path: 'node_modules', dependsOn: ['package.json', 'package-lock.json'], install: 'npm ci' },
        ]);
        expect(config.editor).toBe('cursor');
        expect(config.editorName).toBe('Cursor');
    });

    test('a server needs only its start command', async () => {
        const { config, problems } = parseConfig('{ "server": { "start": "make serve PORT={port}" } }');
        expect(problems).toEqual([]);
        expect(config.server).toEqual({
            start: 'make serve PORT={port}',
            stop: undefined,
            url: 'http://localhost:{port}',
            mainPort: undefined,
            portRange: [8100, 8199],
        });
    });
});

describe('actions', () => {
    test('each is a name and a command', async () => {
        const actions = [{ name: 'iPad', run: 'make ipad' }];
        expect(parseConfig(JSON.stringify({ actions }))).toMatchObject({ config: { actions }, problems: [] });
    });

    test('one with no command, or two of one name, is refused', async () => {
        const ipad = { name: 'iPad', run: 'make ipad' };
        for (const actions of [[{ name: 'iPad' }], [ipad, ipad], ipad]) {
            const { config, problems } = parseConfig(JSON.stringify({ actions }));
            expect(config.actions).toEqual([]);
            expect(problems.length).toBe(1);
        }
    });
});

describe('a config with mistakes', () => {
    test('a link reaching outside the repository, or with a wrong install, is refused', async () => {
        for (const link of [[{ path: 'node_modules', dependsOn: ['../package.json'] }], [{ path: 'node_modules', install: 7 }], [{ dependsOn: [] }]]) {
            const { config, problems } = parseConfig(JSON.stringify({ link }));
            expect(config.link).toEqual([]);
            expect(problems.length).toBe(1);
        }
    });

    test('JSON that does not parse is the defaults, and says so', async () => {
        const { config, problems } = parseConfig('{ "baseBranch": ');
        expect(config).toEqual(defaults());
        expect(problems.length).toBe(1);
        expect(problems[0]).toContain('not valid JSON');
    });

    test('a key it gets wrong keeps its default; the others still apply', async () => {
        const { config, problems } = parseConfig(
            JSON.stringify({
                baseBranch: 'main',
                server: { start: 'yarn dev', portRange: [9000, 8000] },
                services: [{ name: 'Redis' }],
                link: ['../outside'],
                worktreesDir: '/tmp/trees',
                branchName: { fromIssue: 'no-number-{slug}' },
                colour: 'blue',
            })
        );
        expect(config.baseBranch).toBe('main');
        expect(config.server).toBeUndefined();
        expect(config.services).toEqual([]);
        expect(config.link).toEqual([]);
        expect(config.worktreesDir).toBe('.claude/worktrees');
        expect(config.branchName.fromIssue).toBe('{issue}-{slug}');
        expect(problems.length).toBe(6);
        expect(problems.some((one) => one.includes('unknown key "colour"'))).toBe(true);
    });
});

describe('helpers', () => {
    test('{port} is replaced everywhere', async () => {
        expect(withPort('serve --port {port} --hmr {port}', 8104)).toBe('serve --port 8104 --hmr 8104');
    });

    test('branch names follow the templates', async () => {
        const config = defaults();
        expect(branchFor(config, { issue: '42', slug: slug('Fix the: login page!') })).toBe('42-fix-the-login-page');
        expect(branchFor(config, { slug: slug('Try a new idea') })).toBe('try-a-new-idea');
        config.branchName = { fromIssue: 'feat/{issue}/{slug}', fromName: 'me/{slug}' };
        expect(branchFor(config, { issue: '7', slug: 'dark-mode' })).toBe('feat/7/dark-mode');
        expect(branchFor(config, { slug: 'dark-mode' })).toBe('me/dark-mode');
    });

    test('the first free port skips the taken ones, and none left is undefined', async () => {
        const taken = new Set([8100, 8101, 8103]);
        expect(firstFreePort([8100, 8199], (port) => taken.has(port))).toBe(8102);
        expect(firstFreePort([8100, 8101], (port) => taken.has(port))).toBeUndefined();
    });

    test("the agent's check step follows the config", async () => {
        expect(checkStep(['npm run lint', 'npm test'])).toBe('Check the merge: run `npm run lint`, then `npm test`.');
        expect(checkStep('run the tests near the files.')).toBe('Check the merge: run the tests near the files.');
        expect(checkStep([])).toContain("project's own checks");
    });
});
