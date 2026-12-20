import { normalizeTag } from '@outpost/tasks-quick-add';

export const LOCAL_TASK_ID_PREFIX = 'local_tsk_';

export function isLocalTaskId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(LOCAL_TASK_ID_PREFIX);
}

/**
 * Canonical tag normalization shared by `waitingOnKey` and offline Tasks tag replay.
 * Uses `@outpost/tasks-quick-add`'s `normalizeTag` (stripping leading `#` and
 * normalizing NFC lowercase), falling back to stripped NFC lowercase if a legacy
 * tag does not match strict tag syntax.
 */
export function normalizeCanonicalTagKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  const stripped = trimmed.replace(/^#+/, '').trim();
  if (!stripped) {
    return '';
  }
  return normalizeTag(stripped) ?? stripped.normalize('NFC').toLowerCase();
}

export interface WaitingOnKeyInput {
  readonly kind: string;
  readonly target_id?: string | null;
  readonly label?: string | null;
}

/**
 * Canonical merge / deduplication key for Task `waiting_on` items shared between
 * optimistic UI updates (`tasks-queries.ts`) and offline replay (`tasks-replay-rules.ts`):
 * - `tag`: normalized via `normalizeTag` (leading `#` stripped, NFC lowercase)
 * - `text`: trimmed, lowercased `label || target_id`
 * - entity kinds (`task`, `contact`, etc.): trimmed `target_id`
 */
export function waitingOnKey(item: WaitingOnKeyInput): string {
  const kind = item.kind.trim().toLowerCase();
  if (kind === 'tag') {
    const raw = item.target_id?.trim() || item.label?.trim() || '';
    return `tag:${normalizeCanonicalTagKey(raw)}`;
  }
  if (kind === 'text') {
    const text = (item.label?.trim() || item.target_id?.trim() || '').toLowerCase();
    return `text:${text}`;
  }
  return `${kind}:${(item.target_id ?? '').trim()}`;
}
