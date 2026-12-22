import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => { store.clear(); },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
  };
}

describe('shell state persistence', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', makeMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores stale railPinned in outpost.shell localStorage while preserving sidebarOpen', async () => {
    localStorage.setItem(
      'outpost.shell',
      JSON.stringify({ state: { railPinned: true, sidebarOpen: false }, version: 0 }),
    );

    const { useShellState } = await import('./state');
    const state = useShellState.getState() as unknown as Record<string, unknown>;

    expect(state.sidebarOpen).toBe(false);
    expect('railPinned' in state).toBe(false);
    expect('toggleRail' in state).toBe(false);

    // Updating sidebarOpen rewrites persisted storage with only sidebarOpen.
    useShellState.getState().setSidebarOpen(true);
    const saved = JSON.parse(localStorage.getItem('outpost.shell') ?? '{}') as { state?: Record<string, unknown> };
    expect(saved.state).toEqual({ sidebarOpen: true });
  });

  it('falls back safely when outpost.shell holds only retired or malformed keys', async () => {
    localStorage.setItem(
      'outpost.shell',
      JSON.stringify({ state: { railPinned: true, sidebarOpen: 'invalid' }, version: 0 }),
    );

    const { useShellState } = await import('./state');
    const state = useShellState.getState() as unknown as Record<string, unknown>;

    expect(state.sidebarOpen).toBe(true);
    expect('railPinned' in state).toBe(false);
  });
});
