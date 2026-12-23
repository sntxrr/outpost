import { requireOptionalNativeModule } from 'expo-modules-core';

import type { AuthCredentialRecord } from '../../../src/core/contracts';
import type {
  NativeAuthStoreBridge,
  NativeCredentialReadResult,
  NativeRefreshOptions,
  NativeRefreshResult,
  NativeSignInMarker,
  SharedAppLockMetadata,
  SharedCapabilitiesMetadata,
  SharedDriveFolderEntry,
  SharedDriveFolderSnapshot,
} from './types';

interface RawOutpostAuthStoreNativeModule {
  readCredentials(): Promise<Record<string, unknown>>;
  saveCredentials(record: Record<string, unknown>): Promise<void>;
  clearCredentials(): Promise<void>;
  refresh(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  getSignInMarker(): Promise<Record<string, unknown>>;
  updateSignInMarkerUserId?(userId: string | null): Promise<void>;
  hasInstallMarker(): Promise<boolean>;
  writeInstallMarker(): Promise<void>;
  getSharedCapabilities?(): Promise<Record<string, unknown> | null>;
  setSharedCapabilities?(metadata: Record<string, unknown>): Promise<void>;
  getSharedAppLock?(): Promise<Record<string, unknown>>;
  setSharedAppLock?(metadata: Record<string, unknown>): Promise<void>;
  getSharedDriveFolders?(): Promise<Record<string, unknown> | null>;
  setSharedDriveFolders?(snapshot: Record<string, unknown>): Promise<void>;
  clearSharedMetadata?(): Promise<void>;
  clearShareHandoff?(): Promise<void>;
  setScreenPrivacyEnabled?(enabled: boolean): Promise<void>;
  copyContentUriToDurableIntake?(uri: string): Promise<Record<string, unknown>>;
  clearDurableIntake?(): Promise<void>;
  getNoBackupBaseDir?(): Promise<string>;
  ensureNoBackupDirectory?(rawPath: string): Promise<boolean>;
  readNoBackupText?(rawPath: string): Promise<string | null>;
  writeNoBackupText?(rawPath: string, content: string): Promise<void>;
  readNoBackupBytes?(rawPath: string): Promise<string | null>;
  writeNoBackupBytes?(rawPath: string, base64Content: string): Promise<void>;
  noBackupExists?(rawPath: string): Promise<boolean>;
  removeNoBackupPath?(rawPath: string): Promise<void>;
  removeNoBackupIfEmptyDir?(rawPath: string): Promise<void>;
  clearNoBackupDirContents?(rawPath: string): Promise<void>;
  getNoBackupSizeBytes?(rawPath: string): Promise<number>;
  listNoBackupFiles?(rawPath: string): Promise<string[]>;
  copyNoBackupFile?(srcRawPath: string, destRawPath: string): Promise<void>;
  moveNoBackupFile?(srcRawPath: string, destRawPath: string): Promise<void>;
}

export type AndroidNoBackupOpResult<T> =
  | { readonly handled: true; readonly value: T }
  | { readonly handled: false };

export interface NativeCopiedIntakeFile {
  readonly id: string;
  readonly kind: 'ics' | 'vcf';
  readonly filePath: string;
  readonly fileUri: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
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
  const rawUserId = typeof raw.userId === 'string' ? raw.userId : typeof raw.user_id === 'string' ? raw.user_id : undefined;
  const trimmedUserId = rawUserId?.trim();
  return {
    signedIn: true,
    instanceUrl: typeof raw.instanceUrl === 'string' ? raw.instanceUrl : undefined,
    familyId: typeof raw.familyId === 'string' ? raw.familyId : undefined,
    ...(trimmedUserId ? { userId: trimmedUserId } : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

function parseSharedCapabilities(raw: Record<string, unknown> | null | undefined): SharedCapabilitiesMetadata | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const instanceUrl = typeof raw.instanceUrl === 'string' ? raw.instanceUrl.trim() : '';
  if (!instanceUrl) {
    return null;
  }
  const rawCaps = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  const capabilities = [...new Set(rawCaps.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim()))].sort();
  const serverVersion = typeof raw.serverVersion === 'string' && raw.serverVersion.trim() ? raw.serverVersion.trim() : undefined;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : new Date().toISOString();
  return {
    instanceUrl,
    capabilities,
    ...(serverVersion ? { serverVersion } : {}),
    updatedAt,
  };
}

function parseSharedAppLock(raw: Record<string, unknown> | null | undefined): SharedAppLockMetadata {
  if (!raw || typeof raw !== 'object') {
    return { appLockEnabled: false };
  }
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : undefined;
  return {
    appLockEnabled: raw.appLockEnabled === true,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function parseSharedDriveFolders(raw: Record<string, unknown> | null | undefined): SharedDriveFolderSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const instanceUrl = typeof raw.instanceUrl === 'string' ? raw.instanceUrl.trim() : '';
  if (!instanceUrl) {
    return null;
  }
  const rawFolders = Array.isArray(raw.folders) ? raw.folders : [];
  const folders: SharedDriveFolderEntry[] = [];
  for (const item of rawFolders) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || !obj.id || typeof obj.name !== 'string' || !obj.name) continue;
    folders.push({
      id: obj.id,
      name: obj.name,
      ...(typeof obj.parentId === 'string' || obj.parentId === null ? { parentId: obj.parentId } : {}),
      ...(typeof obj.path === 'string' || obj.path === null ? { path: obj.path } : {}),
    });
  }
  const userId =
    typeof raw.userId === 'string' && raw.userId.trim()
      ? raw.userId.trim()
      : typeof raw.user_id === 'string' && raw.user_id.trim()
        ? raw.user_id.trim()
        : undefined;
  const lastUsedFolderId =
    typeof raw.lastUsedFolderId === 'string' && raw.lastUsedFolderId.trim()
      ? raw.lastUsedFolderId.trim()
      : undefined;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : new Date().toISOString();
  return {
    instanceUrl,
    ...(userId ? { userId } : {}),
    folders,
    ...(lastUsedFolderId ? { lastUsedFolderId } : {}),
    updatedAt,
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
 * Toggles Android `WindowManager.LayoutParams.FLAG_SECURE` when App Lock is enabled (#1239).
 * Safe no-op on iOS, web, and test runtimes without the native module.
 */
export async function setAndroidScreenPrivacyEnabled(enabled: boolean): Promise<void> {
  const mod = getNativeModule();
  if (mod && typeof mod.setScreenPrivacyEnabled === 'function') {
    await mod.setScreenPrivacyEnabled(Boolean(enabled));
  }
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeUint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += hasB2 ? BASE64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

function decodeBase64ToUint8Array(raw: string): Uint8Array {
  const clean = raw.trim();
  if (clean.length === 0) {
    return new Uint8Array(0);
  }
  if (clean.length % 4 !== 0) {
    throw new Error('Invalid Base64 length from native no_backup binary read.');
  }
  let padding = 0;
  if (clean.endsWith('==')) {
    padding = 2;
  } else if (clean.endsWith('=')) {
    padding = 1;
  }
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i]!);
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]!);
    const c2Char = clean[i + 2]!;
    const c3Char = clean[i + 3]!;
    const c2 = c2Char === '=' ? 0 : BASE64_ALPHABET.indexOf(c2Char);
    const c3 = c3Char === '=' ? 0 : BASE64_ALPHABET.indexOf(c3Char);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error('Invalid Base64 character from native no_backup binary read.');
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx++] = (triple >> 16) & 0xff;
    if (c2Char !== '=') {
      out[outIdx++] = (triple >> 8) & 0xff;
    }
    if (c3Char !== '=') {
      out[outIdx++] = triple & 0xff;
    }
  }
  return out;
}

