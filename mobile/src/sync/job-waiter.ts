import type { MobileSyncEngine } from './engine';
import type { SyncSseState } from './types';

export const TERMINAL_SYNC_JOB_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
]);

/**
 * Maximum slice of `maxWaitMs` spent waiting for a starting SSE stream
 * (`catching_up` / `connecting`) to reach `connected` before issuing the POST,
 * so `job.updated` frames (which carry no SSE `id` and are not replayed) are
 * never missed on pull-right-after-open while stalled streams never burn the
 * entire upstream wait budget.
 */
export const DEFAULT_SSE_READY_WAIT_MS = 2_000;

export interface RunUpstreamSyncJobsOptions {
  /** Live sync engine whose `subscribeEvents` delivers `job.updated` SSE frames. */
  readonly syncEngine: Pick<
    MobileSyncEngine,
    'getSnapshot' | 'subscribe' | 'subscribeEvents'
  > | null;
  /**
   * Enqueues one or more upstream sync jobs and returns their `job_id`s.
   * Invoked strictly AFTER subscribing to SSE `job.updated` (and waiting briefly
   * for a starting stream to open) so fast jobs that finish before the
   * `202 Accepted` response resolves are never missed.
   */
  readonly enqueue: (signal: AbortSignal) => Promise<readonly string[]>;
  /** Maximum time (ms) to spend waiting for SSE readiness, enqueueing, and waiting for `job.updated`. */
  readonly maxWaitMs: number;
  /** Optional cap (ms) on waiting for a starting SSE stream to reach `connected` (default 2000ms). */
  readonly readyWaitMs?: number;
  /** Optional external abort signal (e.g. overall pull-to-refresh budget or unmount). */
  readonly signal?: AbortSignal;
}

export interface UpstreamSyncJobsResult {
  readonly enqueuedJobIds: readonly string[];
  readonly completedJobIds: readonly string[];
  readonly timedOut: boolean;
}

function isSseStarting(state: SyncSseState): boolean {
  return state === 'catching_up' || state === 'connecting';
}

function isSseConnected(state: SyncSseState): boolean {
  return state === 'connected';
}

/**
 * Subscribes to SSE `job.updated` on `MobileSyncEngine`, waits briefly if the
 * foreground SSE stream is currently starting (`catching_up` / `connecting`),
 * invokes `enqueue`, and waits up to `maxWaitMs` (shared across readiness,
 * enqueue, and job completion) for all enqueued job IDs to reach a terminal
 * status (`succeeded`, `failed`, or `cancelled`).
 *
 * Non-fatal by design: enqueue errors, disconnected/dropping SSE streams, and
 * slow upstream jobs that outlive `maxWaitMs` settle cleanly so pull-to-refresh
 * proceeds to delta catch-up and query refetch while remaining updates stream in
 * via SSE.
 */
