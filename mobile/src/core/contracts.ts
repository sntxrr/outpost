import type { AccessTokenProvider, OutpostApiClient } from '@outpost/api-client';
import type { ReactNode } from 'react';

/**
 * Full credential record persisted by `outpost-auth-store` (#1042) in the iOS
 * standard Keychain access group (this-device-only) or Android Keystore.
 */
export interface AuthCredentialRecord {
  readonly instanceUrl: string;
  readonly clientId: string;
  readonly familyId: string;
  readonly refreshToken: string;
  readonly accessToken: string;
  readonly accessExpiresAt: string;
  readonly pendingAttemptId: string | null;
}

/**
 * Result of comparing app and Instance mobile protocol revisions (ADR-0037).
 */
export type ProtocolCompatibilityStatus =
  | 'compatible'
  | 'warn_app_update_soon'
  | 'warn_server_update_soon'
  | 'server_too_old'
  | 'app_too_old';

/**
 * Metadata attached when an Instance requires a newer mobile protocol revision
 * (`app_too_old`, ADR-0037). `minMobileProtocolRevision` comes from HTTP 426 or
 * `/api/v1/meta`; optional `serverVersion` is sourced from `/api/v1/meta`.
 */
export interface AppTooOldDetails {
  readonly minMobileProtocolRevision?: number;
  readonly serverVersion?: string;
}

/**
 * Terminal reasons that end a mobile sign-in and require wiping local device data (ADR-0036).
 * Routine 15-minute access expiry, transient network failures, and `app_too_old` never
 * produce a terminal wipe.
 */
export type TerminalWipeReason =
  | 'user_sign_out'
  | 'refresh_rejected'
  | 'auth_revoked'
  | 'unreadable_credentials'
  | 'fresh_install';

export type SignedOutReason = 'initial' | TerminalWipeReason;

/**
 * Ordered wipe stages guaranteeing credentials & shared sign-in markers are cleared
 * first before SQLite databases, file tiers, and in-memory cleanup run.
 */
export type TerminalWipeStage = 'credentials' | 'storage' | 'cache' | 'cleanup';

export interface RegisterTerminalWipeOptions {
  readonly stage?: TerminalWipeStage;
}

/**
 * Auth session state exposed across screens, sync, queue, and settings (#1042–#1047).
 */
export type AuthSessionState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'signed_out';
      readonly reason: SignedOutReason;
    }
  | ({
      /**
       * Server rejected this app as below min_mobile_protocol_revision BEFORE token
       * validation. Local data is preserved without revoking or wiping (ADR-0037).
       */
      readonly status: 'app_too_old';
      readonly instanceUrl: string;
    } & AppTooOldDetails)
  | {
      readonly status: 'signed_in';
      readonly instanceUrl: string;
      readonly familyId: string;
      readonly userId?: string;
      readonly isAdmin?: boolean;
      readonly protocolStatus: Exclude<
        ProtocolCompatibilityStatus,
        'server_too_old' | 'app_too_old'
      >;
      readonly capabilities: readonly string[];
    };

/**
 * Strict refresh outcome separating non-destructive retries / update blocks
 * from definitive terminal rejections (#1042, #1043).
 */
export type RefreshTokenResult =
  | {
      readonly status: 'ok';
      readonly accessToken: string;
      readonly accessExpiresAt: string;
    }
  | {
      readonly status: 'transient_error';
      readonly error: unknown;
      /** Native error code when known, e.g. `lock_timeout` or `network_error`. */
      readonly errorCode?: string | null;
    }
  | ({
      readonly status: 'app_too_old';
    } & AppTooOldDetails)
  | {
      readonly status: 'terminal_rejected';
      readonly reason: TerminalWipeReason;
      readonly error?: unknown;
    };

/**
 * Shared auth session and Bearer token provider seam implemented by #1042/#1043
 * and consumed by @outpost/api-client, sync (#1045), queue (#1046), and settings (#1047).
 */
export interface AuthSessionProvider {
  readonly state: AuthSessionState;
  readonly getAccessToken: AccessTokenProvider;
  readonly refreshSession: () => Promise<RefreshTokenResult>;
  readonly signOut: () => Promise<void>;
}

