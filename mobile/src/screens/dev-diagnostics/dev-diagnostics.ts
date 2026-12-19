import Constants from 'expo-constants';

import type { OutpostRuntimeIdentity } from '../../core/contracts';
import {
  classifyHttpReplayResponse,
  registerTestOnlyAction,
  type PendingActionReplayRule,
  type PendingChangesRegistry,
} from '../../queue';

export const DEV_DIAGNOSTICS_TEST_ACTION = 'dev.diagnostics.test_ping';

export interface DevDiagnosticsGateOptions {
  readonly isDev?: boolean;
  readonly variant?: 'development' | 'production' | null;
}

/**
 * Gates the sync & Pending Changes diagnostics screen strictly to development
 * builds (`__DEV__` or `outpostIdentity.variant === 'development'`), ensuring
 * production builds never expose dev diagnostics or dev-only queue triggers by default.
 */
export function isDevDiagnosticsEnabled(options: DevDiagnosticsGateOptions = {}): boolean {
  const isDevFlag =
    options.isDev !== undefined
      ? options.isDev
      : typeof __DEV__ === 'boolean' && __DEV__;
  if (isDevFlag) {
    return true;
  }
  const runtimeIdentity = Constants.expoConfig?.extra?.outpostIdentity as
    | OutpostRuntimeIdentity
    | undefined;
  const variant =
    options.variant !== undefined ? options.variant : (runtimeIdentity?.variant ?? null);
  return variant === 'development';
}

/**
 * Formats a persisted UUID `Idempotency-Key` as a compact prefix for diagnostics rows.
 */
export function formatIdempotencyKeyPrefix(key: string, length = 8): string {
  const trimmed = key.trim();
  if (trimmed.length <= length) {
    return trimmed;
  }
  return `${trimmed.slice(0, length)}…`;
}

export interface DevDiagnosticsTestPayload {
  readonly note?: string;
}

/**
 * Registers a dev-only test action that exercises the full `Pending Changes`
 * replay path against `GET /api/v1/me` (or a custom handler in dev builds).
 * Never registered by default in Wave 0.
 */
export function registerDevDiagnosticsTestAction(
  registry: PendingChangesRegistry,
  overrides?: Partial<Pick<PendingActionReplayRule<DevDiagnosticsTestPayload>, 'execute'>>,
): () => void {
  return registerTestOnlyAction<DevDiagnosticsTestPayload>(registry, {
    action: DEV_DIAGNOSTICS_TEST_ACTION,
    description: 'Dev-build diagnostic probe verifying Pending Changes enqueue and replay.',
    lateReplayPolicy: 'Safe read-only diagnostic check with Idempotency-Key header.',
    conflictPolicy: 'Diagnostic only; may be retried or discarded from Dev Diagnostics.',
    execute:
      overrides?.execute ??
      (async (ctx) => {
        const response = await ctx.sendRequest('/api/v1/me', {
          method: 'GET',
        });
        return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      }),
  });
}
