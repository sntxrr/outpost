import type { AuthCredentialRecord } from '../../../src/core/contracts';

/**
 * Current integer mobile protocol revision sent on OAuth token requests
 * via the `X-Outpost-Mobile-Protocol` header (ADR-0037).
 */
export const DEFAULT_MOBILE_PROTOCOL_REVISION = 1;

/**
 * Default access-token expiry leeway (in seconds) before triggering a proactive refresh.
 */
export const DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS = 60;

export type NativeCredentialReadResult =
  | { readonly status: 'empty' }
  | { readonly status: 'ok'; readonly record: AuthCredentialRecord }
  | {
      /**
       * Transient OS/lock unavailability (e.g., iOS `errSecInteractionNotAllowed`
       * before first unlock after reboot, or temporary lock failure). Must NEVER
       * trigger credential deletion or terminal wipe.
       */
      readonly status: 'temporarily_unavailable';
      readonly message: string;
      readonly code?: string;
    }
  | {
      /**
       * Stored credential bytes exist but are genuinely corrupted or cannot be
       * decrypted/decoded (e.g., AEAD tag failure, invalidated Keystore key,
       * corrupt JSON). Safe to clear and prompt "please sign in again".
       */
      readonly status: 'unreadable';
      readonly message: string;
      readonly code?: string;
    };

export type NativeRefreshResult =
  | {
      readonly status: 'ok';
      readonly accessToken: string;
      readonly accessExpiresAt: string;
      readonly familyId: string;
    }
  | {
      readonly status: 'no_credentials';
    }
  | {
      readonly status: 'transient_error';
      readonly message: string;
      readonly httpStatus?: number;
      readonly errorCode?: string;
    }
  | {
      readonly status: 'app_too_old';
      readonly minMobileProtocolRevision?: number;
      readonly serverVersion?: string;
    }
  | {
      readonly status: 'terminal_rejected';
      readonly reason: 'refresh_rejected' | 'unreadable_credentials';
      readonly message?: string;
      readonly errorCode?: string;
    };

export interface NativeRefreshOptions {
  /** Force a refresh even if the stored access token appears unexpired locally. */
  readonly force?: boolean;
  /**
   * Access token that failed with 401; if another thread/process has already rotated
   * away from this token while waiting for the lock, the store returns the fresh token
   * without sending a duplicate refresh request.
   */
  readonly staleAccessToken?: string | null;
  /** Seconds before access_expires_at to treat the access token as needing refresh. */
  readonly leewaySeconds?: number;
  /** Integer mobile protocol revision sent in `X-Outpost-Mobile-Protocol`. */
  readonly protocolRevision?: number;
  /**
   * Gives up on the shared refresh lock after this many milliseconds and returns
   * `transient_error` with `errorCode: 'lock_timeout'` (iOS App Group `flock`,
   * Android in-process lock). Omit to wait as long as it takes. Background
   * refreshes pass 3000 so they skip instead of queueing behind the foreground app.
   */
  readonly lockTimeoutMs?: number;
  readonly deviceName?: string | null;
  readonly devicePlatform?: string | null;
  readonly appVersion?: string | null;
}

/**
 * Non-secret shared sign-in marker (ADR-0036) stored in the iOS App Group container
 * or Android backup-excluded private storage so native extensions can check sign-in
 * status without touching SQLite or decrypting credentials.
 */
export interface NativeSignInMarker {
  readonly signedIn: boolean;
  readonly instanceUrl?: string;
  readonly familyId?: string;
  readonly userId?: string;
  readonly updatedAt?: string;
}

/**
 * Non-auth server capability snapshot mirrored to native extensions in a separate
 * backup-excluded file (`capabilities.json`). Never determines sign-in state.
 */
export interface SharedCapabilitiesMetadata {
  readonly instanceUrl: string;
  readonly capabilities: readonly string[];
  readonly serverVersion?: string;
  readonly updatedAt: string;
}

/**
 * Non-auth App Lock flag mirrored to native extensions (`app-lock.json`) so the
 * Share Sheet hides cached Drive folder names while App Lock is enabled.
 * Never determines sign-in state.
 */
export interface SharedAppLockMetadata {
  readonly appLockEnabled: boolean;
  readonly updatedAt?: string;
}

export interface SharedDriveFolderEntry {
  readonly id: string;
  readonly name: string;
  readonly parentId?: string | null;
  readonly path?: string | null;
}

/**
 * Non-auth Drive folder tree snapshot mirrored to native extensions (`drive-folders.json`)
 * so Share Sheet can pick a destination folder without opening SQLite (ADR-0036).
 * Never determines sign-in state.
 */
export interface SharedDriveFolderSnapshot {
  readonly instanceUrl: string;
  readonly userId?: string;
  readonly folders: readonly SharedDriveFolderEntry[];
  readonly lastUsedFolderId?: string | null;
  readonly updatedAt: string;
}

/**
 * Narrow native seam exposed by `outpost-auth-store` (Swift on iOS, Kotlin on Android)
 * and mirrored by an in-memory reference bridge for Node/Jest tests.
 */
export interface NativeAuthStoreBridge {
  readCredentials(): Promise<NativeCredentialReadResult>;
  saveCredentials(record: AuthCredentialRecord): Promise<void>;
  clearCredentials(): Promise<void>;
  refresh(options?: NativeRefreshOptions): Promise<NativeRefreshResult>;
  getSignInMarker(): Promise<NativeSignInMarker>;
  updateSignInMarkerUserId?(userId: string | null): Promise<void>;
  hasInstallMarker(): Promise<boolean>;
  writeInstallMarker(): Promise<void>;
  getSharedCapabilities?(): Promise<SharedCapabilitiesMetadata | null>;
  setSharedCapabilities?(metadata: SharedCapabilitiesMetadata): Promise<void>;
  getSharedAppLock?(): Promise<SharedAppLockMetadata>;
  setSharedAppLock?(metadata: SharedAppLockMetadata): Promise<void>;
  getSharedDriveFolders?(): Promise<SharedDriveFolderSnapshot | null>;
  setSharedDriveFolders?(snapshot: SharedDriveFolderSnapshot): Promise<void>;
  clearSharedMetadata?(): Promise<void>;
}
