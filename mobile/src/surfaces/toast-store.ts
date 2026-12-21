/**
 * Imperative global toast store for mobile (ADR-0038).
 *
 * Matches web's timing and lifecycle contract:
 * - 5s (`5000ms`) default for informational notices.
 * - 8s (`8000ms`) default whenever an inline action (`Undo`, `Open`) is present.
 * - `0` stays persistent until explicitly closed or replaced by `id`.
 * - Reusing an `id` updates that toast in place and resets its timer without stacking
 *   (and without firing the superseded `onClose`, matching web's Base UI toast contract).
 * - `onClose({ acted })` fires strictly once per close, reporting whether the action ran.
 * - Tracks an active `ToastHost` stack so native `<Modal>` sheets (`SwipeDismissSheet`)
 *   temporarily take over rendering active toasts above the modal window with zero duplicates.
 */

export const TOAST_DEFAULT_DURATION_MS = 5_000;
export const TOAST_ACTION_DURATION_MS = 8_000;
export const TOAST_MAX_VISIBLE = 4;

export interface ToastAction {
  readonly label: string;
  readonly run: () => void | Promise<void>;
  /** Whether this action represents an Undo operation (defaults to `label === 'Undo'`). */
  readonly undo?: boolean;
  /** Optional handler invoked if `run()` throws synchronously or returns a rejected promise. */
  readonly onError?: (error: unknown) => void;
}

export interface ToastTitleParts {
  readonly prefix: string;
  /** Middle segment truncated with ellipsis while prefix, suffix, and actions stay intact. */
  readonly truncate: string;
  readonly suffix: string;
}

export type ToastTone = 'neutral' | 'error';
export type ToastPriority = 'low' | 'high';

export interface ToastCloseResult {
  readonly acted: boolean;
}

export interface ToastOptions {
  readonly message: string;
  /** Optional structured single-line title that truncates only its middle segment. */
  readonly titleParts?: ToastTitleParts;
  /** Optional quieter secondary line beneath the primary message. */
  readonly detail?: string;
  /** Optional inline action button (extends default auto-dismiss to 8s). */
  readonly action?: ToastAction;
  /** Milliseconds before auto-dismiss; defaults to 5000 (8000 with action); 0 keeps until closed. */
  readonly duration?: number;
  readonly tone?: ToastTone;
  /** Announce immediately rather than politely. Errors default to `'high'`. */
  readonly priority?: ToastPriority;
  /**
   * Reuse an id to update an existing toast in place instead of stacking.
   * Updating in place resets the timer and replaces `onClose` without firing the
   * previous callback (matching web's in-place toast replacement contract).
   */
  readonly id?: string;
  /** Called once when the toast closes, reporting whether its action ran. */
  readonly onClose?: (result: ToastCloseResult) => void;
}

export interface ToastEntry {
  readonly id: string;
  readonly message: string;
  readonly titleParts?: ToastTitleParts;
  readonly detail?: string;
  readonly action?: ToastAction;
  readonly duration: number;
  readonly tone: ToastTone;
  readonly priority: ToastPriority;
  readonly sequence: number;
  readonly revision: number;
  readonly closing: boolean;
}

export interface ToastStoreSnapshot {
  readonly toasts: readonly ToastEntry[];
  readonly activeHostId: string | null;
}

