/**
 * Strictly validates that a Calendar conference, event, or location URL uses HTTPS
 * with no control characters, whitespace, or embedded credentials.
 */
export function safeHttpsCalendarUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (!/^https:\/\/[^/\\]/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || parsed.hostname === '.' || parsed.hostname === '..') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
