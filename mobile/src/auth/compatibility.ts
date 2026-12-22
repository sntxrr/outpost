import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type { ProtocolCompatibilityStatus } from '../core/contracts';
import { normalizeCapabilities } from './capabilities';
import type { OutpostAuthStore, SignedInProtocolStatus } from './store';

/**
 * Minimum human-readable Outpost server version required by this mobile build.
 * Shown on the `server_too_old` block screen so a User knows which Outpost version
 * to ask their Admin for (ADR-0037). Never used for feature gating.
 */
export const DEFAULT_MIN_REQUIRED_SERVER_VERSION = '1.0.4';

export interface AppProtocolPolicy {
  /** Whole-number mobile protocol revision built into this mobile app. */
  readonly protocolRevision: number;
  /** Lowest server mobile protocol revision this app still supports. */
  readonly minServerProtocolRevision: number;
  /**
   * Server mobile protocol revision below which signed-in Admins see an
   * "Instance needs updating soon" notice one release before support ends.
   */
  readonly warnServerProtocolRevision: number;
  /** Human-readable Outpost server version named on the `server_too_old` screen. */
  readonly minRequiredServerVersion: string;
}

export const DEFAULT_APP_PROTOCOL_POLICY: AppProtocolPolicy = {
  protocolRevision: DEFAULT_MOBILE_PROTOCOL_REVISION,
  minServerProtocolRevision: 1,
  warnServerProtocolRevision: 1,
  minRequiredServerVersion: DEFAULT_MIN_REQUIRED_SERVER_VERSION,
};

export interface ServerProtocolInfo {
  readonly mobileProtocolRevision: number;
  readonly minMobileProtocolRevision: number;
  readonly warnMobileProtocolRevision: number;
  readonly serverVersion?: string;
}

export interface ProtocolCompatibilityResult {
  readonly status: ProtocolCompatibilityStatus;
  /** True for `server_too_old` and `app_too_old`. */
  readonly blocked: boolean;
  /**
   * True when `status === 'app_too_old'`: local credentials, databases, and
   * Pending Changes MUST remain untouched so updating from the store preserves data.
   */
  readonly preservesLocalData: boolean;
  /** True when the User should see an "update soon" banner (one release before `app_too_old`). */
  readonly shouldWarnAppUpdateSoon: boolean;
  /**
   * True when the server revision is one release away from becoming unsupported by this app.
   * Only shown after sign-in once `/api/v1/me` confirms `is_admin === true`.
   */
  readonly shouldWarnServerUpdateSoon: boolean;
  readonly minRequiredServerVersion: string;
  readonly minMobileProtocolRevision: number;
  readonly serverVersion?: string;
}

export type CompatibilityNoticeKind = 'app_update_soon' | 'server_update_soon';

export interface CompatibilityNotice {
  readonly kind: CompatibilityNoticeKind;
  readonly title: string;
  readonly message: string;
}

function normalizeRevision(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  const floored = Math.floor(value);
  return floored >= 0 ? floored : 0;
}

/**
 * Evaluates whole-number mobile protocol compatibility between this app and an
 * Outpost Instance (ADR-0037). Never compares version strings.
 */
