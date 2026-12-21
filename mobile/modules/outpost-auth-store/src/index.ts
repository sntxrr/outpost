import { requireOptionalNativeModule } from 'expo-modules-core';

import type { AuthCredentialRecord } from '../../../src/core/contracts';
import type {
  NativeAuthStoreBridge,
  NativeCredentialReadResult,
  NativeRefreshOptions,
  NativeRefreshResult,
  NativeSignInMarker,
} from './types';

interface RawOutpostAuthStoreNativeModule {
  readCredentials(): Promise<Record<string, unknown>>;
  saveCredentials(record: Record<string, unknown>): Promise<void>;
  clearCredentials(): Promise<void>;
  refresh(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  getSignInMarker(): Promise<Record<string, unknown>>;
  hasInstallMarker(): Promise<boolean>;
  writeInstallMarker(): Promise<void>;
}

function getNativeModule(): RawOutpostAuthStoreNativeModule | null {
  return requireOptionalNativeModule<RawOutpostAuthStoreNativeModule>('OutpostAuthStore');
}

function parseCredentialRecord(raw: unknown): AuthCredentialRecord | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const instanceUrl = obj.instance_url ?? obj.instanceUrl;
  const clientId = obj.client_id ?? obj.clientId;
  const familyId = obj.family_id ?? obj.familyId;
  const refreshToken = obj.refresh_token ?? obj.refreshToken;
  const accessToken = obj.access_token ?? obj.accessToken;
  const accessExpiresAt = obj.access_expires_at ?? obj.accessExpiresAt;
  const pendingAttemptId = obj.pending_attempt_id ?? obj.pendingAttemptId ?? null;

  if (
    typeof instanceUrl !== 'string' ||
    !instanceUrl ||
    typeof clientId !== 'string' ||
    !clientId ||
    typeof familyId !== 'string' ||
    !familyId ||
    typeof refreshToken !== 'string' ||
    !refreshToken ||
    typeof accessToken !== 'string' ||
    !accessToken ||
    typeof accessExpiresAt !== 'string' ||
    !accessExpiresAt ||
    (pendingAttemptId !== null && typeof pendingAttemptId !== 'string')
  ) {
    return null;
  }

  return {
    instanceUrl,
    clientId,
    familyId,
    refreshToken,
    accessToken,
    accessExpiresAt,
    pendingAttemptId,
  };
}

function serializeCredentialRecord(record: AuthCredentialRecord): Record<string, unknown> {
  return {
    instance_url: record.instanceUrl,
    client_id: record.clientId,
    family_id: record.familyId,
    refresh_token: record.refreshToken,
    access_token: record.accessToken,
    access_expires_at: record.accessExpiresAt,
    pending_attempt_id: record.pendingAttemptId,
  };
}

function parseReadResult(raw: Record<string, unknown>): NativeCredentialReadResult {
  if (raw.status === 'empty') {
    return { status: 'empty' };
  }
  if (raw.status === 'temporarily_unavailable') {
    return {
      status: 'temporarily_unavailable',
      message:
        typeof raw.message === 'string'
          ? raw.message
          : 'Stored credentials are temporarily unavailable',
      code: typeof raw.code === 'string' ? raw.code : undefined,
    };
  }
  if (raw.status === 'ok') {
    const parsed = parseCredentialRecord(raw.record);
    if (!parsed) {
      return {
        status: 'unreadable',
        message: 'Stored credential payload is missing required fields',
        code: 'malformed_record',
      };
    }
    return { status: 'ok', record: parsed };
  }
  return {
    status: 'unreadable',
    message: typeof raw.message === 'string' ? raw.message : 'Stored credentials could not be read',
    code: typeof raw.code === 'string' ? raw.code : undefined,
  };
}