/**
 * Resolves Android's OS-guaranteed `context.noBackupFilesDir` as a `file://` URI.
 * Returns `null` when unavailable (iOS/web/Jest).
 */
export async function getAndroidNoBackupBaseDir(): Promise<string | null> {
  const mod = getNativeModule();
  if (!mod || typeof mod.getNoBackupBaseDir !== 'function') {
    return null;
  }
  const uri = await mod.getNoBackupBaseDir();
  return typeof uri === 'string' && uri.trim().length > 0 ? uri : null;
}

/**
 * Ensures a directory inside Android's `context.noBackupFilesDir` exists natively.
 * Required because `expo-file-system`'s `FilePermissionService` only allows creating
 * non-existent directories under `filesDir` and `cacheDir`, not `no_backup`.
 * Returns `true` when created natively, `false` when unavailable (iOS/web/Jest).
 */
export async function ensureAndroidNoBackupDirectory(dirPath: string): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.ensureNoBackupDirectory !== 'function') {
    return false;
  }
  await mod.ensureNoBackupDirectory(dirPath);
  return true;
}

export async function readAndroidNoBackupText(
  filePath: string,
): Promise<AndroidNoBackupOpResult<string | null>> {
  const mod = getNativeModule();
  if (!mod || typeof mod.readNoBackupText !== 'function') {
    return { handled: false };
  }
  const value = await mod.readNoBackupText(filePath);
  return { handled: true, value: value ?? null };
}

