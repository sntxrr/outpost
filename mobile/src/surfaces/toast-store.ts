/**
 * Imperative global toast store for mobile (ADR-0038).
 *
 * Matches web's timing and lifecycle contract:
 * - 5s (`5000ms`) default for informational notices.
 * - 8s (`8000ms`) default whenever an inline action (`Undo`, `Open`) is present.
 * - `0` stays persistent until explicitly closed or replaced by `id`.
 * - Reusing an `id` updates that toast in place and resets its timer without stacking.
 * - `onClose({ acted })` fires strictly once per close, reporting whether the action ran.
 */

export const TOAST_DEFAULT_DURATION_MS = 5_000;
export const TOAST_ACTION_DURATION_MS = 8_000;
export const TOAST_MAX_VISIBLE = 4;

export interface ToastAction {
  readonly label: string;
  readonly run: () => void | Promise<void>;
  /** Whether this action represents an Undo operation (defaults to `label === 'Undo'`). */
  readonly undo?: boolean;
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
  /** Reuse an id to update an existing toast in place instead of stacking. */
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

interface InternalToastRecord {
  id: string;
  message: string;
  titleParts?: ToastTitleParts;
  detail?: string;
  action?: ToastAction;
  duration: number;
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

type ToastStoreListener = () => void;

let records: InternalToastRecord[] = [];
let snapshot: readonly ToastEntry[] = [];
let sequenceCounter = 0;
let mountedHostCount = 0;
const listeners = new Set<ToastStoreListener>();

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
  snapshot = records.map(toPublicEntry);
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

function clearRecordTimer(record: InternalToastRecord): void {
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
}

function resolveDuration(options: ToastOptions): number {
  if (options.duration !== undefined) {
    return Number.isFinite(options.duration) && options.duration > 0
      ? options.duration
      : 0;
  }
  return options.action ? TOAST_ACTION_DURATION_MS : TOAST_DEFAULT_DURATION_MS;
}

function armRecordTimer(record: InternalToastRecord): void {
  clearRecordTimer(record);
  if (record.duration <= 0) {
    return;
  }
  const { id, revision } = record;
  record.timer = setTimeout(() => {
    const current = records.find((item) => item.id === id);
    if (!current || current.revision !== revision || current.closing) {
      return;
    }
    current.timer = null;
    beginCloseRecord(current, false);
  }, record.duration);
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
  if (mountedHostCount <= 0) {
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
  const id = explicitId && explicitId.length > 0 ? explicitId : `toast-${sequenceCounter + 1}`;

  const existing = records.find((item) => item.id === id);
  if (existing) {
    clearRecordTimer(existing);
    existing.message = options.message;
    existing.titleParts = options.titleParts;
    existing.detail = options.detail;
    existing.action = options.action;
    existing.duration = duration;
    existing.tone = tone;
    existing.priority = priority;
    existing.sequence = ++sequenceCounter;
    existing.revision += 1;
    existing.closing = false;
    existing.onClose = options.onClose;
    existing.closedNotified = false;
    existing.actionInvoked = false;
    armRecordTimer(existing);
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
  armRecordTimer(created);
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
  const result = action.run();
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result).catch(() => undefined);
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
 * Registers an active `ToastHost` mount so exit springs can animate before removal.
 */
export function registerToastHost(): () => void {
  mountedHostCount += 1;
  return () => {
    mountedHostCount = Math.max(0, mountedHostCount - 1);
    if (mountedHostCount === 0 && records.some((item) => item.closing)) {
      records = records.filter((item) => !item.closing);
      emit();
    }
  };
}

export function getToastSnapshot(): readonly ToastEntry[] {
  return snapshot;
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
