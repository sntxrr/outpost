import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { PHONE_MEDIA_QUERY } from '../lib/phone';
import { appearanceKey, appearanceSyncKey, schemeQuery, type Appearance } from './theme';
import {
  applyAppearance,
  applyServerAppearance,
  attachAppearanceListeners,
  isAppearanceSyncEnabled,
  readAppliedAppearance,
  setAppearanceSyncEnabled,
} from './use-appearance';
import {
  createAppearanceMutationOptions,
  getAppearanceQueueSnapshot,
  normalizeAppearance,
  queueAppearancePick,
  resetAppearanceMutationStoreForTests,
  resolveChosenAppearance,
  subscribeAppearanceQueue,
} from './use-appearance-mutation';

type Preferences = components['schemas']['Preferences'];

function makePreferences(overrides: Partial<Preferences> = {}): Preferences {
  return {
    theme: 'graphite',
    mode: 'system',
    surface: 'inset',
    badge_mode: 'dot',
    drive_layout: 'list',
    drive_root_layout: 'default',
    notes_layout: 'compact',
    notes_sort: 'modified',
    notes_editor_width: 'standard',
    notes_attachment_destination: { location: 'note_folder' },
    notes_auto_update_links: true,
    notes_attachment_syntax: 'wiki',
    calendar_week_start: 'sunday',
    calendar_time_format: '12h',
    calendar_timezone: '',
    date_format: 'auto',
    calendar_birthdays_enabled: true,
    calendar_birthdays_visible: true,
    calendar_birthdays_dav_exposed: true,
    calendar_tasks_enabled: true,
    calendar_tasks_visible: true,
    calendar_tasks_dav_exposed: true,
    calendar_desktop_notifications: false,
    calendar_auto_apply_trusted_mail_updates: false,
    mail_layout: 'right_split',
    mail_density: 'compact',
    mail_conversation_grouping: true,
    mail_mark_read_delay: 'short_pause',
    mail_mark_read_on_trash: true,
    mail_mark_read_on_archive: true,
    mail_mark_read_on_move: false,
    mail_undo_send_seconds: 5,
    mail_inline_image_size: 'large',
    mail_send_checks_enabled: true,
    mail_suggest_follow_up: true,
    mail_badge_mode: 'dot',
    mail_tab_title_count: false,
    mail_desktop_notifications: false,
    mail_followup_desktop_notifications: false,
    mail_hidden_views: [],
    mail_purchases_include_shipping: true,
    tasks_auto_archive: '2w',
    tasks_default_timed_reminder: 'at_time',
    tasks_default_date_reminder: 'none',
    tasks_date_reminder_time: '09:00',
    tasks_float_shown: true,
    tasks_float_source: 'today',
    tasks_desktop_notifications: false,
    tasks_badge_mode: 'dot',
    workbench_task_scope: 'columns',
    workbench_task_columns: [],
    workbench_task_tags: [],
    show_hidden_files: false,
    external_lookups_enabled: true,
    shortcuts: {},
    etag: '"preferences-1"',
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
}

function okResult(data: Preferences) {
  return { response: new Response(null, { status: 200 }), data };
}

function conflictResult() {
  return {
    response: new Response(null, { status: 412 }),
    error: { code: 'precondition_failed', detail: 'preferences have changed' },
  };
}

function errorResult(status = 500, detail = 'internal error') {
  return {
    response: new Response(null, { status }),
    error: { code: 'internal_error', detail },
  };
}

function createCaller(
  queryClient: QueryClient,
  userID: string,
  deps: {
    patchPreferences: NonNullable<Parameters<typeof createAppearanceMutationOptions>[2]>['patchPreferences'];
    apply: (appearance: Appearance) => void;
    readApplied: () => Appearance;
    onError?: (message: string) => void;
  },
) {
  const observer = new MutationObserver(
    queryClient,
    createAppearanceMutationOptions(queryClient, userID, deps),
  );
  return {
    pick(patch: Partial<Appearance>) {
      let pending: Promise<Preferences | undefined> | undefined;
      queueAppearancePick(
        queryClient,
        userID,
        patch,
        () => {
          pending = observer.mutate(undefined).catch(() => undefined);
        },
        { apply: deps.apply, readApplied: deps.readApplied },
      );
      return pending!;
    },
  };
}

afterEach(() => {
  resetAppearanceMutationStoreForTests();
  vi.unstubAllGlobals();
});

describe('useAppearanceMutation shared queue & ETag serialization', () => {
  it('serializes concurrent picks from User Menu and Appearance Settings using the latest ETag with zero 412 races', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-1';
    const initial = makePreferences({ theme: 'graphite', mode: 'system', surface: 'inset', etag: '"preferences-1"' });
    queryClient.setQueryData(preferencesQuery(userID).queryKey, initial);

    const applied: Appearance[] = [];
    const requests: Array<{
      ifMatch?: string;
      body: Partial<Appearance>;
      deferred: ReturnType<typeof createDeferred<ReturnType<typeof okResult>>>;
    }> = [];

    const patchPreferences = vi.fn((input: { ifMatch?: string; body: Partial<Appearance> }) => {
      const deferred = createDeferred<ReturnType<typeof okResult>>();
      requests.push({ ...input, deferred });
      return deferred.promise;
    });

    const sharedDeps = {
      patchPreferences,
      apply: (next: Appearance) => applied.push(next),
      readApplied: () => ({ theme: 'graphite' as const, mode: 'system' as const, surface: 'inset' as const }),
    };

    // Simulate AppearanceSettings and UserMenu both mounted at once for the same user.
    const settingsSurface = createCaller(queryClient, userID, sharedDeps);
    const userMenuSurface = createCaller(queryClient, userID, sharedDeps);

    const p1 = settingsSurface.pick({ theme: 'cobalt' });
    expect(applied).toEqual([{ theme: 'cobalt', mode: 'system', surface: 'inset' }]);
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({ theme: 'cobalt' });

    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.ifMatch).toBe('"preferences-1"');
    expect(requests[0]!.body).toEqual({ theme: 'cobalt' });

    // While PATCH #1 is in flight, UserMenu switches mode to dark.
    const p2 = userMenuSurface.pick({ mode: 'dark' });
    expect(applied[applied.length - 1]).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'inset' });
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({ theme: 'cobalt', mode: 'dark' });
    expect(requests).toHaveLength(1);

    // Resolve PATCH #1 with new ETag "preferences-2".
    const afterFirst = makePreferences({ theme: 'cobalt', mode: 'system', surface: 'inset', etag: '"preferences-2"' });
    requests[0]!.deferred.resolve(okResult(afterFirst));
    await p1;

    // Cache keeps the still-pending mode:'dark' so WorkspaceChrome never flashes back to system.
    expect(queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey)).toMatchObject({
      theme: 'cobalt',
      mode: 'dark',
      etag: '"preferences-2"',
    });

    // Mutation #2 now starts with the fresh ETag from PATCH #1 (proving strict serialization).
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.ifMatch).toBe('"preferences-2"');
    expect(requests[1]!.body).toEqual({ mode: 'dark' });

    const afterSecond = makePreferences({ theme: 'cobalt', mode: 'dark', surface: 'inset', etag: '"preferences-3"' });
    requests[1]!.deferred.resolve(okResult(afterSecond));
    await p2;

    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({});
    expect(queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey)).toEqual(afterSecond);
    expect(applied[applied.length - 1]).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'inset' });
  });

  it('coalesces rapid mode toggles without sending redundant PATCH requests', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-coalesce';
    queryClient.setQueryData(
      preferencesQuery(userID).queryKey,
      makePreferences({ mode: 'system', etag: '"preferences-1"' }),
    );

    const requests: Array<{
      ifMatch?: string;
      body: Partial<Appearance>;
      deferred: ReturnType<typeof createDeferred<ReturnType<typeof okResult>>>;
    }> = [];
    const patchPreferences = vi.fn((input: { ifMatch?: string; body: Partial<Appearance> }) => {
      const deferred = createDeferred<ReturnType<typeof okResult>>();
      requests.push({ ...input, deferred });
      return deferred.promise;
    });

    const caller = createCaller(queryClient, userID, {
      patchPreferences,
      apply: vi.fn(),
      readApplied: () => ({ theme: 'graphite', mode: 'system', surface: 'inset' }),
    });

    const p1 = caller.pick({ mode: 'dark' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    // Toggle light -> dark while the first 'dark' PATCH is still in flight.
    const p2 = caller.pick({ mode: 'light' });
    const p3 = caller.pick({ mode: 'dark' });

    requests[0]!.deferred.resolve(okResult(makePreferences({ mode: 'dark', etag: '"preferences-2"' })));
    await Promise.all([p1, p2, p3]);

    // Because unsaved.mode already matched body.mode ('dark'), queued mutations #2 and #3 short-circuit.
    expect(patchPreferences).toHaveBeenCalledTimes(1);
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({});
  });

  it('falls back gracefully before preferences load, omits If-Match, and populates cache from PATCH', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-preload';
    const applied: Appearance[] = [];

    const readApplied = () => ({ theme: 'nordic' as const, mode: 'light' as const, surface: 'flat' as const });
    const requests: Array<{ ifMatch?: string; body: Partial<Appearance> }> = [];
    let rev = 1;
    const patchPreferences = vi.fn(async (input: { ifMatch?: string; body: Partial<Appearance> }) => {
      requests.push(input);
      rev += 1;
      return okResult(
        makePreferences({
          theme: 'nordic',
          surface: 'flat',
          mode: input.body.mode ?? 'light',
          etag: `"preferences-${rev}"`,
        }),
      );
    });

    // Before preferencesQuery resolves, resolveChosenAppearance uses cached/applied appearance.
    expect(resolveChosenAppearance(undefined, {}, readApplied)).toEqual({
      theme: 'nordic',
      mode: 'light',
      surface: 'flat',
    });

    const caller = createCaller(queryClient, userID, {
      patchPreferences,
      apply: (next) => applied.push(next),
      readApplied,
    });

    await caller.pick({ mode: 'dark' });

    expect(requests[0]).toEqual({ ifMatch: undefined, body: { mode: 'dark' } });
    expect(applied[0]).toEqual({ theme: 'nordic', mode: 'dark', surface: 'flat' });
    expect(queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey)?.etag).toBe('"preferences-2"');

    // A follow-up pick now includes the ETag populated by the first PATCH.
    await caller.pick({ mode: 'system' });
    expect(requests[1]).toEqual({ ifMatch: '"preferences-2"', body: { mode: 'system' } });
  });

  it('reverts optimistic appearance, notifies subscribers, and invalidates preferences on 412 conflict', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-412';
    const initial = makePreferences({ theme: 'cobalt', mode: 'light', surface: 'hybrid', etag: '"preferences-5"' });
    queryClient.setQueryData(preferencesQuery(userID).queryKey, initial);

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const applied: Appearance[] = [];
    const onError = vi.fn();
    const listener = vi.fn();
    const unsubscribe = subscribeAppearanceQueue(userID, listener);

    const d1 = createDeferred<ReturnType<typeof conflictResult>>();
    const patchPreferences = vi.fn(() => d1.promise);

    const caller = createCaller(queryClient, userID, {
      patchPreferences,
      apply: (next) => applied.push(next),
      readApplied: () => normalizeAppearance(initial),
      onError,
    });

    const p1 = caller.pick({ mode: 'dark' });
    await vi.waitFor(() => expect(patchPreferences).toHaveBeenCalledTimes(1));
    // Queue another pick before the 412 lands; it must be abandoned rather than sending a stale PATCH.
    const p2 = caller.pick({ mode: 'system' });

    d1.resolve(conflictResult());
    await Promise.all([p1, p2]);

    expect(patchPreferences).toHaveBeenCalledTimes(1);
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({});
    expect(onError).toHaveBeenCalledWith('Appearance changed in another session. Try again.');
    expect(applied[applied.length - 1]).toEqual({ theme: 'cobalt', mode: 'light', surface: 'hybrid' });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: preferencesQuery(userID).queryKey });
    expect(listener).toHaveBeenCalled();

    unsubscribe();
  });

  it('keeps freshly refetched server data when a second save in a burst hits 412', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-burst-412';
    const initial = makePreferences({ theme: 'graphite', mode: 'system', surface: 'inset', etag: '"preferences-1"' });
    const confirmedFirst = makePreferences({ theme: 'cobalt', mode: 'system', surface: 'inset', etag: '"preferences-2"' });
    const remoteUpdate = makePreferences({ theme: 'nordic', mode: 'light', surface: 'flat', etag: '"preferences-3"' });

    queryClient.setQueryData(preferencesQuery(userID).queryKey, initial);
    const activeObserver = new QueryObserver(queryClient, {
      queryKey: preferencesQuery(userID).queryKey,
      queryFn: async () => remoteUpdate,
      staleTime: Infinity,
    });
    const unsubscribeQuery = activeObserver.subscribe(() => undefined);

    const applied: Appearance[] = [];
    const onError = vi.fn();
    const d1 = createDeferred<ReturnType<typeof okResult>>();
    const d2 = createDeferred<ReturnType<typeof conflictResult>>();
    const patchPreferences = vi
      .fn()
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);

    const caller = createCaller(queryClient, userID, {
      patchPreferences,
      apply: (next) => applied.push(next),
      readApplied: () => normalizeAppearance(initial),
      onError,
    });

    try {
      const p1 = caller.pick({ theme: 'cobalt' });
      await vi.waitFor(() => expect(patchPreferences).toHaveBeenCalledTimes(1));
      const p2 = caller.pick({ mode: 'dark' });

      d1.resolve(okResult(confirmedFirst));
      await p1;

      await vi.waitFor(() => expect(patchPreferences).toHaveBeenCalledTimes(2));
      d2.resolve(conflictResult());
      await p2;

      // Fresh remoteUpdate (e3) from the 412 refetch must NOT be overwritten by older confirmedFirst (e2).
      expect(queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey)).toEqual(remoteUpdate);
      expect(applied[applied.length - 1]).toEqual({ theme: 'nordic', mode: 'light', surface: 'flat' });
      expect(onError).toHaveBeenCalledWith('Appearance changed in another session. Try again.');
    } finally {
      unsubscribeQuery();
    }
  });

  it('reverts only the failed second patch while keeping the confirmed first patch in cache', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-partial-fail';
    const initial = makePreferences({ theme: 'graphite', mode: 'system', surface: 'inset', etag: '"preferences-1"' });
    queryClient.setQueryData(preferencesQuery(userID).queryKey, initial);

    const applied: Appearance[] = [];
    const onError = vi.fn();
    const d1 = createDeferred<ReturnType<typeof okResult>>();
    const d2 = createDeferred<ReturnType<typeof errorResult>>();
    const patchPreferences = vi
      .fn()
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);

    const caller = createCaller(queryClient, userID, {
      patchPreferences,
      apply: (next) => applied.push(next),
      readApplied: () => normalizeAppearance(initial),
      onError,
    });

    const p1 = caller.pick({ theme: 'nordic' });
    await vi.waitFor(() => expect(patchPreferences).toHaveBeenCalledTimes(1));
    const p2 = caller.pick({ mode: 'dark' });

    const confirmedFirst = makePreferences({ theme: 'nordic', mode: 'system', surface: 'inset', etag: '"preferences-2"' });
    d1.resolve(okResult(confirmedFirst));
    await p1;

    await vi.waitFor(() => expect(patchPreferences).toHaveBeenCalledTimes(2));
    d2.resolve(errorResult(500, 'save failed'));
    await p2;

    expect(queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey)).toEqual(confirmedFirst);
    expect(applied[applied.length - 1]).toEqual({ theme: 'nordic', mode: 'system', surface: 'inset' });
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({});
    expect(onError).toHaveBeenCalledWith('save failed');
  });

  it('reverts to pre-load fallback appearance when a pre-load PATCH fails', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-preload-fail';
    const applied: Appearance[] = [];
    const onError = vi.fn();
    const fallback: Appearance = { theme: 'stone', mode: 'light', surface: 'flat' };

    const caller = createCaller(queryClient, userID, {
      patchPreferences: vi.fn(async () => errorResult(503, 'service unavailable')),
      apply: (next) => applied.push(next),
      readApplied: () => fallback,
      onError,
    });

    await caller.pick({ mode: 'dark' });

    expect(applied).toEqual([
      { theme: 'stone', mode: 'dark', surface: 'flat' },
      fallback,
    ]);
    expect(getAppearanceQueueSnapshot(userID).pending).toEqual({});
    expect(onError).toHaveBeenCalledWith('service unavailable');
  });

  it('keeps pending queues isolated across users and prunes idle queues after unsubscribe', async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(preferencesQuery('user-a').queryKey, makePreferences({ mode: 'system' }));
    queryClient.setQueryData(preferencesQuery('user-b').queryKey, makePreferences({ mode: 'light' }));

    const unsubscribeA = subscribeAppearanceQueue('user-a', () => undefined);
    const dA = createDeferred<ReturnType<typeof okResult>>();
    const callerA = createCaller(queryClient, 'user-a', {
      patchPreferences: vi.fn(() => dA.promise),
      apply: vi.fn(),
      readApplied: () => ({ theme: 'graphite', mode: 'system', surface: 'inset' }),
    });

    const pA = callerA.pick({ mode: 'dark' });
    expect(getAppearanceQueueSnapshot('user-a').pending).toEqual({ mode: 'dark' });
    expect(getAppearanceQueueSnapshot('user-a').pickVersion).toBe(1);
    expect(getAppearanceQueueSnapshot('user-b').pending).toEqual({});
    expect(getAppearanceQueueSnapshot('user-b').pickVersion).toBe(0);

    dA.resolve(okResult(makePreferences({ mode: 'dark', etag: '"preferences-2"' })));
    await pA;
    unsubscribeA();

    // After settling and unsubscribing, the queue prunes cleanly back to the empty snapshot.
    expect(getAppearanceQueueSnapshot('user-a')).toEqual({ pending: {}, pickVersion: 0 });
  });

  it('never flashes resolved appearance back to the old cached value while cancelQueries awaits after PATCH', async () => {
    const queryClient = createTestQueryClient();
    const userID = 'user-no-flash';
    const initial = makePreferences({ theme: 'graphite', mode: 'system', surface: 'inset', etag: '"preferences-1"' });
    const confirmed = makePreferences({ theme: 'cobalt', mode: 'system', surface: 'inset', etag: '"preferences-2"' });
    queryClient.setQueryData(preferencesQuery(userID).queryKey, initial);

    const cancelGate = createDeferred<void>();
    const postPatchCancelStarted = createDeferred<void>();
    const origCancel = queryClient.cancelQueries.bind(queryClient);
    let patchResolved = false;
    let heldPostPatchCancel = false;
    vi.spyOn(queryClient, 'cancelQueries').mockImplementation((...args) => {
      // Hold the first cancelQueries call after PATCH resolves to observe intermediate snapshots.
      if (patchResolved && !heldPostPatchCancel) {
        heldPostPatchCancel = true;
        postPatchCancelStarted.resolve();
        return cancelGate.promise.then(() => origCancel(...args));
      }
      return origCancel(...args);
    });

    const observedThemes: string[] = [];
    const unsubscribe = subscribeAppearanceQueue(userID, () => {
      const cached = queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey);
      const pending = getAppearanceQueueSnapshot(userID).pending;
      observedThemes.push(resolveChosenAppearance(cached, pending).theme);
    });

    const caller = createCaller(queryClient, userID, {
      patchPreferences: vi.fn(async () => {
        patchResolved = true;
        return okResult(confirmed);
      }),
      apply: vi.fn(),
      readApplied: () => normalizeAppearance(initial),
    });

    try {
      const p = caller.pick({ theme: 'cobalt' });
      await postPatchCancelStarted.promise;
      // While post-PATCH cancelQueries is pending, resolved theme must still be cobalt (never flashed to graphite).
      const duringCancel = resolveChosenAppearance(
        queryClient.getQueryData<Preferences>(preferencesQuery(userID).queryKey),
        getAppearanceQueueSnapshot(userID).pending,
      );
      expect(duringCancel.theme).toBe('cobalt');

      cancelGate.resolve();
      await p;
      expect(observedThemes).not.toContain('graphite');
      expect(observedThemes.every((theme) => theme === 'cobalt')).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});