function parseRefreshResult(raw: Record<string, unknown>): NativeRefreshResult {
  switch (raw.status) {
    case 'ok':
      if (
        typeof raw.accessToken === 'string' &&
        typeof raw.accessExpiresAt === 'string' &&
        typeof raw.familyId === 'string'
      ) {
        return {
          status: 'ok',
          accessToken: raw.accessToken,
          accessExpiresAt: raw.accessExpiresAt,
          familyId: raw.familyId,
        };
      }
      return {
        status: 'transient_error',
        message: 'Native refresh returned an incomplete token payload',
      };
    case 'no_credentials':
      return { status: 'no_credentials' };
    case 'app_too_old':
      return {
        status: 'app_too_old',
        minMobileProtocolRevision:
          typeof raw.minMobileProtocolRevision === 'number'
            ? raw.minMobileProtocolRevision
            : undefined,
        serverVersion: typeof raw.serverVersion === 'string' ? raw.serverVersion : undefined,
      };
    case 'terminal_rejected':
      return {
        status: 'terminal_rejected',
        reason:
          raw.reason === 'unreadable_credentials' ? 'unreadable_credentials' : 'refresh_rejected',
        message: typeof raw.message === 'string' ? raw.message : undefined,
        errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : undefined,
      };
    default:
      return {
        status: 'transient_error',
        message: typeof raw.message === 'string' ? raw.message : 'Token refresh failed',
        httpStatus: typeof raw.httpStatus === 'number' ? raw.httpStatus : undefined,
        errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : undefined,
      };
  }
}

function parseSignInMarker(raw: Record<string, unknown>): NativeSignInMarker {
  if (raw.signedIn !== true) {
    return { signedIn: false };
  }
  return {
    signedIn: true,
    instanceUrl: typeof raw.instanceUrl === 'string' ? raw.instanceUrl : undefined,
    familyId: typeof raw.familyId === 'string' ? raw.familyId : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

function requireNativeModule(): RawOutpostAuthStoreNativeModule {
  const mod = getNativeModule();
  if (!mod) {
    throw new Error(
      'OutpostAuthStore native module is not available in this runtime. Use a development build or inject a NativeAuthStoreBridge in tests.',
    );
  }
  return mod;
}

export function isNativeOutpostAuthStoreAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Default Expo native module bridge backed by Swift (iOS Keychain + App Group flock)
 * and Kotlin (Android Keystore AES-256-GCM + ReentrantLock).
 */
export function createNativeAuthStoreBridge(): NativeAuthStoreBridge {
  return {
    async readCredentials(): Promise<NativeCredentialReadResult> {
      const raw = await requireNativeModule().readCredentials();
      return parseReadResult(raw);
    },
    async saveCredentials(record: AuthCredentialRecord): Promise<void> {
      await requireNativeModule().saveCredentials(serializeCredentialRecord(record));
    },
    async clearCredentials(): Promise<void> {
      await requireNativeModule().clearCredentials();
    },
    async refresh(options: NativeRefreshOptions = {}): Promise<NativeRefreshResult> {
      const raw = await requireNativeModule().refresh({
        force: options.force ?? false,
        staleAccessToken: options.staleAccessToken ?? null,
        leewaySeconds: options.leewaySeconds ?? null,
        protocolRevision: options.protocolRevision ?? null,
        deviceName: options.deviceName ?? null,
        devicePlatform: options.devicePlatform ?? null,
        appVersion: options.appVersion ?? null,
        lockTimeoutMs: options.lockTimeoutMs ?? null,
      });
      return parseRefreshResult(raw);
    },
    async getSignInMarker(): Promise<NativeSignInMarker> {
      const raw = await requireNativeModule().getSignInMarker();
      return parseSignInMarker(raw);
    },
    async hasInstallMarker(): Promise<boolean> {
      return requireNativeModule().hasInstallMarker();
    },
    async writeInstallMarker(): Promise<void> {
      await requireNativeModule().writeInstallMarker();
    },
  };
}

export { createMemoryAuthStoreBridge } from './memory-bridge';
export type { MemoryAuthStoreBridge, MemoryAuthStoreBridgeOptions } from './memory-bridge';
export {
  DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS,
  DEFAULT_MOBILE_PROTOCOL_REVISION,
} from './types';
export type {
  NativeAuthStoreBridge,
  NativeCredentialReadResult,
  NativeRefreshOptions,
  NativeRefreshResult,
  NativeSignInMarker,
} from './types';
