import type { AppTooOldDetails } from './contracts';

/**
 * Header sent on all mobile API, OAuth, pairing, catch-up, SSE, and queue
 * requests so the Instance can enforce `min_mobile_protocol_revision` (ADR-0037).
 */
export const MOBILE_PROTOCOL_HEADER = 'X-Outpost-Mobile-Protocol';

/**
 * Trims surrounding whitespace and trailing slashes from an Instance base URL
 * before appending `/api/v1/...` paths.
 */
export function normalizeInstanceUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Returns true when an error represents an aborted `fetch` / `AbortController`
 * request rather than a network connectivity failure.
 */
export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || /abort/i.test(error.message))
  );
}

/**
 * Extracts `AppTooOldDetails` from an HTTP 426 / `app_too_old` JSON payload
 * (RFC 9457 Problem Details or OAuth error response).
 *
 * Go's HTTP 426 `app_too_old` response only sends `min_mobile_protocol_revision`;
 * `serverVersion` is sourced separately from `GET /api/v1/meta`.
 */
export function parseAppTooOld(
  body: Readonly<Record<string, unknown>> | null | undefined,
): AppTooOldDetails {
  const rawMinRev = body?.min_mobile_protocol_revision;
  if (typeof rawMinRev === 'number' && Number.isFinite(rawMinRev)) {
    return { minMobileProtocolRevision: rawMinRev };
  }
  return {};
}

/**
 * Clones an HTTP 426 `Response` and safely extracts its `AppTooOldDetails`.
 */
export async function parseAppTooOldResponse(response: Response): Promise<AppTooOldDetails> {
  try {
    const parsed: unknown = await response.clone().json();
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parseAppTooOld(parsed as Record<string, unknown>);
    }
  } catch {
    // Empty or non-JSON 426 response body; return empty details safely.
  }
  return {};
}
