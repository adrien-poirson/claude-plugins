import { describe, expect, test } from 'claude-code/testing';
import type { TestBody } from 'claude-code/testing';

import { defaults, parseConfig } from './config';

// The pane as the config shapes it: with none, the worktrees and their git
// status but no server buttons and no port; with a server, the buttons and
// the port; with services, a line for each at the top.

const PANE = {
    plugin: 'worktrees',
    component: 'Pane',
    requestId: 'worktrees',
    props: {
        title: 'Worktrees',
        isFocused: false,
        bodyColumns: 100,
        placement: 'dock',
        scroll: { offset: 0, bodyRows: 40 },
        view: {},
    },
} as const;

const NOW = 1_800_000_000_000;

const worktree = {
    path: '/repo/.claude/worktrees/lamps',
    branch: 'lamps',
    isMain: false,
    port: 8101,
    isServing: false,
    isPortTakenElsewhere: false,
    changed: 2,
    ahead: 1,
    lastCommit: 'Light the lamps',
    lastCommitWhen: '2 hours ago',
    lastCommitAt: NOW,
    behind: 3,
    touched: [],
    conflictsWithBase: ['src/lamps.ts'],
};

const mount = async (
    $: Parameters<TestBody>[0],
    on: Parameters<TestBody>[1],
    overview: Record<string, unknown>
) => {
    const stored: Record<string, unknown> = {
        overview: { shape: 'overview-5', value: overview },
    };
    on('state.get', (_, e, next) => (stored[e.key] ? { value: { value: stored[e.key], version: 1 } } : next(e)));
    on('store.get', () => ({ value: undefined }));
    on('clock.now', () => ({ value: NOW }));
    on('session.id', () => ({ value: 'me' }));
    return $.ui.mount({ ...PANE, surface: 'desktop' });
};

describe('without a config', () => {
    test('shows the worktree and its git status, with no server buttons or port', async ($, on) => {
        const ui = await mount($, on, {
            repo: '/repo',
            base: 'main',
            worktrees: [{ ...worktree, port: undefined }],
            overlaps: [],
            services: [],
            config: defaults(),
        });
        expect(await ui.find({ type: 'Text', text: /2 changed · 1 ahead, 3 behind/ })).toBeDefined();
        expect(await ui.find({ type: 'Text', text: /Conflicts with main: src\/lamps.ts/ })).toBeDefined();
        expect(await ui.find({ type: 'Button', key: `start:${worktree.path}` })).toBeUndefined();
        expect(await ui.find({ type: 'Text', text: /no port/ })).toBeUndefined();
        expect(await ui.find({ type: 'Button', text: 'Merge main in VS Code' })).toBeDefined();
        expect(await ui.find({ type: 'Text', text: /not running/ })).toBeUndefined();
        await ui.unmount();
    });

    test('an overview kept from before any config was read draws the same', async ($, on) => {
        const ui = await mount($, on, {
            repo: '/repo',
            base: 'main',
            worktrees: [{ ...worktree, port: undefined }],
            overlaps: [],
            services: [],
        });
        expect(await ui.find({ type: 'Button', key: `start:${worktree.path}` })).toBeUndefined();
        await ui.unmount();
    });
});

describe('with a config', () => {
    const { config } = parseConfig(
        JSON.stringify({
            baseBranch: 'develop',
            server: { start: 'npm run dev -- --port {port}' },
            services: [
                { name: 'Postgres', port: 5432, start: 'docker compose up -d db' },
                { name: 'Queue', port: 6379 },
            ],
            editorName: 'Cursor',
        })
    );

    test('shows the port, the start button, and the services', async ($, on) => {
        const ui = await mount($, on, {
            repo: '/repo',
            base: 'develop',
            worktrees: [worktree],
            overlaps: [],
            services: [
                { name: 'Postgres', port: 5432, canStart: true, isRunning: false },
                { name: 'Queue', port: 6379, canStart: false, isRunning: true, pid: 9, folder: '/repo' },
            ],
            config,
        });
        expect(await ui.find({ type: 'Text', text: '○ :8101' })).toBeDefined();
        expect(await ui.find({ type: 'Button', key: `start:${worktree.path}` })).toBeDefined();
        const line = await ui.find({ type: 'Text', text: /Postgres not running/ });
        expect(line?.text).toContain('Queue running, from the main checkout');
        expect(await ui.find({ type: 'Button', text: 'Start Postgres' })).toBeDefined();
        expect(await ui.find({ type: 'Button', text: 'Stop Queue' })).toBeDefined();
        expect(await ui.find({ type: 'Button', text: 'Merge develop in Cursor' })).toBeDefined();
        await ui.unmount();
    });
});

describe('a linked folder that no longer fits', () => {
    const { config } = parseConfig(
        JSON.stringify({ link: [{ path: 'node_modules', dependsOn: ['package.json', 'yarn.lock'], install: 'yarn install' }] })
    );
    const stale = { ...worktree, staleLinks: [{ path: 'node_modules', files: ['package.json', 'yarn.lock'] }] };

    test('says so, and offers to install its own', async ($, on) => {
        const ui = await mount($, on, { repo: '/repo', base: 'main', worktrees: [stale], overlaps: [], services: [], config });
        const warning = await ui.find({ type: 'Text', text: /package.json, yarn.lock differ from the main checkout's/ });
        expect(warning?.text).toContain("node_modules is the main checkout's");
        expect(await ui.find({ type: 'Button', text: 'Install its own node_modules' })).toBeDefined();
        await ui.unmount();
    });

    test('without an install command, only warns', async ($, on) => {
        const { config: plain } = parseConfig(
            JSON.stringify({ link: [{ path: 'node_modules', dependsOn: ['package.json'] }] })
        );
        const ui = await mount($, on, { repo: '/repo', base: 'main', worktrees: [stale], overlaps: [], services: [], config: plain });
        expect(await ui.find({ type: 'Text', text: /differ from the main checkout's/ })).toBeDefined();
        expect(await ui.find({ type: 'Button', text: 'Install its own node_modules' })).toBeUndefined();
        await ui.unmount();
    });

    test('a link that still fits says nothing', async ($, on) => {
        const ui = await mount($, on, { repo: '/repo', base: 'main', worktrees: [worktree], overlaps: [], services: [], config });
        expect(await ui.find({ type: 'Text', text: /differ from the main checkout's/ })).toBeUndefined();
        await ui.unmount();
    });
});

describe('actions', () => {
    const { config } = parseConfig(JSON.stringify({ actions: [{ name: 'iPad', run: 'make ipad' }] }));
    const key = `action:iPad:${worktree.path}`;
    const shown = { repo: '/repo', base: 'main', worktrees: [worktree], overlaps: [], services: [] };

    test('each is a button on the worktree', async ($, on) => {
        const ui = await mount($, on, { ...shown, config });
        expect(await ui.find({ type: 'Button', key, text: 'iPad' })).toBeDefined();
        await ui.unmount();
    });

    test('a config kept from before there were actions has none', async ($, on) => {
        const { actions, ...older } = config;
        const ui = await mount($, on, { ...shown, config: older });
        expect(await ui.find({ type: 'Button', key })).toBeUndefined();
        await ui.unmount();
    });
});
