import { expect, test } from 'claude-code/testing';

// The tile's prompt-cache dot: the time left on the session in a worktree,
// and the details revealed on hover.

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
    isServing: false,
    isPortTakenElsewhere: false,
    changed: 0,
    ahead: 0,
    lastCommit: '',
    lastCommitWhen: '',
    lastCommitAt: NOW,
    behind: 0,
    touched: [],
    conflictsWithBase: [],
};

const session = (minutesAgo: number) => ({
    id: 'other',
    cwd: worktree.path,
    label: 'Fix the lamps',
    isWorking: false,
    updatedAt: NOW,
    cache: {
        at: NOW - minutesAgo * 60_000,
        ttlMs: 60 * 60_000,
        model: 'claude-opus-5-5',
        context: 289_000,
        read: 280_000,
        written: 9_000,
    },
});

// Values as the pane's atoms keep them: under their shape tag.
const seeded = (minutesAgo: number) => ({
    overview: {
        shape: 'overview-5',
        value: { base: 'main', worktrees: [worktree], overlaps: [], services: [] },
    },
    sessions: { shape: 'sessions-1', value: [session(minutesAgo)] },
});

for (const [minutesAgo, dot, color] of [
    [0, '● 1h', 'success'],
    [50, '● 10m', 'warning'],
    [57, '● 3m', 'error'],
    [75, '○ 0m', 'subtle'],
] as const) {
    test(`a cache written ${minutesAgo} minutes ago reads ${dot}`, async ($, on) => {
        const stored = seeded(minutesAgo) as Record<string, unknown>;
        on('state.get', (_, e, next) =>
            stored[e.key] ? { value: { value: stored[e.key], version: 1 } } : next(e)
        );
        on('store.get', () => ({ value: undefined }));
        on('clock.now', () => ({ value: NOW }));
        on('session.id', () => ({ value: 'me' }));

        const ui = await $.ui.mount({ ...PANE, surface: 'desktop' });
        const pill = await ui.find({ type: 'Text', text: dot });
        expect(pill?.props.color).toBe(color);

        const details = await ui.find({ type: 'Text', text: /Fix the lamps/ });
        expect(details?.text).toContain('289k context');
        expect(details?.text).toContain('97% read from the cache');
        expect(details?.text).toContain('opus-5-5');
        await ui.unmount();
    });
}
