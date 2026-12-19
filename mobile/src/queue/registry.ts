import { parseProblemDetails, type ProblemDetails } from '@outpost/api-client';

import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayOutcome,
} from './types';

export class UnregisteredPendingActionError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(
      `Pending change action "${action}" has no registered replay rule (ADR-0036 requires a written replay rule before an action may queue).`,
    );
    this.name = 'UnregisteredPendingActionError';
    this.action = action;
  }
}

function validateRule(rule: PendingActionReplayRule<unknown>): void {
  if (!rule.action || !rule.action.trim()) {
    throw new Error('Pending change replay rule must declare a non-empty action name');
  }
  if (!rule.description || !rule.description.trim()) {
    throw new Error(
      `Pending change replay rule "${rule.action}" must declare a non-empty description`,
    );
  }
  if (!rule.lateReplayPolicy || !rule.lateReplayPolicy.trim()) {
    throw new Error(
      `Pending change replay rule "${rule.action}" must declare a non-empty lateReplayPolicy`,
    );
  }
  if (!rule.conflictPolicy || !rule.conflictPolicy.trim()) {
    throw new Error(
      `Pending change replay rule "${rule.action}" must declare a non-empty conflictPolicy`,
    );
  }
  if (typeof rule.execute !== 'function') {
    throw new Error(`Pending change replay rule "${rule.action}" must provide an execute handler`);
  }
}

/**
 * Creates a typed replay-rule registry for `Pending Changes`.
 *
 * Wave 0 registers ZERO user-facing actions by default (ADR-0036 / #1046).
 * Tests and dev-build diagnostics register rules explicitly via
 * `registerTestOnlyAction`.
 */
export function createPendingChangesRegistry(): PendingChangesRegistry {
  const rules = new Map<string, PendingActionReplayRule<unknown>>();

  return {
    register<TPayload = unknown>(rule: PendingActionReplayRule<TPayload>): () => void {
      const normalized = rule as PendingActionReplayRule<unknown>;
      validateRule(normalized);
      const key = normalized.action.trim();
      if (rules.has(key)) {
        throw new Error(`Pending change replay rule "${key}" is already registered`);
      }
      const stored: PendingActionReplayRule<unknown> =
        key === normalized.action ? normalized : { ...normalized, action: key };
      rules.set(key, stored);
      return () => {
        if (rules.get(key) === stored) {
          rules.delete(key);
        }
      };
    },

    unregister(action: string): boolean {
      return rules.delete(action.trim());
    },

    has(action: string): boolean {
      return rules.has(action.trim());
    },

    get(action: string): PendingActionReplayRule<unknown> | undefined {
      return rules.get(action.trim());
    },

    require(action: string): PendingActionReplayRule<unknown> {
      const found = rules.get(action.trim());
      if (!found) {
        throw new UnregisteredPendingActionError(action);
      }
      return found;
    },

    listActions(): string[] {
      return [...rules.keys()];
    },

    listRules(): PendingActionReplayRule<unknown>[] {
      return [...rules.values()];
    },
  };
}

/**
 * Explicit helper for tests and dev-build diagnostics to register a test-only
 * replay rule without polluting Wave 0's empty default user-facing registry.
 */
export function registerTestOnlyAction<TPayload = unknown>(
  registry: PendingChangesRegistry,
  rule: Omit<PendingActionReplayRule<TPayload>, 'testOnly'>,
): () => void {
  return registry.register({
    ...rule,
    testOnly: true,
  });
}

async function readResponseBodySafe(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) {
    return undefined;
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('json') || contentType.includes('problem+json')) {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }
  try {
    const text = await response.text();
    if (!text) {
      return undefined;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number(trimmed) * 1_000);
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }
  return undefined;
}

