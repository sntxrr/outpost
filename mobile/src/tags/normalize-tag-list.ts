import { normalizeTag } from '@outpost/tasks-quick-add';

/**
 * Normalizes and deduplicates an array of raw tags using `@outpost/tasks-quick-add`'s
 * canonical `normalizeTag`, preserving first-seen order.
 *
 * Kept free of React Native / Expo imports so both RN screens and Node
 * integration tests can share the exact same normalizer.
 */
export function normalizeTagList(tags: readonly string[] | null | undefined): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const normalized = normalizeTag(raw);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}