/**
 * Payload passed to terminal-wipe participants when sign-in ends definitively.
 * When concurrent triggers coalesce into a single active wipe pass, all observed
 * reasons are recorded in `coalescedReasons` (always including `reason`).
 */
export interface TerminalWipeEvent {
  readonly reason: TerminalWipeReason;
  readonly coalescedReasons?: readonly TerminalWipeReason[];
  readonly instanceUrl?: string | null;
  readonly familyId?: string | null;
}

export type TerminalWipeCallback = (event: TerminalWipeEvent) => void | Promise<void>;

/**
 * Coordinator allowing storage (#1044), sync (#1045), queue (#1046), auth (#1042/#1043),
 * and final wiring (#1047) to participate in terminal device wipe without circular imports.
 *
 * Crash resilience contract (ADR-0036):
 * Concrete auth/wipe wiring (#1043 / #1047) MUST persist a durable "wipe-in-progress"
 * marker before invoking `triggerWipe` and clear that marker only after `triggerWipe`
 * resolves, re-running wipe on next launch if the marker is still present after a kill.
 */
export interface TerminalWipeCoordinator {
  readonly triggerWipe: (event: TerminalWipeEvent) => Promise<void>;
  readonly registerParticipant: (
    id: string,
    callback: TerminalWipeCallback,
    options?: RegisterTerminalWipeOptions,
  ) => () => void;
}

/**
 * Coarse app foreground/background state used by foreground-only SSE streams and
 * catch-up sync (#1045, #1046).
 */
export type ForegroundAppState = 'foreground' | 'background';

export type ForegroundLifecycleListener = (state: ForegroundAppState) => void;

/**
 * Injectable lifecycle event source (defaults to React Native AppState, replaceable in tests
 * with zero sleeps).
 */
export interface ForegroundLifecycleSource {
  readonly getState: () => ForegroundAppState;
  readonly subscribe: (listener: ForegroundLifecycleListener) => () => void;
}

export interface ForegroundLifecycleContextValue {
  readonly state: ForegroundAppState;
  readonly isForeground: boolean;
  readonly subscribe: (listener: ForegroundLifecycleListener) => () => void;
}

/**
 * Instance-reachability state driving the shared shell offline indicator (#1045).
 * Driven by actual Instance reachability, not only the OS network flag.
 */
export type InstanceReachabilityStatus = 'unknown' | 'online' | 'reconnecting' | 'offline';

export type InstanceReachabilityReason =
  | 'instance_unreachable'
  | 'network_offline'
  | 'server_error'
  | 'tls_error'
  | null;

export interface InstanceReachabilityState {
  readonly status: InstanceReachabilityStatus;
  readonly lastReachableAt: string | null;
  readonly reason: InstanceReachabilityReason;
}

/**
 * Renderer plugged into the shell's offline-indicator slot by #1045.
 */
export type OfflineIndicatorRenderer = (state: InstanceReachabilityState) => ReactNode;

/**
 * Read-only runtime identity snapshot projected from mobile/identity.manifest.json
 * into Expo config extra.outpostIdentity.
 */
export interface OutpostRuntimeIdentity {
  readonly variant: 'production' | 'development';
  readonly displayName: string;
  readonly publisherAccountType: 'individual';
  readonly iosTeamId: string | null;
  readonly ios: {
    readonly bundleIdentifier: string;
    readonly appGroup: string;
    readonly keychainAccessGroup: string;
  };
  readonly android: {
    readonly applicationId: string;
  };
  readonly oauth: {
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly scheme: string;
    readonly redirectUri: string;
  };
  readonly pushRelayUrl: string | null;
}

/**
 * Combined root runtime context consumed by hooks across mobile/src/*.
 */
export interface CoreRuntimeContextValue {
  readonly authSession: AuthSessionProvider;
  readonly apiClient: OutpostApiClient | null;
  readonly terminalWipe: TerminalWipeCoordinator;
  readonly foregroundLifecycle: ForegroundLifecycleContextValue;
  readonly reachability: InstanceReachabilityState;
  readonly renderOfflineIndicator: OfflineIndicatorRenderer;
}