interface InternalToastRecord {
  id: string;
  message: string;
  titleParts?: ToastTitleParts;
  detail?: string;
  action?: ToastAction;
  duration: number;
  remainingMs: number;
  timerStartedAtMs: number | null;
  paused: boolean;
  tone: ToastTone;
  priority: ToastPriority;
  sequence: number;
  revision: number;
  closing: boolean;
  onClose?: (result: ToastCloseResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
  closedNotified: boolean;
  actionInvoked: boolean;
}

interface RegisteredToastHost {
  readonly id: string;
  readonly modalOverlay: boolean;
}

type ToastStoreListener = () => void;

let records: InternalToastRecord[] = [];
let registeredHosts: RegisteredToastHost[] = [];
let snapshot: ToastStoreSnapshot = { toasts: [], activeHostId: null };
let sequenceCounter = 0;
const listeners = new Set<ToastStoreListener>();

function computeActiveHostId(): string | null {
  for (let i = registeredHosts.length - 1; i >= 0; i -= 1) {
    if (registeredHosts[i]!.modalOverlay) {
      return registeredHosts[i]!.id;
    }
  }
  return registeredHosts.length > 0 ? registeredHosts[0]!.id : null;
}

function toPublicEntry(record: InternalToastRecord): ToastEntry {
  return {
    id: record.id,
    message: record.message,
    ...(record.titleParts ? { titleParts: record.titleParts } : {}),
    ...(record.detail ? { detail: record.detail } : {}),
    ...(record.action ? { action: record.action } : {}),
    duration: record.duration,
    tone: record.tone,
    priority: record.priority,
    sequence: record.sequence,
    revision: record.revision,
    closing: record.closing,
  };
}

function emit(): void {
  snapshot = {
    toasts: records.map(toPublicEntry),
    activeHostId: computeActiveHostId(),
  };
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

function nextGeneratedToastId(): string {
  let candidate: string;
  do {
    sequenceCounter += 1;
    candidate = `toast-auto-${sequenceCounter}`;
  } while (records.some((item) => item.id === candidate));
  return candidate;
}

function clearRecordTimer(record: InternalToastRecord): void {
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  record.timerStartedAtMs = null;
}

function resolveDuration(options: ToastOptions): number {
  if (options.duration !== undefined) {
    return Number.isFinite(options.duration) && options.duration > 0
      ? options.duration
      : 0;
  }
  return options.action ? TOAST_ACTION_DURATION_MS : TOAST_DEFAULT_DURATION_MS;
}

function armRecordTimer(record: InternalToastRecord, delayMs = record.duration): void {
  clearRecordTimer(record);
  if (record.duration <= 0 || record.paused) {
    return;
  }
  const effectiveDelay = Math.max(0, delayMs);
  record.remainingMs = effectiveDelay;
  record.timerStartedAtMs = Date.now();
  const { id, revision } = record;
  record.timer = setTimeout(() => {
    const current = records.find((item) => item.id === id);
    if (!current || current.revision !== revision || current.closing) {
      return;
    }
    current.timer = null;
    current.timerStartedAtMs = null;
    current.remainingMs = 0;
    beginCloseRecord(current, false);
  }, effectiveDelay);
}

function notifyCloseOnce(record: InternalToastRecord, acted: boolean): void {
  if (record.closedNotified) {
    return;
  }
  record.closedNotified = true;
  const cb = record.onClose;
  if (cb) {
    cb({ acted });
  }
}

function beginCloseRecord(record: InternalToastRecord, acted: boolean): void {
  clearRecordTimer(record);
  if (record.closing) {
    return;
  }
  if (registeredHosts.length === 0) {
    records = records.filter((item) => item.id !== record.id);
    emit();
    notifyCloseOnce(record, acted);
    return;
  }
  record.closing = true;
  emit();
  notifyCloseOnce(record, acted);
}

function enforceStackLimit(): void {
  const openRecords = records.filter((item) => !item.closing);
  if (openRecords.length <= TOAST_MAX_VISIBLE) {
    return;
  }
  const overflow = openRecords.length - TOAST_MAX_VISIBLE;
  for (let i = 0; i < overflow; i += 1) {
    const remainingOpen = records.filter((item) => !item.closing);
    const candidate =
      remainingOpen.find((item) => item.duration > 0) ?? remainingOpen[0];
    if (!candidate) {
      break;
    }
    beginCloseRecord(candidate, false);
  }
}

/**
 * Displays a global toast in `ToastHost`, callable from anywhere (event handlers,
 * mutation callbacks, screens, or overlays). Pass `id` to update an existing toast
 * in place and reset its auto-dismiss timer without stacking a duplicate.
 */
export function showToast(options: ToastOptions): string {
  const tone: ToastTone = options.tone ?? 'neutral';
  const priority: ToastPriority = options.priority ?? (tone === 'error' ? 'high' : 'low');
  const duration = resolveDuration(options);
  const explicitId = options.id?.trim();
  const id = explicitId && explicitId.length > 0 ? explicitId : nextGeneratedToastId();

  const existing = records.find((item) => item.id === id);
  if (existing) {
    clearRecordTimer(existing);
    existing.message = options.message;
    existing.titleParts = options.titleParts;
    existing.detail = options.detail;
    existing.action = options.action;
    existing.duration = duration;
    existing.remainingMs = duration;
    existing.paused = false;
    existing.tone = tone;
    existing.priority = priority;
    existing.sequence = ++sequenceCounter;
    existing.revision += 1;
    existing.closing = false;
    existing.onClose = options.onClose;
    existing.closedNotified = false;
    existing.actionInvoked = false;
    armRecordTimer(existing, duration);
    emit();
    return existing.id;
  }

  const created: InternalToastRecord = {
    id,
    message: options.message,
    titleParts: options.titleParts,
    detail: options.detail,
    action: options.action,
    duration,
    remainingMs: duration,
    timerStartedAtMs: null,
    paused: false,
    tone,
    priority,
    sequence: ++sequenceCounter,
    revision: 1,
    closing: false,
    onClose: options.onClose,
    timer: null,
    closedNotified: false,
    actionInvoked: false,
  };
  records = [...records, created];
  armRecordTimer(created, duration);
  emit();
  enforceStackLimit();
  return created.id;
}

/**
 * Closes a specific toast by `id`, or closes all active toasts when `id` is omitted.
 */
export function closeToast(id?: string): void {
  if (id === undefined) {
    const targets = [...records].filter((item) => !item.closing);
    for (const item of targets) {
      beginCloseRecord(item, false);
    }
    return;
  }
  const target = records.find((item) => item.id === id);
  if (!target || target.closing) {
    return;
  }
  beginCloseRecord(target, false);
}

/**
 * Pauses a toast's auto-dismiss countdown (e.g. while touched/pressed).
 */
export function pauseToastTimer(id: string): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.duration <= 0 || target.paused) {
    return;
  }
  const elapsed =
    target.timerStartedAtMs !== null ? Math.max(0, Date.now() - target.timerStartedAtMs) : 0;
  target.remainingMs = Math.max(0, target.remainingMs - elapsed);
  target.paused = true;
  clearRecordTimer(target);
}