export async function writeAndroidNoBackupText(
  filePath: string,
  content: string,
): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.writeNoBackupText !== 'function') {
    return false;
  }
  await mod.writeNoBackupText(filePath, content);
  return true;
}

export async function readAndroidNoBackupBytes(
  filePath: string,
): Promise<AndroidNoBackupOpResult<Uint8Array | null>> {
  const mod = getNativeModule();
  if (!mod || typeof mod.readNoBackupBytes !== 'function') {
    return { handled: false };
  }
  const base64 = await mod.readNoBackupBytes(filePath);
  if (base64 === null || base64 === undefined) {
    return { handled: true, value: null };
  }
  return { handled: true, value: decodeBase64ToUint8Array(base64) };
}

export async function writeAndroidNoBackupBytes(
  filePath: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.writeNoBackupBytes !== 'function') {
    return false;
  }
  await mod.writeNoBackupBytes(filePath, encodeUint8ArrayToBase64(bytes));
  return true;
}

export async function androidNoBackupExists(
  targetPath: string,
): Promise<AndroidNoBackupOpResult<boolean>> {
  const mod = getNativeModule();
  if (!mod || typeof mod.noBackupExists !== 'function') {
    return { handled: false };
  }
  return { handled: true, value: Boolean(await mod.noBackupExists(targetPath)) };
}

export async function removeAndroidNoBackupPath(targetPath: string): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.removeNoBackupPath !== 'function') {
    return false;
  }
  await mod.removeNoBackupPath(targetPath);
  return true;
}

export async function removeAndroidNoBackupIfEmptyDir(dirPath: string): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.removeNoBackupIfEmptyDir !== 'function') {
    return false;
  }
  await mod.removeNoBackupIfEmptyDir(dirPath);
  return true;
}

export async function clearAndroidNoBackupDirContents(dirPath: string): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.clearNoBackupDirContents !== 'function') {
    return false;
  }
  await mod.clearNoBackupDirContents(dirPath);
  return true;
}

export async function getAndroidNoBackupSizeBytes(
  targetPath: string,
): Promise<AndroidNoBackupOpResult<number>> {
  const mod = getNativeModule();
  if (!mod || typeof mod.getNoBackupSizeBytes !== 'function') {
    return { handled: false };
  }
  const value = await mod.getNoBackupSizeBytes(targetPath);
  return { handled: true, value: typeof value === 'number' && Number.isFinite(value) ? value : 0 };
}

export async function listAndroidNoBackupFiles(
  dirPath: string,
): Promise<AndroidNoBackupOpResult<string[]>> {
  const mod = getNativeModule();
  if (!mod || typeof mod.listNoBackupFiles !== 'function') {
    return { handled: false };
  }
  const files = await mod.listNoBackupFiles(dirPath);
  return { handled: true, value: Array.isArray(files) ? files : [] };
}

export async function copyAndroidNoBackupFile(
  srcPath: string,
  destPath: string,
): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.copyNoBackupFile !== 'function') {
    return false;
  }
  await mod.copyNoBackupFile(srcPath, destPath);
  return true;
}

export async function moveAndroidNoBackupFile(
  srcPath: string,
  destPath: string,
): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod || typeof mod.moveNoBackupFile !== 'function') {
    return false;
  }
  await mod.moveNoBackupFile(srcPath, destPath);
  return true;
}

/**
 * Copies an Android `content://` (or `file://`) `.ics` / `.vcf` URI into Outpost's
 * backup-excluded durable intake folder (`noBackupFilesDir/outpost-intake`) via the
 * native ContentResolver stream reader (#1240). Returns `null` when unavailable (e.g. iOS/Jest).
 */
export async function copyAndroidContentUriToDurableIntake(
  uri: string,
): Promise<NativeCopiedIntakeFile | null> {
  const mod = getNativeModule();
  if (!mod || typeof mod.copyContentUriToDurableIntake !== 'function') {
    return null;
  }
  const raw = await mod.copyContentUriToDurableIntake(uri);
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const kind = raw.kind === 'ics' || raw.kind === 'vcf' ? raw.kind : null;
  if (
    !kind ||
    typeof raw.id !== 'string' ||
    typeof raw.filePath !== 'string' ||
    typeof raw.fileUri !== 'string' ||
    typeof raw.originalName !== 'string' ||
    typeof raw.mimeType !== 'string' ||
    typeof raw.sizeBytes !== 'number'
  ) {
    return null;
  }
  return {
    id: raw.id,
    kind,
    filePath: raw.filePath,
    fileUri: raw.fileUri,
    originalName: raw.originalName,
    mimeType: raw.mimeType,
    sizeBytes: raw.sizeBytes,
  };
}