export function evaluateProtocolCompatibility(
  server: ServerProtocolInfo,
  policy: AppProtocolPolicy = DEFAULT_APP_PROTOCOL_POLICY,
): ProtocolCompatibilityResult {
  const serverCurrent = normalizeRevision(server.mobileProtocolRevision);
  const serverMin = normalizeRevision(server.minMobileProtocolRevision);
  const serverWarn = normalizeRevision(server.warnMobileProtocolRevision);

  const appCurrent = normalizeRevision(policy.protocolRevision);
  const appMinServer = normalizeRevision(policy.minServerProtocolRevision);
  const appWarnServer = normalizeRevision(policy.warnServerProtocolRevision);

  const base = {
    minRequiredServerVersion: policy.minRequiredServerVersion,
    minMobileProtocolRevision: serverMin,
    ...(server.serverVersion ? { serverVersion: server.serverVersion } : {}),
  };

  if (serverCurrent < appMinServer) {
    return {
      ...base,
      status: 'server_too_old',
      blocked: true,
      preservesLocalData: false,
      shouldWarnAppUpdateSoon: false,
      shouldWarnServerUpdateSoon: false,
    };
  }

  if (appCurrent < serverMin) {
    return {
      ...base,
      status: 'app_too_old',
      blocked: true,
      preservesLocalData: true,
      shouldWarnAppUpdateSoon: false,
      shouldWarnServerUpdateSoon: false,
    };
  }

  const shouldWarnAppUpdateSoon = appCurrent < serverWarn;
  const shouldWarnServerUpdateSoon = serverCurrent < appWarnServer;

  let status: SignedInProtocolStatus = 'compatible';
  if (shouldWarnAppUpdateSoon) {
    status = 'warn_app_update_soon';
  } else if (shouldWarnServerUpdateSoon) {
    status = 'warn_server_update_soon';
  }

  return {
    ...base,
    status,
    blocked: false,
    preservesLocalData: false,
    shouldWarnAppUpdateSoon,
    shouldWarnServerUpdateSoon,
  };
}

export interface ResolveCompatibilityNoticeInput {
  readonly compatibility: ProtocolCompatibilityResult;
  readonly isSignedIn: boolean;
  readonly isAdmin?: boolean;
}

/**
 * Resolves which non-blocking "update soon" banner (if any) to display:
 * - User "update soon" notice whenever the server warns this app revision.
 * - Admin "Instance needs updating soon" notice ONLY after sign-in once `is_admin === true`.
 */
export function resolveCompatibilityNotice({
  compatibility,
  isSignedIn,
  isAdmin,
}: ResolveCompatibilityNoticeInput): CompatibilityNotice | null {
  if (compatibility.blocked) {
    return null;
  }
  if (compatibility.shouldWarnAppUpdateSoon) {
    return {
      kind: 'app_update_soon',
      title: 'Update Outpost soon',
      message:
        'A newer version of the Outpost app will soon be required by this Instance. Update from the store to stay connected.',
    };
  }
  if (compatibility.shouldWarnServerUpdateSoon && isSignedIn && isAdmin === true) {
    return {
      kind: 'server_update_soon',
      title: 'Instance needs updating soon',
      message: `This Outpost Instance will soon fall behind what this app supports. Plan an upgrade to Outpost ${compatibility.minRequiredServerVersion} or later.`,
    };
  }
  return null;
}

export interface ApplyProtocolCompatibilityMetadata {
  readonly capabilities?: readonly string[];
  readonly userId?: string;
  readonly isAdmin?: boolean;
}

/**
 * Applies evaluated protocol compatibility to `OutpostAuthStore`.
 *
 * Guarantees ADR-0037 / ADR-0036 non-wipe semantics for `app_too_old`: transitions
 * to `{ status: 'app_too_old' }` without revoking tokens or clearing local data.
 */
export function applyProtocolCompatibilityToStore(
  store: OutpostAuthStore,
  compatibility: ProtocolCompatibilityResult,
  metadata: ApplyProtocolCompatibilityMetadata = {},
): void {
  if (compatibility.status === 'app_too_old') {
    store.markAppTooOld({
      minMobileProtocolRevision: compatibility.minMobileProtocolRevision,
      serverVersion: compatibility.serverVersion,
    });
    return;
  }

  if (compatibility.status === 'server_too_old') {
    return;
  }

  store.updateSessionMetadata({
    protocolStatus: compatibility.status,
    ...(metadata.capabilities !== undefined
      ? { capabilities: normalizeCapabilities(metadata.capabilities) }
      : {}),
    ...(compatibility.serverVersion ? { serverVersion: compatibility.serverVersion } : {}),
    ...(metadata.userId !== undefined ? { userId: metadata.userId } : {}),
    ...(metadata.isAdmin !== undefined ? { isAdmin: metadata.isAdmin } : {}),
  });
}