function createAppearanceBrowserEnv(initial: {
  width: number;
  height: number;
  coarse: boolean;
  dark: boolean;
  stored?: string | null;
}) {
  let state = {
    width: initial.width,
    height: initial.height,
    coarse: initial.coarse,
    dark: initial.dark,
  };
  const storageMap = new Map<string, string>();
  if (initial.stored != null) storageMap.set(appearanceKey, initial.stored);

  const localStorage = {
    getItem: (key: string) => (storageMap.has(key) ? storageMap.get(key)! : null),
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => storageMap.clear(),
  };

  const evaluateQuery = (query: string) => {
    if (query === schemeQuery) return state.dark;
    if (query === PHONE_MEDIA_QUERY) {
      return state.width < 768 || (state.height < 500 && state.coarse);
    }
    throw new Error(`unexpected matchMedia query: ${query}`);
  };

  const mediaListeners = new Map<string, Set<() => void>>();
  const windowListeners = new Map<string, Set<(event: StorageEvent) => void>>();

  const matchMedia = vi.fn((query: string): MediaQueryList => {
    let set = mediaListeners.get(query);
    if (!set) {
      set = new Set();
      mediaListeners.set(query, set);
    }
    return {
      media: query,
      get matches() {
        return evaluateQuery(query);
      },
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') set.add(listener as () => void);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') set.delete(listener as () => void);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as MediaQueryList;
  });

  const win = {
    matchMedia,
    addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: StorageEvent) => void) => {
      windowListeners.get(type)?.delete(listener);
    },
  };

  const dataset: Record<string, string> = {};
  const doc = { documentElement: { dataset }, head: null, body: null };

  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('window', win);
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('document', doc);

  function update(patch: Partial<typeof state>) {
    const prev = new Map<string, boolean>();
    for (const query of mediaListeners.keys()) prev.set(query, evaluateQuery(query));
    state = { ...state, ...patch };
    for (const [query, set] of mediaListeners.entries()) {
      if (evaluateQuery(query) !== prev.get(query)) {
        for (const listener of [...set]) listener();
      }
    }
  }

  return {
    dataset,
    localStorage,
    update,
    mediaListenerCount: (query: string) => mediaListeners.get(query)?.size ?? 0,
    storageListenerCount: () => windowListeners.get('storage')?.size ?? 0,
  };
}