export async function runUpstreamSyncAndWaitForJobs(
  options: RunUpstreamSyncJobsOptions,
): Promise<UpstreamSyncJobsResult> {
  const { syncEngine, enqueue, signal } = options;
  const maxWaitMs = Math.max(1, Math.floor(options.maxWaitMs));
  const readyWaitCapMs = Math.min(
    maxWaitMs,
    Math.max(1, Math.floor(options.readyWaitMs ?? DEFAULT_SSE_READY_WAIT_MS)),
  );

  if (signal?.aborted) {
    return { enqueuedJobIds: [], completedJobIds: [], timedOut: false };
  }

  const localController = new AbortController();
  let timedOut = false;
  let waitSettled = false;
  let resolveWait: (() => void) | null = null;
  let resolveAbortSignal!: () => void;
  const abortPromise = new Promise<void>((resolve) => {
    resolveAbortSignal = resolve;
  });

  const settleWait = () => {
    if (waitSettled) {
      return;
    }
    waitSettled = true;
    resolveWait?.();
  };

  const onOuterAbort = () => {
    localController.abort();
    resolveAbortSignal();
    settleWait();
  };
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    localController.abort();
    resolveAbortSignal();
    settleWait();
  }, maxWaitMs);

  const seenCompletedJobIds = new Set<string>();
  let expectedJobIds: readonly string[] = [];
  let enqueueFinished = false;

  const allExpectedCompleted = (): boolean =>
    enqueueFinished &&
    expectedJobIds.length > 0 &&
    expectedJobIds.every((id) => seenCompletedJobIds.has(id));

  // Subscribe to SSE `job.updated` STRICTLY BEFORE waiting/calling `enqueue` so
  // fast jobs that finish before the 202 POST response resolves are captured.
  const unsubscribeEvents = syncEngine
    ? syncEngine.subscribeEvents((ev) => {
        if (ev.event !== 'job.updated') {
          return;
        }
        const jobId =
          typeof ev.payload?.job_id === 'string' ? ev.payload.job_id.trim() : '';
        const status =
          typeof ev.payload?.status === 'string'
            ? ev.payload.status.trim().toLowerCase()
            : '';
        if (!jobId || !TERMINAL_SYNC_JOB_STATUSES.has(status)) {
          return;
        }
        seenCompletedJobIds.add(jobId);
        if (allExpectedCompleted()) {
          settleWait();
        }
      })
    : null;

  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeState: (() => void) | null = null;

  try {
    // If foreground SSE is currently starting (`catching_up` or `connecting`),
    // wait briefly for it to reach `connected` BEFORE POSTing so unreplayable
    // `job.updated` frames are not missed while the stream opens.
    if (syncEngine && isSseStarting(syncEngine.getSnapshot().sseState)) {
      let resolveReady!: () => void;
      let readyDone = false;
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      const finishReady = () => {
        if (readyDone) {
          return;
        }
        readyDone = true;
        resolveReady();
      };
      const unsubscribeReady = syncEngine.subscribe((snapshot) => {
        if (!isSseStarting(snapshot.sseState)) {
          finishReady();
        }
      });
      localController.signal.addEventListener('abort', finishReady, { once: true });
      readyTimer = setTimeout(finishReady, readyWaitCapMs);
      try {
        if (
          localController.signal.aborted ||
          !isSseStarting(syncEngine.getSnapshot().sseState)
        ) {
          finishReady();
        }
        await readyPromise;
      } finally {
        if (readyTimer !== null) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
        localController.signal.removeEventListener('abort', finishReady);
        unsubscribeReady();
      }
    }

    if (localController.signal.aborted) {
      return { enqueuedJobIds: [], completedJobIds: [], timedOut };
    }

    const enqueuePromise = (async (): Promise<readonly string[]> => {
      try {
        return await enqueue(localController.signal);
      } catch {
        return [];
      }
    })();
    const rawIds = await Promise.race([
      enqueuePromise,
      abortPromise.then(() => [] as readonly string[]),
    ]);

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        deduped.push(trimmed);
      }
    }
    expectedJobIds = deduped;
    enqueueFinished = true;

    const buildResult = (): UpstreamSyncJobsResult => ({
      enqueuedJobIds: expectedJobIds,
      completedJobIds: expectedJobIds.filter((id) => seenCompletedJobIds.has(id)),
      timedOut,
    });

    if (
      expectedJobIds.length === 0 ||
      allExpectedCompleted() ||
      localController.signal.aborted ||
      !syncEngine ||
      !isSseConnected(syncEngine.getSnapshot().sseState)
    ) {
      return buildResult();
    }

    unsubscribeState = syncEngine.subscribe((snapshot) => {
      if (!isSseConnected(snapshot.sseState)) {
        settleWait();
      }
    });

    await new Promise<void>((resolve) => {
      resolveWait = resolve;
      if (
        allExpectedCompleted() ||
        localController.signal.aborted ||
        !isSseConnected(syncEngine.getSnapshot().sseState)
      ) {
        settleWait();
      }
    });

    return buildResult();
  } finally {
    clearTimeout(timer);
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
    }
    signal?.removeEventListener('abort', onOuterAbort);
    unsubscribeEvents?.();
    unsubscribeState?.();
    localController.abort();
  }
}