/**
 * Resumes a previously paused toast's auto-dismiss countdown for its remaining time.
 */
export function resumeToastTimer(id: string): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.duration <= 0 || !target.paused) {
    return;
  }
  target.paused = false;
  armRecordTimer(target, target.remainingMs);
}

function handleActionError(action: ToastAction, error: unknown): void {
  if (action.onError) {
    action.onError(error);
    return;
  }
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.error('[ToastHost] Toast action failed:', error);
  }
}

/**
 * Invokes a toast's inline action once, closes the toast immediately, and reports
 * `onClose({ acted: true })`.
 */
export function triggerToastAction(id: string): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.actionInvoked || !target.action) {
    return;
  }
  target.actionInvoked = true;
  const action = target.action;
  beginCloseRecord(target, true);
  try {
    const result = action.run();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch((error) => handleActionError(action, error));
    }
  } catch (error) {
    handleActionError(action, error);
  }
}

/**
 * Completes removal of a closing toast once its exit animation settles.
 * Ignores stale callbacks if the toast `id` was revived by a new `showToast({ id })`.
 */
export function finalizeToastExit(id: string, revision: number): void {
  const idx = records.findIndex(
    (item) => item.id === id && item.closing && item.revision === revision,
  );
  if (idx === -1) {
    return;
  }
  const [removed] = records.splice(idx, 1);
  if (removed) {
    clearRecordTimer(removed);
  }
  records = [...records];
  emit();
}

/**
 * Registers an active `ToastHost` mount. Native `<Modal>` sheets register with
 * `{ modalOverlay: true }` so the topmost modal temporarily renders active toasts
 * above the modal window while open, returning rendering to the root host on close.
 */
export function registerToastHost(
  hostId: string,
  options?: { readonly modalOverlay?: boolean },
): () => void {
  const prevActive = computeActiveHostId();
  const entry: RegisteredToastHost = {
    id: hostId,
    modalOverlay: options?.modalOverlay === true,
  };
  registeredHosts = [...registeredHosts.filter((h) => h.id !== hostId), entry];
  if (computeActiveHostId() !== prevActive && records.length > 0) {
    emit();
  } else {
    snapshot = {
      ...snapshot,
      activeHostId: computeActiveHostId(),
    };
  }

  return () => {
    const before = computeActiveHostId();
    registeredHosts = registeredHosts.filter((h) => h.id !== hostId);
    const prunedClosing =
      registeredHosts.length === 0 && records.some((item) => item.closing);
    if (prunedClosing) {
      records = records.filter((item) => !item.closing);
    }
    const after = computeActiveHostId();
    if (prunedClosing || (before !== after && records.length > 0)) {
      emit();
    } else {
      snapshot = {
        ...snapshot,
        activeHostId: after,
      };
    }
  };
}

export function getToastStoreSnapshot(): ToastStoreSnapshot {
  return snapshot;
}

export function getToastSnapshot(): readonly ToastEntry[] {
  return snapshot.toasts;
}

export function subscribeToasts(listener: ToastStoreListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Immediately clears every toast and pending auto-dismiss timer without running
 * exit animations. Intended for deterministic test teardown.
 */
export function resetToastStore(): void {
  const hadRecords = records.length > 0;
  for (const record of records) {
    clearRecordTimer(record);
  }
  records = [];
  sequenceCounter = 0;
  if (hadRecords) {
    emit();
  }
}
