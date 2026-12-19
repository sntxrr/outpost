import {
  useMutation,
  useQuery,
  useQueryClient,
  type MutationOptions,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { recordQuerySeq } from '../api/query-seq';
import { bootstrapAppearance, themeIDs, type Appearance, type ModePref } from './theme';
import {
  applyAppearance,
  applyServerAppearance,
  isAppearanceSyncEnabled,
  readAppliedAppearance,
  setAppearanceSyncEnabled,
  useAppearanceSyncEnabled,
  useAppliedAppearance,
} from './use-appearance';

export type { Appearance, ModePref } from './theme';

type Preferences = components['schemas']['Preferences'];
type PreferencePatchResult = {
  response: Response;
  data?: Preferences;
  error?: unknown;
};

export interface AppearanceMutationDeps {
  patchPreferences?: (input: {
    ifMatch?: string;
    body: Partial<Appearance>;
  }) => Promise<PreferencePatchResult>;
  apply?: (appearance: Appearance) => void;
  readApplied?: () => Appearance;
  onError?: (message: string) => void;
}

export interface AppearanceQueueSnapshot {
  readonly pending: Readonly<Partial<Appearance>>;
  readonly pickVersion: number;
}

interface UserAppearanceQueue {
  unsaved: Partial<Appearance>;
  pickVersion: number;
  lastConfirmed: Preferences | undefined;
  rollbackAppearance: Appearance | undefined;
  snapshot: AppearanceQueueSnapshot;
  listeners: Set<() => void>;
}

const CONFLICT_MESSAGE = 'Appearance changed in another session. Try again.';
const EMPTY_SNAPSHOT: AppearanceQueueSnapshot = Object.freeze({
  pending: Object.freeze({}),
  pickVersion: 0,
});

class AppearanceConflictError extends Error {
  constructor() {
    super(CONFLICT_MESSAGE);
    this.name = 'AppearanceConflictError';
  }
}

const queues = new Map<string, UserAppearanceQueue>();

export function appearanceMutationKey(userID: string) {
  return ['settings', 'appearance', userID] as const;
}

export function appearanceMutationScope(userID: string) {
  return { id: appearanceMutationKey(userID).join(':') };
}

export function normalizeAppearance(
  prefs: Pick<Preferences, 'theme' | 'mode' | 'surface'>,
): Appearance {
  return bootstrapAppearance(
    { dataset: {} },
    () => JSON.stringify({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface }),
    false,
    themeIDs,
  );
}

function getOrCreateQueue(userID: string): UserAppearanceQueue {
  let queue = queues.get(userID);
  if (!queue) {
    queue = {
      unsaved: {},
      pickVersion: 0,
      lastConfirmed: undefined,
      rollbackAppearance: undefined,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
    };
    queues.set(userID, queue);
  }
  return queue;
}

function maybePruneQueue(userID: string) {
  const queue = queues.get(userID);
  if (!queue) return;
  if (
    queue.listeners.size === 0
    && Object.keys(queue.unsaved).length === 0
    && queue.lastConfirmed === undefined
    && queue.rollbackAppearance === undefined
  ) {
    queues.delete(userID);
  }
}

function publishQueue(queue: UserAppearanceQueue) {
  queue.snapshot = {
    pending: { ...queue.unsaved },
    pickVersion: queue.pickVersion,
  };
  for (const listener of [...queue.listeners]) {
    if (queue.listeners.has(listener)) listener();
  }
}

export function getAppearanceQueueSnapshot(userID: string): AppearanceQueueSnapshot {
  return queues.get(userID)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function subscribeAppearanceQueue(userID: string, listener: () => void): () => void {
  const queue = getOrCreateQueue(userID);
  queue.listeners.add(listener);
  return () => {
    queue.listeners.delete(listener);
    maybePruneQueue(userID);
  };
}

export function resetAppearanceMutationStoreForTests() {
  queues.clear();
}

async function defaultPatchPreferences({
  ifMatch,
  body,
}: {
  ifMatch?: string;
  body: Partial<Appearance>;
}): Promise<PreferencePatchResult> {
  return apiClient.PATCH('/api/v1/me/preferences', {
    ...(ifMatch ? { params: { header: { 'If-Match': ifMatch } } } : {}),
    body,
  });
}

export function resolveChosenAppearance(
  prefs: Pick<Preferences, 'theme' | 'mode' | 'surface'> | undefined,
  pending: Readonly<Partial<Appearance>>,
  readApplied: () => Appearance = readAppliedAppearance,
): Appearance {
  const base = prefs ? normalizeAppearance(prefs) : readApplied();
  return { ...base, ...pending };
}

export function queueAppearancePick(
  queryClient: QueryClient,
  userID: string,
  patch: Partial<Appearance>,
  mutate: () => void,
  deps?: Pick<AppearanceMutationDeps, 'apply' | 'readApplied'>,
) {
  const apply = deps?.apply ?? applyAppearance;
  const readApplied = deps?.readApplied ?? readAppliedAppearance;
  const { queryKey } = preferencesQuery(userID);
  const queue = getOrCreateQueue(userID);
  const prefs = queryClient.getQueryData<Preferences>(queryKey);
  const base = prefs ? normalizeAppearance(prefs) : readApplied();

  if (Object.keys(queue.unsaved).length === 0) {
    queue.rollbackAppearance = base;
  }
  const next: Appearance = { ...base, ...queue.unsaved, ...patch };
  queue.unsaved = { ...queue.unsaved, ...patch };
  queue.pickVersion += 1;
  publishQueue(queue);
  apply(next);
  // Cancel any in-flight GET /me/preferences so a stale response cannot flash
  // an older appearance while this PATCH is in flight. If this runs before the
  // initial GET finishes, PATCH omits If-Match and its response populates the
  // full Preferences cache entry (or invalidates on error).
  void queryClient.cancelQueries({ queryKey });
  mutate();
}

export function createAppearanceMutationOptions(
  queryClient: QueryClient,
  userID: string,
  deps?: AppearanceMutationDeps,
): MutationOptions<Preferences | undefined, Error, void> {
  const patchPreferences = deps?.patchPreferences ?? defaultPatchPreferences;
  const apply = deps?.apply ?? applyServerAppearance;
  const { queryKey } = preferencesQuery(userID);
  const mutationKey = appearanceMutationKey(userID);
  const scope = appearanceMutationScope(userID);

  return {
    mutationKey,
    scope,
    mutationFn: async () => {
      const queue = getOrCreateQueue(userID);
      if (!isAppearanceSyncEnabled()) {
        if (queue.unsaved.theme !== undefined || queue.unsaved.mode !== undefined) {
          delete queue.unsaved.theme;
          delete queue.unsaved.mode;
          publishQueue(queue);
        }
      }
      const body: Partial<Appearance> = { ...queue.unsaved };
      const keys = Object.keys(body) as (keyof Appearance)[];
      if (keys.length === 0) {
        return queryClient.getQueryData<Preferences>(queryKey);
      }

      const cached = queryClient.getQueryData<Preferences>(queryKey);
      const ifMatch = cached?.etag ?? queue.lastConfirmed?.etag;
      await queryClient.cancelQueries({ queryKey });

      const result = await patchPreferences({ ifMatch, body });
      if (result.response.status === 412) {
        await queryClient.invalidateQueries({ queryKey });
        throw new AppearanceConflictError();
      }
      const preferences = requireData(result);
      queue.lastConfirmed = preferences;

      await queryClient.cancelQueries({ queryKey });
      for (const key of keys) {
        if (queue.unsaved[key] === body[key]) {
          delete queue.unsaved[key];
        }
      }
      // Keep any newer optimistic choices made while this save was in flight
      // so the shell's preference effect does not flash an older value.
      const nextCached =
        Object.keys(queue.unsaved).length > 0
          ? { ...preferences, ...queue.unsaved }
          : preferences;
      queryClient.setQueryData(queryKey, nextCached);
      recordQuerySeq(result.response, { client: queryClient, queryKey });
      publishQueue(queue);
      return preferences;
    },
    onError(error) {
      const queue = getOrCreateQueue(userID);
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not save appearance. Try again.';
      queue.unsaved = {};
      // Only strip optimistic overrides if the cache still holds our own
      // lastConfirmed ETag; a 412 refetch may have already populated fresher
      // server data that must not be overwritten.
      const cached = queryClient.getQueryData<Preferences>(queryKey);
      if (queue.lastConfirmed && cached?.etag === queue.lastConfirmed.etag) {
        queryClient.setQueryData(queryKey, queue.lastConfirmed);
      }
      publishQueue(queue);
      if (!(error instanceof AppearanceConflictError)) {
        void queryClient.invalidateQueries({ queryKey });
      }
      deps?.onError?.(message);
    },
    onSettled() {
      const queue = queues.get(userID);
      if (
        queryClient.isMutating({ mutationKey }) > 1
        || (queue && Object.keys(queue.unsaved).length > 0)
      ) {
        return;
      }
      const latest = queryClient.getQueryData<Preferences>(queryKey);
      const settled = latest
        ? normalizeAppearance(latest)
        : queue?.rollbackAppearance;
      if (settled) {
        apply(settled);
      }
      if (queue) {
        queue.lastConfirmed = undefined;
        queue.rollbackAppearance = undefined;
      }
      maybePruneQueue(userID);
    },
  };
}

export function useAppearanceMutation(
  userID: string,
  options?: { onError?: (message: string) => void },
) {
  const queryClient = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const syncEnabled = useAppearanceSyncEnabled();
  const appliedAppearance = useAppliedAppearance();
  const [errorState, setErrorState] = useState<{ message: string; pickVersion: number }>();
  const onErrorRef = useRef(options?.onError);
  useLayoutEffect(() => {
    onErrorRef.current = options?.onError;
  }, [options?.onError]);

  const subscribe = useCallback(
    (listener: () => void) => subscribeAppearanceQueue(userID, listener),
    [userID],
  );
  const getSnapshot = useCallback(
    () => getAppearanceQueueSnapshot(userID),
    [userID],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const { mutate } = useMutation(
    createAppearanceMutationOptions(queryClient, userID, {
      onError: (message) => {
        setErrorState({ message, pickVersion: getAppearanceQueueSnapshot(userID).pickVersion });
        onErrorRef.current?.(message);
      },
    }),
  );

  const pick = useCallback(
    (patch: Partial<Appearance>) => {
      if (!syncEnabled) {
        if (patch.theme !== undefined || patch.mode !== undefined) {
          const current = readAppliedAppearance();
          applyAppearance({
            theme: patch.theme ?? current.theme,
            mode: patch.mode ?? current.mode,
            surface: patch.surface ?? current.surface,
          });
          setErrorState(undefined);
        }
        if (patch.surface !== undefined) {
          queueAppearancePick(
            queryClient,
            userID,
            { surface: patch.surface },
            () => mutate(),
            { apply: applyServerAppearance },
          );
        }
        return;
      }
      queueAppearancePick(queryClient, userID, patch, () => mutate());
    },
    [mutate, queryClient, syncEnabled, userID],
  );

  const setSyncEnabled = useCallback(
    (nextSync: boolean) => {
      setAppearanceSyncEnabled(nextSync);
      if (!nextSync) {
        const queue = queues.get(userID);
        if (queue && (queue.unsaved.theme !== undefined || queue.unsaved.mode !== undefined)) {
          delete queue.unsaved.theme;
          delete queue.unsaved.mode;
          publishQueue(queue);
          maybePruneQueue(userID);
        }
        return;
      }
      const { queryKey } = preferencesQuery(userID);
      const latest = queryClient.getQueryData<Preferences>(queryKey) ?? prefs;
      if (latest) {
        applyAppearance({
          theme: latest.theme,
          mode: latest.mode,
          surface: latest.surface,
        });
      }
      void queryClient.invalidateQueries({ queryKey });
    },
    [prefs, queryClient, userID],
  );

  const syncedAppearance = resolveChosenAppearance(prefs, snapshot.pending);
  const appearance: Appearance = syncEnabled
    ? syncedAppearance
    : {
        theme: appliedAppearance.theme,
        mode: appliedAppearance.mode,
        surface: syncedAppearance.surface,
      };
  const error =
    errorState && errorState.pickVersion === snapshot.pickVersion
      ? errorState.message
      : undefined;

  return {
    appearance,
    pick,
    error,
    syncEnabled,
    setSyncEnabled,
  };
}