describe('phone viewport appearance application and persistence', () => {
  it('updates data-surface live across wide, narrow, short-with-touch, and color-scheme transitions without overwriting saved preference', () => {
    const env = createAppearanceBrowserEnv({
      width: 1280,
      height: 800,
      coarse: false,
      dark: false,
      stored: JSON.stringify({ theme: 'cobalt', mode: 'system', surface: 'hybrid' }),
    });

    const detach = attachAppearanceListeners();
    try {
      expect(env.mediaListenerCount(schemeQuery)).toBe(1);
      expect(env.mediaListenerCount(PHONE_MEDIA_QUERY)).toBe(1);
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'light', surface: 'hybrid' });

      // Narrow upright phone viewport -> data-surface switches to "phone".
      env.update({ width: 390, height: 844, coarse: true });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'light', surface: 'phone' });
      expect(readAppliedAppearance()).toEqual({ theme: 'cobalt', mode: 'system', surface: 'hybrid' });

      // Rotate to landscape touch phone (844x390, coarse) -> remains "phone".
      env.update({ width: 844, height: 390, coarse: true });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'light', surface: 'phone' });

      // System color scheme flips to dark while on phone -> mode updates, surface stays "phone".
      env.update({ dark: true });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'phone' });

      // Short desktop window (1024x420, fine pointer) -> NOT phone, restores saved "hybrid".
      env.update({ width: 1024, height: 420, coarse: false });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'hybrid' });

      // Tablet portrait (768x1024, coarse) -> NOT phone, stays "hybrid".
      env.update({ width: 768, height: 1024, coarse: true });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'hybrid' });
    } finally {
      detach();
    }

    expect(env.mediaListenerCount(schemeQuery)).toBe(0);
    expect(env.mediaListenerCount(PHONE_MEDIA_QUERY)).toBe(0);
    expect(env.storageListenerCount()).toBe(0);
  });

  it.each(['hybrid', 'flat'] as const)(
    'preserves saved %s surface when changing theme and color mode on a phone (both pre-load and after preferences load)',
    async (savedSurface) => {
      const env = createAppearanceBrowserEnv({
        width: 390,
        height: 844,
        coarse: true,
        dark: false,
        stored: JSON.stringify({ theme: 'graphite', mode: 'system', surface: savedSurface }),
      });

      const detach = attachAppearanceListeners();
      try {
        expect(env.dataset).toEqual({ theme: 'graphite', mode: 'light', surface: 'phone' });

        const queryClient = createTestQueryClient();
        const userID = `phone-user-${savedSurface}`;
        const requests: Array<{ ifMatch?: string; body: Partial<Appearance> }> = [];
        let rev = 1;
        let serverPrefs = makePreferences({
          theme: 'graphite',
          mode: 'system',
          surface: savedSurface,
          etag: '"preferences-1"',
        });

        const patchPreferences = vi.fn(async (input: { ifMatch?: string; body: Partial<Appearance> }) => {
          requests.push(input);
          rev += 1;
          serverPrefs = makePreferences({
            ...serverPrefs,
            ...input.body,
            etag: `"preferences-${rev}"`,
          });
          return okResult(serverPrefs);
        });

        const caller = createCaller(queryClient, userID, {
          patchPreferences,
          apply: applyAppearance,
          readApplied: readAppliedAppearance,
        });

        // Pick mode before preferencesQuery has populated cache (uses readAppliedAppearance fallback).
        await caller.pick({ mode: 'dark' });
        expect(requests[0]!.body).toEqual({ mode: 'dark' });
        expect(env.dataset).toEqual({ theme: 'graphite', mode: 'dark', surface: 'phone' });
        expect(JSON.parse(env.localStorage.getItem(appearanceKey)!)).toEqual({
          theme: 'graphite',
          mode: 'dark',
          surface: savedSurface,
        });
        expect(readAppliedAppearance()).toEqual({
          theme: 'graphite',
          mode: 'dark',
          surface: savedSurface,
        });

        // Pick theme after preferencesQuery cache is populated.
        await caller.pick({ theme: 'nordic' });
        expect(requests[1]!.body).toEqual({ theme: 'nordic' });
        expect(env.dataset).toEqual({ theme: 'nordic', mode: 'dark', surface: 'phone' });
        expect(JSON.parse(env.localStorage.getItem(appearanceKey)!)).toEqual({
          theme: 'nordic',
          mode: 'dark',
          surface: savedSurface,
        });

        // Leaving phone viewport immediately applies the untouched saved Surface style.
        env.update({ width: 1280, height: 800, coarse: false });
        expect(env.dataset).toEqual({ theme: 'nordic', mode: 'dark', surface: savedSurface });
      } finally {
        detach();
      }
    },
  );

  it('preserves local theme and mode on server updates when appearance sync is opted out', () => {
    const env = createAppearanceBrowserEnv({
      width: 1280,
      height: 800,
      coarse: false,
      dark: false,
      stored: JSON.stringify({ theme: 'tokyo-night', mode: 'dark', surface: 'inset' }),
    });
    const detach = attachAppearanceListeners();

    try {
      expect(isAppearanceSyncEnabled()).toBe(true);

      setAppearanceSyncEnabled(false);
      expect(isAppearanceSyncEnabled()).toBe(false);
      expect(env.localStorage.getItem(appearanceSyncKey)).toBe('0');

      // Server update from another device (e.g. phone switched to Cobalt Light) must NOT
      // clobber this browser's local theme/mode, while still applying desktop surface.
      applyServerAppearance({ theme: 'cobalt', mode: 'light', surface: 'flat' });
      expect(env.dataset).toEqual({ theme: 'tokyo-night', mode: 'dark', surface: 'flat' });
      expect(readAppliedAppearance()).toEqual({
        theme: 'tokyo-night',
        mode: 'dark',
        surface: 'flat',
      });

      // Re-enabling sync applies server theme and mode immediately.
      setAppearanceSyncEnabled(true);
      expect(isAppearanceSyncEnabled()).toBe(true);
      expect(env.localStorage.getItem(appearanceSyncKey)).toBeNull();

      applyServerAppearance({ theme: 'cobalt', mode: 'light', surface: 'flat' });
      expect(env.dataset).toEqual({ theme: 'cobalt', mode: 'light', surface: 'flat' });
    } finally {
      setAppearanceSyncEnabled(true);
      detach();
    }
  });
});