function extractCurrentEtag(problem: ProblemDetails | undefined): string | null {
  const raw = problem?.current_etag;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function extractAppTooOldFields(problem: ProblemDetails | undefined): {
  readonly minMobileProtocolRevision?: number;
  readonly serverVersion?: string;
} {
  const minRev = problem?.min_mobile_protocol_revision;
  const serverVersion = problem?.server_version;
  return {
    ...(typeof minRev === 'number' && Number.isFinite(minRev)
      ? { minMobileProtocolRevision: minRev }
      : {}),
    ...(typeof serverVersion === 'string' && serverVersion.trim().length > 0
      ? { serverVersion: serverVersion.trim() }
      : {}),
  };
}

function resolveProblemMessage(problem: ProblemDetails | undefined, fallback: string): string {
  if (typeof problem?.detail === 'string' && problem.detail.trim()) {
    return problem.detail.trim();
  }
  if (typeof problem?.title === 'string' && problem.title.trim()) {
    return problem.title.trim();
  }
  return fallback;
}

/**
 * Standard HTTP + RFC 9457 classifier for Outpost `/api/v1` replay responses:
 * - `2xx` -> `succeeded`
 * - `426` or `code: "app_too_old"` -> `app_too_old` (pauses queue without wiping/dropping)
 * - `code: "auth.revoked"` -> `terminal_revoked`
 * - `401` -> `unauthorized` (engine refreshes token without wiping and retries)
 * - `412` / `409` -> `conflict` (blocks only this `item_key`, never other items)
 * - `408` / `429` / `5xx` -> `retryable` (respects `Retry-After` when present)
 * - other `4xx` -> `permanent_failed` (blocks only this `item_key`, never other items)
 */
export async function classifyHttpReplayResponse(
  response: Response,
  options?: { readonly nowMs?: number },
): Promise<PendingReplayOutcome> {
  const body = await readResponseBodySafe(response);
  const problem = parseProblemDetails(body);
  const normalizedCode = problem?.code?.trim().toLowerCase() ?? '';

  if (response.status === 426 || normalizedCode === 'app_too_old') {
    return {
      kind: 'app_too_old',
      statusCode: response.status,
      ...extractAppTooOldFields(problem),
    };
  }

  if (normalizedCode === 'auth.revoked') {
    return {
      kind: 'terminal_revoked',
      reason: 'auth_revoked',
      message: resolveProblemMessage(problem, 'Sign-in was revoked'),
    };
  }

  if (response.status >= 200 && response.status < 300) {
    const etagHeader = response.headers.get('etag');
    const etagBody =
      body && typeof body === 'object' && !Array.isArray(body) && typeof (body as Record<string, unknown>).etag === 'string'
        ? ((body as Record<string, unknown>).etag as string)
        : null;
    return {
      kind: 'succeeded',
      data: body,
      etag: etagHeader ?? etagBody,
      statusCode: response.status,
    };
  }

  if (response.status === 401) {
    return {
      kind: 'unauthorized',
      statusCode: 401,
      message: resolveProblemMessage(problem, 'Access token expired'),
    };
  }

  if (response.status === 412 || response.status === 409) {
    const defaultCode = response.status === 412 ? 'version_conflict' : 'conflict';
    return {
      kind: 'conflict',
      statusCode: response.status,
      code: problem?.code ?? defaultCode,
      message: resolveProblemMessage(
        problem,
        response.status === 412 ? 'Server version changed' : 'Action conflicted with server state',
      ),
      currentEtag: extractCurrentEtag(problem),
      problem,
    };
  }

  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get('retry-after'),
      options?.nowMs ?? Date.now(),
    );
    return {
      kind: 'retryable',
      statusCode: response.status,
      code: problem?.code ?? (response.status === 429 ? 'rate_limited' : `http_${response.status}`),
      message: resolveProblemMessage(problem, `Server returned HTTP ${response.status}`),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  return {
    kind: 'permanent_failed',
    statusCode: response.status,
    code: problem?.code ?? `http_${response.status}`,
    message: resolveProblemMessage(problem, `Request rejected with HTTP ${response.status}`),
    problem,
  };
}