/**
 * Clears Android's native durable intake directory (`noBackupFilesDir/outpost-intake`)
 * on sign-out / terminal wipe (#1240). Safe no-op when unavailable.
 */
export async function clearNativeDurableIntake(): Promise<void> {
  const mod = getNativeModule();
  if (mod && typeof mod.clearDurableIntake === 'function') {
    await mod.clearDurableIntake();
  }
}

/**
 * Clears the native Share hand-off directory (`<AppGroup>/outpost-handoff` on iOS,
 * `noBackupFilesDir/outpost-handoff` on Android) on sign-out / terminal wipe (#1241).
 * Safe no-op when unavailable.
 */
export async function clearNativeShareHandoff(): Promise<void> {
  const mod = getNativeModule();
  if (mod && typeof mod.clearShareHandoff === 'function') {
    await mod.clearShareHandoff();
  }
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
    async updateSignInMarkerUserId(userId: string | null): Promise<void> {
      const mod = requireNativeModule();
      if (typeof mod.updateSignInMarkerUserId === 'function') {
        await mod.updateSignInMarkerUserId(userId);
      }
    },
    async hasInstallMarker(): Promise<boolean> {
      return requireNativeModule().hasInstallMarker();
    },
    async writeInstallMarker(): Promise<void> {
      await requireNativeModule().writeInstallMarker();
    },
    async getSharedCapabilities(): Promise<SharedCapabilitiesMetadata | null> {
      const mod = requireNativeModule();
      if (typeof mod.getSharedCapabilities !== 'function') return null;
      return parseSharedCapabilities(await mod.getSharedCapabilities());
    },
    async setSharedCapabilities(metadata: SharedCapabilitiesMetadata): Promise<void> {
      const mod = requireNativeModule();
      if (typeof mod.setSharedCapabilities === 'function') {
        await mod.setSharedCapabilities({
          instanceUrl: metadata.instanceUrl,
          capabilities: [...metadata.capabilities],
          ...(metadata.serverVersion !== undefined ? { serverVersion: metadata.serverVersion } : {}),
          updatedAt: metadata.updatedAt,
        });
      }
    },
    async getSharedAppLock(): Promise<SharedAppLockMetadata> {
      const mod = requireNativeModule();
      if (typeof mod.getSharedAppLock !== 'function') return { appLockEnabled: false };
      return parseSharedAppLock(await mod.getSharedAppLock());
    },
    async setSharedAppLock(metadata: SharedAppLockMetadata): Promise<void> {
      const mod = requireNativeModule();
      if (typeof mod.setSharedAppLock === 'function') {
        await mod.setSharedAppLock({
          appLockEnabled: metadata.appLockEnabled,
          ...(metadata.updatedAt !== undefined ? { updatedAt: metadata.updatedAt } : {}),
        });
      }
    },
    async getSharedDriveFolders(): Promise<SharedDriveFolderSnapshot | null> {
      const mod = requireNativeModule();
      if (typeof mod.getSharedDriveFolders !== 'function') return null;
      return parseSharedDriveFolders(await mod.getSharedDriveFolders());
    },
    async setSharedDriveFolders(snapshot: SharedDriveFolderSnapshot): Promise<void> {
      const mod = requireNativeModule();
      if (typeof mod.setSharedDriveFolders === 'function') {
        await mod.setSharedDriveFolders({
          instanceUrl: snapshot.instanceUrl,
          ...(snapshot.userId !== undefined ? { userId: snapshot.userId } : {}),
          folders: snapshot.folders.map((f) => ({
            id: f.id,
            name: f.name,
            ...(f.parentId !== undefined ? { parentId: f.parentId } : {}),
            ...(f.path !== undefined ? { path: f.path } : {}),
          })),
          ...(snapshot.lastUsedFolderId !== undefined ? { lastUsedFolderId: snapshot.lastUsedFolderId } : {}),
          updatedAt: snapshot.updatedAt,
        });
      }
    },
    async clearSharedMetadata(): Promise<void> {
      const mod = requireNativeModule();
      if (typeof mod.clearSharedMetadata === 'function') {
        await mod.clearSharedMetadata();
      }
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
  SharedAppLockMetadata,
  SharedCapabilitiesMetadata,
  SharedDriveFolderEntry,
  SharedDriveFolderSnapshot,
} from './types';
