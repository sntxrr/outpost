import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import Constants from 'expo-constants';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Appearance, AppState, Platform, type AppStateStatus } from 'react-native';

import {
  syncAppIconForTheme,
  useIsAppIconSyncDeferred,
} from '../../modules/outpost-app-icon/src';
import type { NativeDocumentsProviderBridge } from '../../modules/outpost-documents-provider/src';
import type { NativeFileProviderBridge } from '../../modules/outpost-file-provider/src';
import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
} from '../../modules/outpost-push/src';
import {
  AuthStoreProvider,
  DEFAULT_APP_PROTOCOL_POLICY,
  DEFAULT_MOBILE_PROTOCOL_REVISION,
  applyProtocolCompatibilityToStore,
  createAuthSignOutController,
  createAuthStore,
  createFileWipeInProgressMarkerStore,
  createManagedTerminalWipeCallback,
  createMemoryAuthStoreBridge,
  createNativeAuthStoreBridge,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  createUserPhotoCacheStore,
  evaluateProtocolCompatibility,
  executeTerminalWipe,
  getDefaultDeviceMetadata,
  hasLeftoverLocalData,
  isNativeOutpostAuthStoreAvailable,
  mergeCapabilities,
  registerDeviceWipeParticipants,
  runStartupWipeRecovery,
  supportsUnifiedContacts,
  type AppProtocolPolicy,
  type AuthSignOutController,
  type NativeAuthStoreBridge,
  type OutpostAuthStore,
  type PreFirstPaintAppearanceStore,
  type SessionMetadataStore,
  type UserPhotoCacheStore,
  type WipeInProgressMarkerStore,
} from '../auth';
import {
  createFilesProviderConflictHandoffStore,
  createFilesProviderConflictIngestor,
  createFilesProviderController,
  resolveFilesProviderConflictHandoffRoot,
  teardownNativeFilesProviders,
  type FilesProviderConflictIngestor,
  type FilesProviderController,
  type FilesProviderPlatform,
} from '../files-provider';
import { BottomChromeInsetProvider } from '../layout';
import { getShellRouteDefinition, type AppId } from '../navigation/apps';
import {
  createDurableIntakeStore,
  createOsImportExternalIntentHandler,
  openImportSheet,
  resetImportBus,
  type DurableIntakeStore,
} from '../imports';
import { openComposer, resetComposerBus } from '../navigation/composer-bus';
import {
  createExternalIntentCoordinator,
  type ExternalIntentCoordinator,
  type ExternalIntentLinkingSource,
  type ExternalIntentToast,
} from '../navigation/external-intent-coordinator';
import {
  OUTPOST_LINK_SCHEMES,
  clearPendingOpenInAppTargets,
  closeAllOverlayDetails,
} from '../navigation/link-router';
import {
  createDriveFolderSnapshotPublisher,
  createShareHandoffIngestor,
  createShareHandoffStore,
  resolveShareHandoffRootDir,
  type DriveFolderSnapshotPublisher,
  type ShareHandoffIngestor,
} from '../share-handoff';
import {
  ForegroundPushBannerHost,
  OsBadgeSyncBridge,
  showNotificationTapToast,
  createDurablePushManagerPersistence,
  createExpoLocalNotificationTapSource,
  createNotificationTapRouter,
  createPushManager,
  getRegisteredLocalRemindersFactory,
  subscribeLocalRemindersFactory,
  type LocalNotificationTapSource,
  type LocalRemindersControllerHandle,
  type LocalRemindersFactory,
  type NavigateToAppOptions,
  type NotificationTapRouter,
  type NotificationTapToast,
  type PushManager,
} from '../notifications';
import { ME_CAPABILITIES_QUERY_KEY, type MeCapabilities } from '../settings/me-capabilities';
import {
  createAppLockController,
  type AppLockController,
  type LocalAuthenticator,
  type ScreenPrivacyAdapter,
} from '../security/app-lock';
import {
  clearAuthorizedImageCache,
  notifyAuthorizedImageAuthRefreshed,
} from './authorized-image-cache';
import { createOfflineIndicatorRenderer } from '../navigation/offline-indicator';
import { resetSettingsSectionRequest } from '../navigation/settings-section-bus';
import {
  isDevDiagnosticsEnabled,
  registerDevDiagnosticsTestAction,
} from '../screens/dev-diagnostics/dev-diagnostics';
import { prefetchAllContactsToCache } from '../screens/contacts/contacts-queries';
import { resetSessionDismissedUnsubscribes } from '../screens/email/MessageReaderCard';
import { clearDraftImagePreviewCache } from '../screens/email/composer/attachment-manager';
import { resetMailPreferences } from '../screens/email/mail-preferences';
import {
  createLiveAppearanceSyncController,
  type LiveAppearanceSyncController,
} from '../screens/settings/appearance-sync';
import { clearDrivePickerMemory } from '../screens/drive/drive-picker-memory';
import {
  createDriveTransferManager,
  createNativeOutpostTusTransportIfAvailable,
  isAvailableOfflineSyncChange,
  type DriveTransferManager,
} from '../screens/drive/drive-transfer-manager';
import type { DriveUploadLimits, NetworkKind } from '../screens/drive/drive-transfer-policy';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  invalidateDriveQueries,
  type DrivePreferences,
} from '../screens/drive/drive-queries';
import { registerBackgroundAvailableOffline } from '../screens/drive/drive-offline-handlers';
import {
  DRIVE_QUEUE_ERROR_CODES,
  canQueueOfflineDriveStructuralMutation,
  cancelAllWaitingMailReminders,
  createExpoBackgroundMailTaskAdapter,
  createExpoNotificationsAdapter,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  createWaitingMailReminderController,
  defineBackgroundMailSendTask,
  markLiveStorageOpening,
  registerBackgroundMailSendTask,
  registerCalendarReplayRules,
  registerContactsReplayRules,
  registerDriveReplayRules,
  registerMailReplayRules,
  registerNoteReplayRules,
  registerTaskReplayRules,
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  createBackgroundReplayGate,
  setActiveBackgroundMailSendProvider,
  setActiveBackgroundRefreshProvider,
  unregisterBackgroundMailSendTask,
  waitForHeadlessStorageIdle,
  type BackgroundMailSendTaskAdapter,
  type PendingChangesEngine,
  type PendingChangesRegistry,
  type WaitingMailReminderController,
  type WaitingReminderNotificationsAdapter,
} from '../queue';
import {
  ANDROID_NO_BACKUP_DIRNAME,
  HANDOFF_ROOT_NAMESPACE,
  INTAKE_ROOT_NAMESPACE,
  SHARED_METADATA_NAMESPACE,
  SHARED_TRANSFER_STAGING_NAMESPACE,
  attachQueryCachePersistence,
  createAutomaticFileCache,
  createDeviceSettingsStore,
  createDurableAvailableOfflineStore,
  DEVICE_SETTING_KEYS,
  createDurableDriveStagingStore,
  createDurableMailStagingStore,
  createDurableNotesStagingStore,
  createDurableUploadJobsStore,
  createDurableWave2StagingStore,
  createExpoBinaryFileStore,
  createExpoSqliteDriver,
  createExpoStorageFilesystem,
  createExpoTextFileStore,
  createOfflineNotesHydrator,
  getDefaultExpoStorageRoots,
  hydrateQueryClientFromCache,
  joinStoragePath,
  openMobileStorage,
  resolveStorageNamespaceRoots,
  type AutomaticFileCache,
  type BinaryFileStore,
  type DurableDriveStagingStore,
  type DurableMailStagingStore,
  type DurableNotesStagingStore,
  type DurableWave2StagingStore,
  type MobileStorage,
  type OfflineNotesHydrator,
  type QueryCachePersistenceHandle,
  type SqliteDatabaseDriver,
  type StorageFilesystem,
  type StorageRootPaths,
  type TextFileStore,
} from '../storage';
import {
  DEFAULT_HEALTH_PROBE_INTERVAL_MS,
  classifyReachabilityFailure,
  composeInvalidationRegistries,
  createInactiveTabInvalidationRegistry,
  createInstanceHealthProbe,
  createInstanceReachabilityTracker,
  createMailCacheInvalidationRegistry,
  createMobileSyncEngine,
  createPreferencesInvalidationRegistry,
  createPushDeviceInvalidationRegistry,
  invalidateDefaultQueriesForChange,
  runBackgroundReadPrefetch,
  runDeltaCatchUp,
  type InactiveTabInvalidationRegistryHandle,
  type InstanceHealthProbe,
  type InstanceReachabilityTracker,
  type MailCacheInvalidationHandle,
  type MobileSyncEngine,
  type SyncChangeItem,
  type SyncClock,
  type SyncTimerHandle,
} from '../sync';
import { ToastHost, closeToast } from '../surfaces';
import {
  ThemeProvider,
  useTheme,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '../theme';
import { useDesktopSurfaceSync } from '../theme/desktop-surface-sync';
import type {
  AuthSessionProvider,
  AuthSessionState,
  CoreRuntimeContextValue,
  ForegroundAppState,
  ForegroundLifecycleContextValue,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
  InstanceReachabilityState,
  OfflineIndicatorRenderer,
  OutpostRuntimeIdentity,
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeReason,
  TerminalWipeStage,
} from './contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  attachResponseSlotLease,
  createHostHttpScheduler,
  extractAndStripPriorityHeader,
  isAbortError,
  parseAppTooOldResponse,
  type HostHttpScheduler,
  type HostScheduleMeta,
  type HostSlotLease,
  type HttpRequestPriority,
} from './http';
import {
  MobileRuntimeProvider,
  useOptionalMobileRuntime,
  type MobileRuntimeContextValue,
  type MobileUserProfile,
  type StartupStorageError,
  type StartupStorageErrorStage,
} from './mobile-runtime-context';
import { StorageStartupErrorBanner } from './StorageStartupErrorBanner';

const MAX_STARTUP_STORAGE_ERRORS = 10;

function formatStartupStorageError(
  error: unknown,
  stage: StartupStorageErrorStage,
  attemptCount: number,
): StartupStorageError {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown local storage startup error';
  const message = rawMessage.trim() || 'Unknown local storage startup error';

  let code: string | undefined;
  if (error && typeof error === 'object' && 'code' in error) {
    const rawCode = (error as { readonly code?: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim()) {
      code = rawCode.trim();
    }
  }
  if (!code && error instanceof Error && error.name && error.name !== 'Error') {
    code = error.name;
  }

  return {
    message,
    ...(code ? { code } : {}),
    stage,
    occurredAt: new Date().toISOString(),
    attemptCount,
  };
}

export function resolveNativeTransferStorageDirs(
  roots: StorageRootPaths,
  platform: string = Platform.OS,
): string[] {
  const base = roots.persistentBaseDir.replace(/\/+$/, '');
  const slashIdx = base.lastIndexOf('/');
  const parent = slashIdx > 0 ? base.slice(0, slashIdx) : null;
  const dirs = new Set<string>();
  // Android fallback (filesDir) + generic persistent root
  dirs.add(joinStoragePath(base, SHARED_TRANSFER_STAGING_NAMESPACE));
  dirs.add(joinStoragePath(base, 'outpost-offline'));
  if (parent) {
    if (platform === 'ios') {
      // iOS TransferPaths.swift uses Library/Application Support/{outpost-transfers,outpost-offline}
      dirs.add(joinStoragePath(parent, 'Library', 'Application Support', SHARED_TRANSFER_STAGING_NAMESPACE));
      dirs.add(joinStoragePath(parent, 'Library', 'Application Support', 'outpost-offline'));
    } else if (platform === 'android') {
      // Android TransferPaths.kt / OutpostAuthStoreProvider use noBackupFilesDir for transfers,
      // offline files, durable Share hand-off, durable intake, and non-auth shared metadata (never cacheDir).
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, SHARED_TRANSFER_STAGING_NAMESPACE));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, 'outpost-offline'));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, HANDOFF_ROOT_NAMESPACE));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, INTAKE_ROOT_NAMESPACE));
      dirs.add(joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME, SHARED_METADATA_NAMESPACE));
    }
  }
  // Shared App Group (iOS) / no_backup (Android) extension transfer staging, hand-off, intake, and metadata.
  if (platform === 'android' && roots.handoffBaseDir?.trim()) {
    dirs.add(joinStoragePath(roots.handoffBaseDir, 'outpost-offline'));
  }
  const namespaces = resolveStorageNamespaceRoots(roots);
  if (namespaces.sharedTransferStagingDir) {
    dirs.add(namespaces.sharedTransferStagingDir);
  }
  if (namespaces.sharedMetadataDir) {
    dirs.add(namespaces.sharedMetadataDir);
  }
  if (namespaces.handoffNamespaceDir) {
    dirs.add(namespaces.handoffNamespaceDir);
  }
  if (namespaces.intakeNamespaceDir) {
    dirs.add(namespaces.intakeNamespaceDir);
  }
  return [...dirs];
}

const DEFAULT_AUTH_SESSION: AuthSessionProvider = {
  state: { status: 'signed_out', reason: 'initial' },
  getAccessToken: () => null,
  // Placeholder default must never return `terminal_rejected`, which would ask
  // callers following the contract to run a destructive wipe before auth is wired.
  refreshSession: async () => ({
    status: 'transient_error',
    error: new Error('AuthSessionProvider is not configured'),
  }),
  signOut: async () => undefined,
};

const DEFAULT_REACHABILITY: InstanceReachabilityState = {
  status: 'unknown',
  lastReachableAt: null,
  reason: null,
};

const DEFAULT_RENDER_OFFLINE_INDICATOR: OfflineIndicatorRenderer = () => null;

const WIPE_STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

interface RegisteredWipeParticipant {
  readonly callback: TerminalWipeCallback;
  readonly stage: TerminalWipeStage;
  readonly order: number;
}

function mapAppStateStatus(status: AppStateStatus | string | null | undefined): ForegroundAppState {
  return status === 'active' ? 'foreground' : 'background';
}

export function createReactNativeForegroundLifecycleSource(): ForegroundLifecycleSource {
  return {
    getState: () => mapAppStateStatus(AppState.currentState),
    subscribe: (listener) => {
      let lastState = mapAppStateStatus(AppState.currentState);
      const subscription = AppState.addEventListener('change', (nextStatus) => {
        const mapped = mapAppStateStatus(nextStatus);
        if (mapped === lastState) {
          return;
        }
        lastState = mapped;
        listener(mapped);
      });
      return () => {
        subscription.remove();
      };
    },
  };
}

const DEFAULT_FOREGROUND_SOURCE = createReactNativeForegroundLifecycleSource();

// Define the background refresh & mail-send handler synchronously at JS bundle
// startup on native iOS/Android so headless background wakeups (iOS
// BGAppRefreshTask/BGProcessingTask and Android PeriodicWorkRequest) find the
// task already defined before any React components mount (ADR-0036 / #1089 / #1318).
// Never touches notification permissions at module load time.
if (
  (Platform.OS === 'ios' || Platform.OS === 'android') &&
  typeof process?.env?.JEST_WORKER_ID === 'undefined'
) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskManager = require('expo-task-manager') as Parameters<
      typeof createExpoBackgroundMailTaskAdapter
    >[0] extends { readonly taskManager?: infer T }
      ? T
      : never;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const backgroundTask = require('../../modules/outpost-background-refresh/src') as Parameters<
      typeof createExpoBackgroundMailTaskAdapter
    >[0] extends { readonly backgroundTask?: infer T }
      ? T
      : never;
    defineBackgroundMailSendTask({
      adapter: createExpoBackgroundMailTaskAdapter({
        taskManager,
        backgroundTask,
      }),
    });
  } catch {
    // Ignore when native background task modules are unavailable (e.g. Expo Go / web).
  }
}

function createForegroundLifecycleBridge(
  source: ForegroundLifecycleSource,
  initialOnBeforeNotify?: (next: ForegroundAppState) => void,
) {
  const subscribers = new Set<ForegroundLifecycleListener>();
  let unsubscribeSource: (() => void) | null = null;
  let lastEmitted = source.getState();
  let onBeforeNotify = initialOnBeforeNotify;

  const ensureSubscribed = () => {
    if (unsubscribeSource) {
      return;
    }
    lastEmitted = source.getState();
    unsubscribeSource = source.subscribe((next) => {
      if (next === lastEmitted) {
        return;
      }
      lastEmitted = next;
      onBeforeNotify?.(next);
      for (const listener of [...subscribers]) {
        listener(next);
      }
    });
  };

  return {
    getSnapshot: () => source.getState(),
    setOnBeforeNotify: (nextHandler: ((next: ForegroundAppState) => void) | undefined) => {
      onBeforeNotify = nextHandler;
    },
    subscribe: (listener: ForegroundLifecycleListener) => {
      subscribers.add(listener);
      ensureSubscribed();
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0 && unsubscribeSource) {
          unsubscribeSource();
          unsubscribeSource = null;
        }
      };
    },
  };
}

const EMPTY_STARTUP_STORAGE_ERRORS: readonly StartupStorageError[] = [];

function createStartupErrorOfflineIndicatorRenderer(
  error: StartupStorageError,
  retrying: boolean,
  onRetry: () => void,
  baseRenderer: OfflineIndicatorRenderer,
): OfflineIndicatorRenderer {
  return function renderOfflineIndicatorWithStartupError(state) {
    return (
      <>
        <StorageStartupErrorBanner error={error} retrying={retrying} onRetry={onRetry} />
        {baseRenderer(state)}
      </>
    );
  };
}

const CoreRuntimeContext = createContext<CoreRuntimeContextValue | null>(null);

export interface LiveMobileRuntimeConfig {
  readonly authBridge?: NativeAuthStoreBridge;
  readonly storageRoots?: StorageRootPaths;
  readonly sqliteDriver?: SqliteDatabaseDriver;
  readonly filesystem?: StorageFilesystem;
  readonly textFileStore?: TextFileStore;
  readonly binaryFileStore?: BinaryFileStore;
  readonly fetchImpl?: typeof fetch;
  readonly protocolPolicy?: AppProtocolPolicy;
  /** Subscribe to `expo-network` OS connectivity hints (default `true`). */
  readonly enableNetworkListener?: boolean;
  /** Register Outpost's native background refresh & 24h queued-mail flush worker when signed in (default `true`). */
  readonly enableBackgroundMailTask?: boolean;
  /** Eagerly pre-cache all Contacts (list + full detail records) on sign-in (default `true`). */
  readonly enableContactsPrefetch?: boolean;
  /** Eagerly hydrate offline Markdown note text (`500 MiB` store) on sign-in & cache rebuilds (default `true`). */
  readonly enableNotesPrefetch?: boolean;
  /** Injectable `outpost-background-refresh` / `expo-task-manager` adapter for tests. */
  readonly backgroundTaskAdapter?: BackgroundMailSendTaskAdapter;
  /** Injectable `expo-notifications` adapter for contextual ~2h waiting-mail reminders. */
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter;
  /** Injectable `outpost-push` native bridge for push lifecycle, badge sync, taps, and wipe (#1182). */
  readonly pushBridge?: OutpostPushBridge;
  /** Injectable local-notification tap source (defaults to lazy `expo-notifications` listener). */
  readonly localNotificationTapSource?: LocalNotificationTapSource | null;
  /** Injectable Wave 4 local-reminders factory override (defaults to `registerLocalRemindersFactory`). */
  readonly localRemindersFactory?: LocalRemindersFactory | null;
  /** Enable automatic push registration, foreground check-in, and native sweeps (default `true`). */
  readonly enablePushManager?: boolean;
  /** Enable syncing `useShellBadgeCounts` to native `setBadgeCount` (default `true`). */
  readonly enableBadgeSync?: boolean;
  /** Optional custom App navigation handler for notification taps (defaults to Expo Router). */
  readonly navigateToApp?: (
    appId: AppId,
    options?: NavigateToAppOptions,
  ) => void | Promise<void>;
  /** Optional custom toast handler when a tapped notification target is unavailable. */
  readonly onNotificationTapToast?: (toast: NotificationTapToast) => void;
  /** Optional injectable OS Linking source for external deep-link / mailto: intents (#1238). */
  readonly linking?: ExternalIntentLinkingSource | null;
  /** Optional App Lock deferral predicate for external intents (#1238 / #1239). */
  readonly isAppLocked?: () => boolean;
  /** Optional injectable biometric/passcode authenticator for App Lock (#1239). */
  readonly appLockAuthenticator?: LocalAuthenticator;
  /** Optional injectable Android FLAG_SECURE adapter for App Lock (#1239). */
  readonly appLockScreenPrivacy?: ScreenPrivacyAdapter;
  /** Optional platform override for the cross-platform Files provider controller (#1246). */
  readonly filesProviderPlatform?: FilesProviderPlatform;
  /** Optional injectable iOS File Provider bridge for tests (#1246). */
  readonly fileProviderBridge?: NativeFileProviderBridge;
  /** Optional injectable Android DocumentsProvider bridge for tests (#1246). */
  readonly documentsProviderBridge?: NativeDocumentsProviderBridge;
  /** Optional custom toast handler for external-intent notices (mismatch / signed-out). */
  readonly onExternalIntentToast?: (toast: ExternalIntentToast) => void;
  /** Initial retry delay (ms) when `/api/v1/me` fails after sign-in (default 2000ms). */
  readonly profileRetryInitialDelayMs?: number;
  /**
   * Maximum time (ms) to hold the native splash screen while cold-launch local
   * storage opens and compact hot query snapshots hydrate when `signedInUserId`
   * is already known from persisted session metadata (default `COLD_LAUNCH_HYDRATION_TIMEOUT_MS` = 1500ms).
   */
  readonly coldLaunchHydrationTimeoutMs?: number;
  /** Optional callback invoked when boot wipe recovery + pre-first-paint hydration complete. */
  readonly onReady?: () => void;
}

export interface RootProvidersProps {
  readonly children: React.ReactNode;
  /** Optional pre-configured QueryClient (e.g. cache-hydrated in #1044/#1047). */
  readonly queryClient?: QueryClient;
  /** Auth session & Bearer token provider adapter (#1042/#1043/#1047). */
  readonly authSession?: AuthSessionProvider;
  /** Configured @outpost/api-client instance for the active signed-in Instance. */
  readonly apiClient?: OutpostApiClient | null;
  /** Root terminal-wipe callback invoked after registered wipe participants (#1047). */
  readonly onTerminalWipe?: TerminalWipeCallback;
  /** Foreground/background lifecycle source (injectable for deterministic tests). */
  readonly foregroundLifecycleSource?: ForegroundLifecycleSource;
  /** Instance-reachability state driving the shell offline-indicator slot (#1045). */
  readonly reachability?: InstanceReachabilityState;
  /** Renderer mounted in AppShell's offline-indicator slot (#1045). */
  readonly renderOfflineIndicator?: OfflineIndicatorRenderer;
  /** Optional pre-first-paint Appearance preferences hydrated from local storage (#1047). */
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
  /**
   * Enables full Stage B live runtime composition (OutpostAuthStore, crash-resilient
   * startup wipe recovery, pre-first-paint Appearance hydration, per-User MobileStorage,
   * MobileSyncEngine, PendingChangesEngine, and OfflineIndicator).
   * Enabled by `mobile/app/_layout.tsx`; omitted by lightweight unit tests.
   */
  readonly enableLiveRuntime?: boolean;
  /** Injectable overrides for live runtime composition (implicitly enables live runtime). */
  readonly liveRuntime?: LiveMobileRuntimeConfig;
}

interface ThemeBridgeHandle {
  apply(patch: {
    readonly paletteId?: PaletteId;
    readonly mode?: ModePreference;
    readonly desktopSurface?: SurfaceStyle;
    readonly syncWithAccount?: boolean;
  }): void;
  reset(): void;
}

function NativeAppearanceSyncBridge() {
  const { mode } = useTheme();
  useEffect(() => {
    if (typeof Appearance?.setColorScheme !== 'function') {
      return;
    }
    try {
      Appearance.setColorScheme(mode === 'system' ? 'auto' : mode);
    } catch {
      // Ignore in test/web environments where native Appearance overrides are unavailable.
    }
  }, [mode]);
  return null;
}

function ThemeControllerBridge({
  bridgeRef,
  ready,
  isForeground,
}: {
  readonly bridgeRef: React.MutableRefObject<ThemeBridgeHandle | null>;
  readonly ready: boolean;
  readonly isForeground: boolean;
}) {
  const { paletteId, setPaletteId, setMode, setSyncWithAccount } = useTheme();
  const { setDesktopSurface } = useDesktopSurfaceSync();
  const isAppIconSyncDeferred = useIsAppIconSyncDeferred();
  // Track the baseline palette from boot hydration, remote preference sync,
  // sign-out reset, or the last explicit icon sync. Only an explicit local
  // palette pick triggers iOS setAlternateIconName (always using the adaptive
  // `'system'` icon set so Light/Dark mode toggles, remote syncs, and sign-out
  // never trigger iOS's modal "You have changed the icon" alert).
  const baselinePaletteRef = useRef<PaletteId>(paletteId);
  const initializedRef = useRef(false);

  useEffect(() => {
    bridgeRef.current = {
      apply(patch) {
        if (patch.paletteId !== undefined) {
          baselinePaletteRef.current = patch.paletteId;
          setPaletteId(patch.paletteId);
        }
        if (patch.mode !== undefined) {
          setMode(patch.mode);
        }
        if (patch.desktopSurface !== undefined) {
          setDesktopSurface(patch.desktopSurface);
        }
        if (patch.syncWithAccount !== undefined) {
          setSyncWithAccount(patch.syncWithAccount);
        }
      },
      reset() {
        baselinePaletteRef.current = 'graphite';
        setPaletteId('graphite');
        setMode('system');
        setDesktopSurface('flat');
        setSyncWithAccount(true);
      },
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [bridgeRef, setDesktopSurface, setMode, setPaletteId, setSyncWithAccount]);

  useEffect(() => {
    if (!ready) {
      baselinePaletteRef.current = paletteId;
      return;
    }
    if (!initializedRef.current) {
      initializedRef.current = true;
      baselinePaletteRef.current = paletteId;
      return;
    }
    if (!isForeground || isAppIconSyncDeferred) {
      return;
    }
    if (paletteId === baselinePaletteRef.current) {
      return;
    }
    baselinePaletteRef.current = paletteId;
    void syncAppIconForTheme(paletteId, 'system');
  }, [ready, isForeground, isAppIconSyncDeferred, paletteId]);

  return null;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DEFAULT_API_REQUEST_TIMEOUT_MS = 8_000;
const MAX_CACHED_PROFILE_PHOTO_BYTES = 5 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 63];
    out += BASE64_CHARS[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[triple & 63] : '=';
  }
  return out;
}

/**
 * Resolves the default `fetch` implementation for live mobile runtime:
 * uses `expo/fetch` on native iOS/Android so `ReadableStream` SSE streams and
 * `AbortSignal` cancellations work natively, and falls back to `globalThis.fetch`
 * in Node/Jest tests and web runtimes.
 */
function resolveDefaultMobileFetch(): typeof fetch {
  if (
    (Platform.OS === 'ios' || Platform.OS === 'android') &&
    typeof process?.env?.JEST_WORKER_ID === 'undefined'
  ) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const expoFetchMod = require('expo/fetch') as { fetch?: typeof fetch };
      if (typeof expoFetchMod.fetch === 'function') {
        return expoFetchMod.fetch;
      }
    } catch {
      // Fall back to globalThis.fetch when expo/fetch is unavailable.
    }
  }
  return globalThis.fetch;
}

function defaultNavigateToApp(appId: AppId): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { router } = require('expo-router') as {
      router?: { navigate?: (href: string) => void };
    };
    router?.navigate?.(getShellRouteDefinition(appId).href);
  } catch {
    // Ignore when rendered outside an Expo Router navigation tree (e.g. isolated tests).
  }
}

function parseBearerTokenFromHeader(headerValue: string | null): string | null {
  if (!headerValue) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match?.[1]?.trim() || null;
}

export interface CreateRuntimeApiFetchOptions {
  readonly baseFetch: typeof fetch;
  readonly protocolRevision: number;
  readonly reachability: InstanceReachabilityTracker;
  readonly signOutController: AuthSignOutController;
  readonly scheduler?: HostHttpScheduler;
  readonly defaultPriority?: HttpRequestPriority;
  /**
   * Lightweight high-priority health probe invoked on foreground request
   * timeouts so pool-starved or slow-endpoint timeouts verify actual Instance
   * reachability instead of falsely latching `onlineManager` offline.
   */
  readonly probeHealth?: () => void | Promise<unknown>;
  readonly requestTimeoutMs?: number;
  readonly clock?: Pick<SyncClock, 'setTimeout' | 'clearTimeout'>;
}

export function createRuntimeApiFetch(options: CreateRuntimeApiFetchOptions): typeof fetch {
  const {
    baseFetch,
    protocolRevision,
    reachability,
    signOutController,
    scheduler,
    defaultPriority = 'foreground',
    probeHealth,
    requestTimeoutMs = DEFAULT_API_REQUEST_TIMEOUT_MS,
    clock,
  } = options;

  const scheduleTimeout = (cb: () => void, ms: number): SyncTimerHandle =>
    clock ? clock.setTimeout(cb, ms) : (setTimeout(cb, ms) as unknown as SyncTimerHandle);
  const cancelTimeout = (handle: SyncTimerHandle): void => {
    if (clock) {
      clock.clearTimeout(handle);
    } else {
      clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
    }
  };

  const fetchWithTimeout = async (
    request: Request,
    outerSignal: AbortSignal | null | undefined,
    priority: HttpRequestPriority,
  ): Promise<Response> => {
    const executeAttempt = async (
      meta?: HostScheduleMeta,
      lease?: HostSlotLease,
    ): Promise<Response> => {
      const reqController = new AbortController();
      let timedOut = false;
      const onOuterAbort = () => reqController.abort();
      if (outerSignal?.aborted) {
        reqController.abort();
      } else {
        outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timeoutId =
        requestTimeoutMs > 0 && !reqController.signal.aborted
          ? scheduleTimeout(() => {
              timedOut = true;
              reqController.abort();
            }, requestTimeoutMs)
          : null;

      try {
        const timedReq = new Request(request, { signal: reqController.signal });
        const response = await baseFetch(timedReq);
        if (lease) {
          return attachResponseSlotLease(response, lease, { method: request.method });
        }
        return response;
      } catch (error) {
        lease?.release();
        if (outerSignal?.aborted || (!timedOut && isAbortError(error))) {
          throw error;
        }
        const effectiveError = timedOut ? new Error('Request timed out') : error;
        // Background hydration traffic must never directly flip the app offline.
        if (priority !== 'background') {
          if (timedOut) {
            if (reachability.getOsNetworkConnected() === false) {
              reachability.recordFailure('network_offline');
            } else if (probeHealth) {
              void Promise.resolve(probeHealth()).catch(() => undefined);
            } else if (!meta || (!meta.waitedInQueue && meta.activeOnHost <= 1)) {
              const reason =
                classifyReachabilityFailure({
                  error: effectiveError,
                  osNetworkConnected: reachability.getOsNetworkConnected(),
                }) ?? 'instance_unreachable';
              reachability.recordFailure(reason);
            }
          } else {
            const reason = classifyReachabilityFailure({
              error: effectiveError,
              osNetworkConnected: reachability.getOsNetworkConnected(),
            });
            if (reason) {
              reachability.recordFailure(reason);
            }
          }
        }
        throw effectiveError;
      } finally {
        if (timeoutId !== null) {
          cancelTimeout(timeoutId);
        }
        outerSignal?.removeEventListener('abort', onOuterAbort);
      }
    };

    if (scheduler) {
      const lease = await scheduler.acquire(request.url, { priority, signal: outerSignal });
      return executeAttempt(lease.meta, lease);
    }
    return executeAttempt();
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const prepared = extractAndStripPriorityHeader(input, init, defaultPriority);
    const baseReq = new Request(prepared.input, prepared.init);
    const headers = new Headers(baseReq.headers);
    if (!headers.has(MOBILE_PROTOCOL_HEADER)) {
      headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    }
    const outerSignal =
      prepared.init?.signal ??
      (typeof prepared.input !== 'string' && !(prepared.input instanceof URL)
        ? prepared.input.signal
        : baseReq.signal);
    const firstReq = new Request(baseReq, { headers });
    const retryTemplate = firstReq.clone();
    let retried = false;

    try {
      const response = await fetchWithTimeout(firstReq, outerSignal, prepared.priority);

      if (response.status === 426) {
        reachability.recordSuccess();
        const details = await parseAppTooOldResponse(response);
        await signOutController.handleApiAuthFailure({
          origin: 'api',
          status: 426,
          errorCode: 'app_too_old',
          ...details,
        });
        return response;
      }

      if (response.status === 401) {
        reachability.recordSuccess();
        const staleAccessToken = parseBearerTokenFromHeader(firstReq.headers.get('Authorization'));
        const outcome = await signOutController.handleApiAuthFailure(
          { origin: 'api', status: 401 },
          { staleAccessToken },
        );
        if (outcome.action === 'retry_with_token') {
          notifyAuthorizedImageAuthRefreshed();
          // Cancel the discarded 401 response body first so its per-host slot
          // releases immediately before acquiring a slot for the retry.
          void response.body?.cancel().catch(() => undefined);
          retried = true;
          const retryHeaders = new Headers(retryTemplate.headers);
          retryHeaders.set('Authorization', `Bearer ${outcome.accessToken}`);
          const retryReq = new Request(retryTemplate, { headers: retryHeaders });
          const retryResp = await fetchWithTimeout(retryReq, outerSignal, prepared.priority);
          if (retryResp.status === 426) {
            const details = await parseAppTooOldResponse(retryResp);
            await signOutController.handleApiAuthFailure({
              origin: 'api',
              status: 426,
              errorCode: 'app_too_old',
              ...details,
            });
          } else if (retryResp.status >= 500) {
            if (prepared.priority !== 'background') {
              reachability.recordFailure('server_error');
            }
          } else {
            reachability.recordSuccess();
          }
          return retryResp;
        }
        return response;
      }

      if (response.status >= 500) {
        if (prepared.priority !== 'background') {
          reachability.recordFailure('server_error');
        }
      } else {
        reachability.recordSuccess();
      }

      return response;
    } finally {
      if (!retried && retryTemplate.body && !retryTemplate.bodyUsed) {
        void retryTemplate.body.cancel().catch(() => undefined);
      }
    }
  };
}

/**
 * Raised `gcTime` for the default mobile `QueryClient` so persisted Calendar,
 * Tasks, Notes, Drive, Mail, and Contacts snapshots stay hydrated in memory
 * offline instead of being garbage-collected after TanStack Query's 5-minute
 * default (Spec #1132 / Ticket #1141).
 */
export const OFFLINE_PERSISTED_QUERY_GC_TIME_MS = 24 * 60 * 60 * 1000;

/**
 * Fail-safe ceiling (ms) for holding the native splash screen while local
 * storage opens and compact first-frame query snapshots hydrate on signed-in
 * cold launch (ADR-0036 / #1313). Storage errors still fall through immediately
 * to `StorageStartupErrorBanner` without waiting for this cap.
 */
export const COLD_LAUNCH_HYDRATION_TIMEOUT_MS = 1_500;

/**
 * Root composition boundary for Stage B mobile adapters.
 * Keeps auth (#1042/#1043), storage & TanStack Query (#1044), sync & offline
 * reachability (#1045), Pending Changes (#1046), and final Settings/wipe wiring (#1047)
 * cleanly decoupled behind shared TypeScript interfaces.
 */
export function RootProviders({
  children,
  queryClient: providedQueryClient,
  authSession: providedAuthSession,
  apiClient: providedApiClient,
  onTerminalWipe,
  foregroundLifecycleSource = DEFAULT_FOREGROUND_SOURCE,
  reachability: providedReachability,
  renderOfflineIndicator: providedRenderOfflineIndicator,
  initialPaletteId,
  initialMode,
  enableLiveRuntime = false,
  liveRuntime,
}: RootProvidersProps) {
  const isLiveMode = enableLiveRuntime || liveRuntime !== undefined;
  const [defaultQueryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            gcTime: OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
          },
        },
      }),
  );
  const queryClient = providedQueryClient ?? defaultQueryClient;

  // Release any pending TanStack Query GC timers owned by the internal default
  // QueryClient when RootProviders unmounts.
  useEffect(() => {
    if (providedQueryClient) {
      return;
    }
    return () => {
      defaultQueryClient.clear();
    };
  }, [defaultQueryClient, providedQueryClient]);

  // Terminal-wipe coordinator:
  // - Orders participants by stage (credentials -> storage -> cache -> cleanup) so
  //   credentials and the shared sign-in marker are always cleared first.
  // - Coalesces concurrent triggers while recording every observed reason.
  // - Runs all participants even if one throws so no wipe step is skipped.
  const wipeParticipantsRef = useRef<Map<string, RegisteredWipeParticipant>>(new Map());
  const wipeRegistrationOrderRef = useRef(0);
  const onTerminalWipeRef = useRef<TerminalWipeCallback | undefined>(onTerminalWipe);
  const activeWipeRef = useRef<{
    readonly promise: Promise<void>;
    readonly reasons: TerminalWipeReason[];
  } | null>(null);

  useEffect(() => {
    onTerminalWipeRef.current = onTerminalWipe;
  }, [onTerminalWipe]);

  const registerParticipant = useCallback(
    (id: string, callback: TerminalWipeCallback, options?: RegisterTerminalWipeOptions) => {
      const stage: TerminalWipeStage = options?.stage ?? 'storage';
      const order = wipeRegistrationOrderRef.current++;
      wipeParticipantsRef.current.set(id, { callback, stage, order });
      return () => {
        if (wipeParticipantsRef.current.get(id)?.callback === callback) {
          wipeParticipantsRef.current.delete(id);
        }
      };
    },
    [],
  );

  const triggerWipe = useCallback((event: TerminalWipeEvent): Promise<void> => {
    if (activeWipeRef.current) {
      if (!activeWipeRef.current.reasons.includes(event.reason)) {
        activeWipeRef.current.reasons.push(event.reason);
      }
      return activeWipeRef.current.promise;
    }

    const reasons: TerminalWipeReason[] = [event.reason];
    const run = (async () => {
      const ordered = [...wipeParticipantsRef.current.values()].sort(
        (a, b) => WIPE_STAGE_ORDER[a.stage] - WIPE_STAGE_ORDER[b.stage] || a.order - b.order,
      );

      const errors: unknown[] = [];
      for (const participant of ordered) {
        try {
          await participant.callback({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (onTerminalWipeRef.current) {
        try {
          await onTerminalWipeRef.current({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors occurred during terminal wipe.');
      }
    })().finally(() => {
      activeWipeRef.current = null;
    });

    activeWipeRef.current = { promise: run, reasons };
    return run;
  }, []);

  const terminalWipe = useMemo<TerminalWipeCoordinator>(
    () => ({ triggerWipe, registerParticipant }),
    [triggerWipe, registerParticipant],
  );

  const liveAuthStoreRef = useRef<OutpostAuthStore | null>(null);

  // Foreground lifecycle bridge: maintains a single underlying subscription to
  // foregroundLifecycleSource, deduplicates consecutive identical emissions, and
  // cleans up automatically when unmounted. Clears the short-lived in-memory
  // access-token cache BEFORE notifying any subscriber (and on backgrounding too,
  // so direct AppState listeners on resume never observe a pre-background token).
  const foregroundBridge = useMemo(
    () => createForegroundLifecycleBridge(foregroundLifecycleSource),
    [foregroundLifecycleSource],
  );

  useEffect(() => {
    foregroundBridge.setOnBeforeNotify(() => {
      liveAuthStoreRef.current?.clearAccessTokenCache();
    });
    return () => {
      foregroundBridge.setOnBeforeNotify(undefined);
    };
  }, [foregroundBridge]);

  const foregroundState = useSyncExternalStore(
    foregroundBridge.subscribe,
    foregroundBridge.getSnapshot,
    foregroundBridge.getSnapshot,
  );

  // Live Stage B runtime state (only active when enableLiveRuntime or liveRuntime is passed).
  const themeBridgeRef = useRef<ThemeBridgeHandle | null>(null);
  const [reachabilityTracker] = useState<InstanceReachabilityTracker | null>(() =>
    isLiveMode ? createInstanceReachabilityTracker() : null,
  );
  const [queueRegistry] = useState<PendingChangesRegistry | null>(() => {
    if (!isLiveMode) {
      return null;
    }
    const registry = createPendingChangesRegistry();
    // Register the dev-only diagnostics probe action on boot so test changes
    // persisted to durable.db before an offline swipe-kill drain cleanly after
    // a cold restart instead of failing with `unregistered_action`.
    if (isDevDiagnosticsEnabled()) {
      registerDevDiagnosticsTestAction(registry);
    }
    return registry;
  });

  const [liveReady, setLiveReady] = useState(!isLiveMode);
  const [liveBootCompleted, setLiveBootCompleted] = useState(!isLiveMode);
  const coldLaunchReleasedRef = useRef(!isLiveMode);
  const coldLaunchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [liveCredsTemporarilyUnavailable, setLiveCredsTemporarilyUnavailable] = useState(false);
  const [liveAuthStore, setLiveAuthStore] = useState<OutpostAuthStore | null>(null);
  const [liveSignOutController, setLiveSignOutController] = useState<AuthSignOutController | null>(
    null,
  );
  const [liveAuthState, setLiveAuthState] = useState<AuthSessionState>({ status: 'loading' });
  const [liveStorage, setLiveStorage] = useState<MobileStorage | null>(null);
  const [liveAutomaticFileCache, setLiveAutomaticFileCache] =
    useState<AutomaticFileCache | null>(null);
  const [liveMailStagingStore, setLiveMailStagingStore] =
    useState<DurableMailStagingStore | null>(null);
  const [liveWave2StagingStore, setLiveWave2StagingStore] =
    useState<DurableWave2StagingStore | null>(null);
  const [liveNotesStagingStore, setLiveNotesStagingStore] =
    useState<DurableNotesStagingStore | null>(null);
  const [liveDriveStagingStore, setLiveDriveStagingStore] =
    useState<DurableDriveStagingStore | null>(null);
  const [liveSyncEngine, setLiveSyncEngine] = useState<MobileSyncEngine | null>(null);
  const [liveQueueEngine, setLiveQueueEngine] = useState<PendingChangesEngine | null>(null);
  const [liveWaitingMailReminder, setLiveWaitingMailReminder] =
    useState<WaitingMailReminderController | null>(null);
  const [livePushManager, setLivePushManager] = useState<PushManager | null>(null);
  const [liveTapRouter, setLiveTapRouter] = useState<NotificationTapRouter | null>(null);
  const [liveExternalIntentCoordinator, setLiveExternalIntentCoordinator] =
    useState<ExternalIntentCoordinator | null>(null);
  const [liveIntakeStore, setLiveIntakeStore] = useState<DurableIntakeStore | null>(null);
  const [liveDriveFolderSnapshotPublisher, setLiveDriveFolderSnapshotPublisher] =
    useState<DriveFolderSnapshotPublisher | null>(null);
  const [liveShareHandoffIngestor, setLiveShareHandoffIngestor] =
    useState<ShareHandoffIngestor | null>(null);
  const [liveFilesProvider, setLiveFilesProvider] = useState<FilesProviderController | null>(null);
  const [liveAppLock, setLiveAppLock] = useState<AppLockController | null>(null);
  const [liveLocalReminders, setLiveLocalReminders] =
    useState<LocalRemindersControllerHandle | null>(null);
  const [liveAppearanceCache, setLiveAppearanceCache] =
    useState<PreFirstPaintAppearanceStore | null>(null);
  const [liveUserProfile, setLiveUserProfile] = useState<MobileUserProfile | null>(null);
  const [liveStartupStorageError, setLiveStartupStorageError] =
    useState<StartupStorageError | null>(null);
  const [liveStartupStorageErrors, setLiveStartupStorageErrors] = useState<
    readonly StartupStorageError[]
  >([]);
  const [liveRetryingStartupStorage, setLiveRetryingStartupStorage] = useState(false);
  const [sessionStartRetryNonce, setSessionStartRetryNonce] = useState(0);
  const startupStorageAttemptRef = useRef(0);

  const retryStartupStorage = useCallback(() => {
    setLiveRetryingStartupStorage(true);
    setSessionStartRetryNonce((n) => n + 1);
  }, []);

  const liveRuntimeConfigRef = useRef<LiveMobileRuntimeConfig | undefined>(liveRuntime);
  useEffect(() => {
    liveRuntimeConfigRef.current = liveRuntime;
  }, [liveRuntime]);

  const clearColdLaunchTimer = useCallback(() => {
    if (coldLaunchTimerRef.current !== null) {
      clearTimeout(coldLaunchTimerRef.current);
      coldLaunchTimerRef.current = null;
    }
  }, []);

  const releaseColdLaunchSplash = useCallback(() => {
    clearColdLaunchTimer();
    if (coldLaunchReleasedRef.current) {
      return;
    }
    coldLaunchReleasedRef.current = true;
    setLiveReady(true);
    liveRuntimeConfigRef.current?.onReady?.();
  }, [clearColdLaunchTimer]);

  useEffect(() => {
    return () => {
      clearColdLaunchTimer();
    };
  }, [clearColdLaunchTimer]);

  const pushBridge = useMemo<OutpostPushBridge>(
    () => liveRuntime?.pushBridge ?? createNativeOutpostPushBridge(),
    [liveRuntime?.pushBridge],
  );
  const pushBridgeRef = useRef<OutpostPushBridge>(pushBridge);
  useEffect(() => {
    pushBridgeRef.current = pushBridge;
  }, [pushBridge]);

  const liveReadyRef = useRef(liveReady);
  useEffect(() => {
    liveReadyRef.current = liveReady;
  }, [liveReady]);

  const liveSignOutControllerRef = useRef<AuthSignOutController | null>(null);
  const liveMarkerStoreRef = useRef<WipeInProgressMarkerStore | null>(null);
  const liveCapabilitiesRef = useRef<MeCapabilities | null>(null);
  const liveCapabilitiesLoadedRef = useRef(false);
  const livePushManagerRef = useRef<PushManager | null>(null);
  const liveTapRouterRef = useRef<NotificationTapRouter | null>(null);
  const liveExternalIntentCoordinatorRef = useRef<ExternalIntentCoordinator | null>(null);
  const liveIntakeStoreRef = useRef<DurableIntakeStore | null>(null);
  const liveDriveFolderSnapshotPublisherRef = useRef<DriveFolderSnapshotPublisher | null>(null);
  const liveShareHandoffIngestorRef = useRef<ShareHandoffIngestor | null>(null);
  const liveUploadJobsStoreRef = useRef<ReturnType<typeof createDurableUploadJobsStore> | null>(null);
  const liveFilesProviderRef = useRef<FilesProviderController | null>(null);
  const liveAppLockRef = useRef<AppLockController | null>(null);
  const liveLocalRemindersRef = useRef<LocalRemindersControllerHandle | null>(null);
  const liveStorageRef = useRef<MobileStorage | null>(null);
  const liveAutomaticFileCacheRef = useRef<AutomaticFileCache | null>(null);
  const liveNotesHydratorRef = useRef<OfflineNotesHydrator | null>(null);
  // The signed-in API client for background refresh steps (set once it exists).
  const wiredApiClientRef = useRef<OutpostApiClient | null>(null);
  const liveDriveTransferManagerRef = useRef<DriveTransferManager | null>(null);
  const [liveDriveTransferManager, setLiveDriveTransferManager] =
    useState<DriveTransferManager | null>(null);
  // Available Offline marks made outside the Drive tab (a Drive overlay from a link,
  // Search, Notes) still download, and unmarks still clean up, before Drive ever opens.
  useEffect(() => {
    if (!liveDriveTransferManager) return undefined;
    return registerBackgroundAvailableOffline(liveDriveTransferManager, {
      getShowHidden: () =>
        queryClient.getQueryData<DrivePreferences | null>(DRIVE_PREFERENCES_QUERY_KEY)?.show_hidden_files ?? false,
    });
  }, [liveDriveTransferManager, queryClient]);
  const liveDriveLimitsRef = useRef<DriveUploadLimits | null>(null);
  const liveNetworkKindRef = useRef<NetworkKind>('unknown');
  const liveMailStagingStoreRef = useRef<DurableMailStagingStore | null>(null);
  const liveWave2StagingStoreRef = useRef<DurableWave2StagingStore | null>(null);
  const liveNotesStagingStoreRef = useRef<DurableNotesStagingStore | null>(null);
  const liveDriveStagingStoreRef = useRef<DurableDriveStagingStore | null>(null);
  const liveFilesProviderConflictIngestorRef =
    useRef<FilesProviderConflictIngestor | null>(null);
  const livePersistenceRef = useRef<QueryCachePersistenceHandle | null>(null);
  const liveSyncEngineRef = useRef<MobileSyncEngine | null>(null);
  const liveQueueEngineRef = useRef<PendingChangesEngine | null>(null);
  const liveWaitingMailReminderRef = useRef<WaitingMailReminderController | null>(null);
  const liveSessionTeardownRef = useRef<(() => Promise<void>) | null>(null);
  const inFlightSessionTeardownRef = useRef<Promise<void> | null>(null);
  const liveAppearanceCacheRef = useRef<PreFirstPaintAppearanceStore | null>(null);
  const liveSessionMetaStoreRef = useRef<SessionMetadataStore | null>(null);
  const liveUserPhotoCacheRef = useRef<UserPhotoCacheStore | null>(null);
  const liveRootsRef = useRef<StorageRootPaths | null>(null);
  const liveSqliteDriverRef = useRef<SqliteDatabaseDriver | null>(null);
  const liveFilesystemRef = useRef<StorageFilesystem | null>(null);
  const liveBinaryFileStoreRef = useRef<BinaryFileStore | null>(null);

  // Initialize App Lock controller before boot() so cold-launch priming from
  // SharedMetadataStorage can lock immediately before splash hides (#1239).
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const cfg = liveRuntimeConfigRef.current;
    const appLock = createAppLockController({
      ...(cfg?.appLockAuthenticator ? { authenticator: cfg.appLockAuthenticator } : {}),
      ...(cfg?.appLockScreenPrivacy ? { screenPrivacy: cfg.appLockScreenPrivacy } : {}),
      sharedMetadataMirror: {
        readEnabled: async () =>
          (await liveAuthStoreRef.current?.getSharedAppLock?.())?.appLockEnabled ?? false,
        writeEnabled: async (enabled) => {
          await liveAuthStoreRef.current?.setSharedAppLock?.({
            appLockEnabled: enabled,
            updatedAt: new Date().toISOString(),
          });
        },
      },
      isSignedIn: () => liveAuthStoreRef.current?.getState().status === 'signed_in',
      onUnlocked: () => {
        void liveExternalIntentCoordinatorRef.current?.flushPendingIntent().catch(() => undefined);
        void liveTapRouterRef.current?.flushPendingTap().catch(() => undefined);
        liveShareHandoffIngestorRef.current?.scheduleIngest();
      },
      onCancelPendingRoutes: () => {
        liveExternalIntentCoordinatorRef.current?.clearPendingIntent();
        liveTapRouterRef.current?.clearPendingTap();
      },
    });
    liveAppLockRef.current = appLock;
    setLiveAppLock(appLock);
    return () => {
      if (liveAppLockRef.current === appLock) {
        liveAppLockRef.current = null;
        setLiveAppLock(null);
      }
    };
  }, [isLiveMode]);

  // Initialize cross-platform Files app provider controller before boot() so
  // startup reconciliation, Drive sync freshness signals, and crash-recovery
  // terminal wipe teardown share one live instance (#1246).
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const cfg = liveRuntimeConfigRef.current;
    const filesProvider = createFilesProviderController({
      ...(cfg?.filesProviderPlatform ? { platform: cfg.filesProviderPlatform } : {}),
      ...(cfg?.fileProviderBridge !== undefined ? { fileProvider: cfg.fileProviderBridge } : {}),
      ...(cfg?.documentsProviderBridge !== undefined
        ? { documentsProvider: cfg.documentsProviderBridge }
        : {}),
    });
    liveFilesProviderRef.current = filesProvider;
    setLiveFilesProvider(filesProvider);
    return () => {
      if (liveFilesProviderRef.current === filesProvider) {
        liveFilesProviderRef.current = null;
        setLiveFilesProvider(null);
      }
    };
  }, [isLiveMode]);

  const subscribeAppLock = useCallback(
    (listener: () => void) => (liveAppLock ? liveAppLock.subscribe(listener) : () => undefined),
    [liveAppLock],
  );
  const getAppLockOverlayActive = useCallback(() => {
    if (!liveAppLock) {
      return false;
    }
    const snap = liveAppLock.getSnapshot();
    return snap.enabled && (snap.locked || snap.shieldVisible);
  }, [liveAppLock]);
  const appLockOverlayActive = useSyncExternalStore(
    subscribeAppLock,
    getAppLockOverlayActive,
    getAppLockOverlayActive,
  );

  // Hydrate App Lock settings from durable.db whenever signed-in storage opens.
  useEffect(() => {
    if (!isLiveMode || !liveAppLock) {
      return;
    }
    if (liveAuthState.status !== 'signed_in' || !liveStorage) {
      return;
    }
    const deviceSettings = createDeviceSettingsStore({ durableStore: liveStorage.durable });
    void liveAppLock.hydrateFromSettings(deviceSettings).catch(() => undefined);
  }, [isLiveMode, liveAppLock, liveAuthState.status, liveStorage]);

  // Dispose reachability tracker on unmount.
  useEffect(() => {
    return () => {
      reachabilityTracker?.dispose();
    };
  }, [reachabilityTracker]);

  // Subscribe to live InstanceReachabilityTracker.
  const subscribeLiveReachability = useCallback(
    (listener: () => void) =>
      reachabilityTracker ? reachabilityTracker.subscribe(listener) : () => undefined,
    [reachabilityTracker],
  );
  const getLiveReachability = useCallback(
    () => (reachabilityTracker ? reachabilityTracker.getState() : DEFAULT_REACHABILITY),
    [reachabilityTracker],
  );
  const liveReachabilityState = useSyncExternalStore(
    subscribeLiveReachability,
    getLiveReachability,
    getLiveReachability,
  );

  // Feed OS network connectivity hints into InstanceReachabilityTracker (never clears offline alone).
  useEffect(() => {
    if (!isLiveMode || !reachabilityTracker) {
      return;
    }
    if (liveRuntimeConfigRef.current?.enableNetworkListener === false) {
      return;
    }

    let cancelled = false;
    let subscription: { remove(): void } | null = null;

    void import('expo-network')
      .then(async (Network) => {
        if (cancelled) {
          return;
        }
        try {
          const initial = await Network.getNetworkStateAsync();
          if (!cancelled) {
            const netType = String(initial.type ?? '').toLowerCase();
            liveNetworkKindRef.current =
              netType === 'wifi'
                ? 'wifi'
                : netType === 'ethernet'
                  ? 'ethernet'
                  : netType === 'cellular'
                    ? 'cellular'
                    : 'unknown';
          }
          if (!cancelled && typeof initial.isConnected === 'boolean') {
            reachabilityTracker.setOsNetworkConnected(
              initial.isConnected && initial.isInternetReachable !== false,
            );
          }
        } catch {
          // Ignore unavailable network state in simulators/tests.
        }
        if (cancelled) {
          return;
        }
        if (typeof Network.addNetworkStateListener === 'function') {
          subscription = Network.addNetworkStateListener((state) => {
            const netType = String(state.type ?? '').toLowerCase();
            const nextKind: NetworkKind =
              netType === 'wifi'
                ? 'wifi'
                : netType === 'ethernet'
                  ? 'ethernet'
                  : netType === 'cellular'
                    ? 'cellular'
                    : 'unknown';
            const prevKind = liveNetworkKindRef.current;
            liveNetworkKindRef.current = nextKind;
            if (nextKind !== prevKind && (nextKind === 'wifi' || nextKind === 'ethernet')) {
              void liveDriveTransferManagerRef.current
                ?.onNetworkKindChange(nextKind)
                .catch(() => undefined);
            }
            if (typeof state.isConnected === 'boolean') {
              const prevOsConnected = reachabilityTracker.getOsNetworkConnected();
              const osConnected = state.isConnected && state.isInternetReachable !== false;
              reachabilityTracker.setOsNetworkConnected(osConnected);
              // A VPN/Tailscale toggle on iOS fires a network-path event even while Wi-Fi
              // stays connected (true -> true). Trigger an immediate sync probe here;
              // false -> true transitions already trigger via subscribeNetworkHintOnline.
              if (osConnected && prevOsConnected !== false) {
                liveSyncEngineRef.current?.triggerSyncNow();
              }
            }
          });
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [isLiveMode, reachabilityTracker]);

  // Boot live runtime: resolve backup-excluded storage roots, register ordered wipe
  // participants, finish any incomplete startup wipe BEFORE mounting signed-in UI,
  // hydrate pre-first-paint Appearance, and initialize OutpostAuthStore.
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }

    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;
    let unregisterWipe: (() => void) | null = null;

    const boot = async () => {
      const cfg = liveRuntimeConfigRef.current;
      try {
        const runtimeIdentity = Constants.expoConfig?.extra?.outpostIdentity as
          | OutpostRuntimeIdentity
          | undefined;

        const roots =
          cfg?.storageRoots ??
          (await getDefaultExpoStorageRoots({
            appGroup: runtimeIdentity?.ios?.appGroup,
          }));
        if (cancelled) {
          return;
        }

        const androidNoBackupBaseDir =
          Platform.OS === 'android' && roots.handoffBaseDir ? roots.handoffBaseDir : undefined;
        const noBackupRouting = androidNoBackupBaseDir
          ? { noBackupBaseDir: androidNoBackupBaseDir }
          : undefined;
        const filesystem = cfg?.filesystem ?? createExpoStorageFilesystem(noBackupRouting);
        const sqliteDriver = cfg?.sqliteDriver ?? createExpoSqliteDriver({ filesystem });
        const textFileStore = cfg?.textFileStore ?? createExpoTextFileStore(noBackupRouting);
        const binaryFileStore = cfg?.binaryFileStore ?? createExpoBinaryFileStore(noBackupRouting);

        liveRootsRef.current = roots;
        liveFilesystemRef.current = filesystem;
        liveSqliteDriverRef.current = sqliteDriver;
        liveBinaryFileStoreRef.current = binaryFileStore;

        const markerStore: WipeInProgressMarkerStore = createFileWipeInProgressMarkerStore(
          roots,
          textFileStore,
        );
        liveMarkerStoreRef.current = markerStore;
        const appearanceStore = createPreFirstPaintAppearanceStore(roots, textFileStore);
        const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
        const userPhotoCacheStore = createUserPhotoCacheStore(roots, textFileStore);
        liveAppearanceCacheRef.current = appearanceStore;
        liveSessionMetaStoreRef.current = sessionMetaStore;
        liveUserPhotoCacheRef.current = userPhotoCacheStore;
        setLiveAppearanceCache(appearanceStore);

        const isDevRuntime = typeof __DEV__ === 'boolean' && __DEV__;
        const bridge: NativeAuthStoreBridge =
          cfg?.authBridge ??
          (isNativeOutpostAuthStoreAvailable()
            ? createNativeAuthStoreBridge()
            : isDevRuntime
              ? createMemoryAuthStoreBridge({
                  fetchImpl: cfg?.fetchImpl,
                  initialInstallMarker: true,
                })
              : createNativeAuthStoreBridge());

        const protocolPolicy = cfg?.protocolPolicy ?? DEFAULT_APP_PROTOCOL_POLICY;
        const fetchImpl = cfg?.fetchImpl ?? resolveDefaultMobileFetch();

        const store = createAuthStore({
          bridge,
          fetchImpl,
          protocolRevision: protocolPolicy.protocolRevision,
          deviceMetadata: getDefaultDeviceMetadata,
          onBeforeClearCredentials: async (event) => {
            await markerStore.write(event);
          },
          onBeforeSaveCredentials: async () => {
            // H2: Complete & clear any unfinished prior wipe marker before saving
            // brand-new sign-in credentials so next launch never wipes the new session.
            await runStartupWipeRecovery({
              wipeCoordinator: terminalWipe,
              markerStore,
            });
          },
          onTerminalWipe: createManagedTerminalWipeCallback({
            wipeCoordinator: terminalWipe,
            markerStore,
          }),
        });
        liveAuthStoreRef.current = store;

        const signOutController = createAuthSignOutController({
          store,
          wipeCoordinator: terminalWipe,
          markerStore,
          storeTriggersWipe: true,
        });
        liveSignOutControllerRef.current = signOutController;

        const intakeStore = createDurableIntakeStore({
          intakeDir: resolveStorageNamespaceRoots(roots).intakeNamespaceDir,
          filesystem,
          textFiles: textFileStore,
        });
        liveIntakeStoreRef.current = intakeStore;
        setLiveIntakeStore(intakeStore);

        const driveFolderSnapshotPublisher = createDriveFolderSnapshotPublisher({
          readSnapshot: async () => (await liveAuthStoreRef.current?.getSharedDriveFolders?.()) ?? null,
          writeSnapshot: async (snapshot) => {
            await liveAuthStoreRef.current?.setSharedDriveFolders?.(snapshot);
          },
        });
        liveDriveFolderSnapshotPublisherRef.current = driveFolderSnapshotPublisher;
        setLiveDriveFolderSnapshotPublisher(driveFolderSnapshotPublisher);

        const shareHandoffStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(roots),
          filesystem,
          textFiles: textFileStore,
        });
        const shareHandoffIngestor = createShareHandoffIngestor({
          store: shareHandoffStore,
          filesystem,
          getPendingUploadsDir: () => liveStorageRef.current?.layout.pendingUploadsDir ?? null,
          getActiveScope: () => {
            const authState = liveAuthStoreRef.current?.getState();
            const userId =
              liveStorageRef.current?.layout.scope.userId ??
              (authState?.status === 'signed_in' ? authState.userId : null);
            if (authState?.status !== 'signed_in' || !userId) {
              return null;
            }
            return { instanceUrl: authState.instanceUrl, userId };
          },
          isLocked: () =>
            Boolean(
              liveAppLockRef.current?.isLocked() || liveRuntimeConfigRef.current?.isAppLocked?.(),
            ),
          getDurableStore: () => liveStorageRef.current?.durable ?? null,
          getQueueEngine: () => liveQueueEngineRef.current,
          getNotesStagingStore: () => liveNotesStagingStoreRef.current,
          getWave2StagingStore: () => liveWave2StagingStoreRef.current,
          getUploadJobsStore: () => liveUploadJobsStoreRef.current,
          getDriveTransferManager: () => liveDriveTransferManagerRef.current,
          getIntakeStore: () => liveIntakeStoreRef.current,
          openComposer: (seed) => {
            openComposer(seed);
          },
          openWorkspaceUrl: async (url) => {
            await liveExternalIntentCoordinatorRef.current?.handleUrl(url, { source: 'manual' });
          },
          openImportSheet: (request) => {
            openImportSheet(request);
          },
          onDriveUploadFolderUsed: async (parentId, scope) => {
            await driveFolderSnapshotPublisher
              .recordLastUsedFolderId(scope, parentId)
              .catch(() => undefined);
          },
          onCaptureIngested: (capture) => {
            if (
              capture.kind === 'scratchpad_append' ||
              capture.kind === 'new_note' ||
              capture.kind === 'quick_task'
            ) {
              void liveQueueEngineRef.current?.flush().catch(() => undefined);
            }
          },
        });
        liveShareHandoffIngestorRef.current = shareHandoffIngestor;
        setLiveShareHandoffIngestor(shareHandoffIngestor);

        unregisterWipe = registerDeviceWipeParticipants({
          wipeCoordinator: terminalWipe,
          roots,
          filesystem,
          getAuthStore: () => liveAuthStoreRef.current,
          getActiveStorage: () => liveStorageRef.current,
          clearActiveStorageRef: () => {
            liveStorageRef.current = null;
            setLiveStorage(null);
          },
          getQueryPersistence: () => {
            const handle = livePersistenceRef.current;
            livePersistenceRef.current = null;
            return handle;
          },
          getQueryClient: () => queryClient,
          stopEngines: async () => {
            const localRemindersBeforeTeardown = liveLocalRemindersRef.current;
            if (localRemindersBeforeTeardown) {
              await localRemindersBeforeTeardown.cancelAllLocalReminders().catch(() => undefined);
            }
            // M2: Always await BOTH active and already-in-flight session teardowns
            // so queue.stop() and storage.close() complete strictly before file deletion.
            const teardown = liveSessionTeardownRef.current;
            if (teardown) {
              await teardown();
            }
            if (inFlightSessionTeardownRef.current) {
              await inFlightSessionTeardownRef.current;
            }
            const sync = liveSyncEngineRef.current;
            liveSyncEngineRef.current = null;
            setLiveSyncEngine(null);
            sync?.stop();

            const queue = liveQueueEngineRef.current;
            liveQueueEngineRef.current = null;
            setLiveQueueEngine(null);
            if (queue) {
              await queue.stop();
            }

            const driveTransfers = liveDriveTransferManagerRef.current;
            liveDriveTransferManagerRef.current = null;
            setLiveDriveTransferManager(null);
            if (driveTransfers) {
              await driveTransfers.cancelAll().catch(() => undefined);
              await driveTransfers.dispose().catch(() => undefined);
            }

            const localReminders = liveLocalRemindersRef.current;
            liveLocalRemindersRef.current = null;
            setLiveLocalReminders(null);
            if (localReminders) {
              if (localReminders !== localRemindersBeforeTeardown) {
                await localReminders.cancelAllLocalReminders().catch(() => undefined);
              }
              localReminders.dispose();
            }

            const pushMgr = livePushManagerRef.current;
            livePushManagerRef.current = null;
            setLivePushManager(null);
            pushMgr?.dispose();

            liveTapRouterRef.current?.clearPendingTap();
            liveExternalIntentCoordinatorRef.current?.clearPendingIntent();
            liveDriveFolderSnapshotPublisherRef.current?.resetMemoryCache();
            liveUploadJobsStoreRef.current = null;
            await liveAppLockRef.current?.reset().catch(() => undefined);
          },
          getTransferStagingDirs: () => resolveNativeTransferStorageDirs(roots),
          unregisterBackgroundTasks: async () => {
            setActiveBackgroundMailSendProvider(null);
            setActiveBackgroundRefreshProvider(null);
            const activeCfg = liveRuntimeConfigRef.current;
            const bgAdapter =
              activeCfg?.backgroundTaskAdapter ?? createExpoBackgroundMailTaskAdapter();
            await unregisterBackgroundMailSendTask({ adapter: bgAdapter }).catch(() => undefined);
          },
          wipeDevicePushKey: async () => {
            await pushBridgeRef.current.wipeDevicePushKey();
          },
          cancelPendingNotifications: async () => {
            const localReminders = liveLocalRemindersRef.current;
            if (localReminders) {
              await localReminders.cancelAllLocalReminders().catch(() => undefined);
            }
            const reminder = liveWaitingMailReminderRef.current;
            if (reminder) {
              await reminder.cancelAll().catch(() => undefined);
              return;
            }
            const activeCfg = liveRuntimeConfigRef.current;
            const notifAdapter =
              activeCfg?.notificationsAdapter ?? createExpoNotificationsAdapter();
            await cancelAllWaitingMailReminders(notifAdapter).catch(() => undefined);
          },
          clearNotificationsAndBadge: async () => {
            await pushBridgeRef.current.clearAllNotificationsAndBadge();
          },
          teardownFilesProvider: async () => {
            if (liveFilesProviderRef.current) {
              await liveFilesProviderRef.current.teardown();
            } else {
              await teardownNativeFilesProviders();
            }
          },
          appearanceCacheStore: appearanceStore,
          sessionMetadataStore: sessionMetaStore,
          userPhotoCacheStore,
          onResetTheme: () => {
            themeBridgeRef.current?.reset();
          },
          onWipeComplete: () => {
            setLiveUserProfile(null);
            setLiveCredsTemporarilyUnavailable(false);
            startupStorageAttemptRef.current = 0;
            setLiveStartupStorageError(null);
            setLiveStartupStorageErrors([]);
            setLiveRetryingStartupStorage(false);
            closeToast();
            liveCapabilitiesRef.current = null;
            liveCapabilitiesLoadedRef.current = false;
            resetMailPreferences();
            resetSettingsSectionRequest();
            closeAllOverlayDetails();
            clearPendingOpenInAppTargets();
            clearAuthorizedImageCache();
            clearDraftImagePreviewCache();
            resetComposerBus();
            resetImportBus();
            resetSessionDismissedUnsubscribes();
            clearDrivePickerMemory();
            liveDriveLimitsRef.current = null;
            reachabilityTracker?.reset();
          },
        });

        setLiveAuthStore(store);
        setLiveSignOutController(signOutController);

        // Step 1 (ADR-0036 / H2): Resume and finish any incomplete durable wipe BEFORE
        // initializing auth or mounting signed-in UI. Retry once on transient failure;
        // if recovery still fails, force signed_out so signed-in UI never mounts over
        // a half-wiped device.
        let startupWipeFailed = false;
        try {
          await runStartupWipeRecovery({
            wipeCoordinator: terminalWipe,
            markerStore,
          });
        } catch {
          try {
            await runStartupWipeRecovery({
              wipeCoordinator: terminalWipe,
              markerStore,
            });
          } catch {
            startupWipeFailed = true;
          }
        }
        if (cancelled) {
          return;
        }

        unsubscribeAuth = store.subscribe((next) => {
          if (!cancelled) {
            setLiveAuthState(next);
            setLiveCredsTemporarilyUnavailable(store.isCredentialsTemporarilyUnavailable());
          }
        });

        if (startupWipeFailed) {
          setLiveCredsTemporarilyUnavailable(false);
          setLiveAuthState({ status: 'signed_out', reason: 'user_sign_out' });
          return;
        }

        // Step 2: Hydrate pre-first-paint Appearance copy before splash hides.
        try {
          const cachedAppearance = await appearanceStore.read();
          if (!cancelled && cachedAppearance) {
            themeBridgeRef.current?.apply({
              paletteId: cachedAppearance.paletteId,
              mode: cachedAppearance.mode,
              desktopSurface: cachedAppearance.desktopSurface,
              syncWithAccount: cachedAppearance.syncWithAccount ?? true,
            });
          }
        } catch {
          // Ignore corrupt local appearance cache; default theme applies safely.
        }
        if (cancelled) {
          return;
        }

        let initialState: AuthSessionState;
        try {
          initialState = await store.initialize();
        } catch {
          // H3: Never hang splash on an error during unreadable/fresh-install wipe.
          initialState = { status: 'signed_out', reason: 'initial' };
        }
        if (cancelled) {
          return;
        }

        const isTempUnavailable = store.isCredentialsTemporarilyUnavailable();
        setLiveCredsTemporarilyUnavailable(isTempUnavailable);

        // Step 3 (H1): If cold boot finds empty credentials (NOT temporarily_unavailable)
        // while leftover storage/metadata exists on disk (e.g. another process such as
        // OutpostAuthRefreshHelper hit invalid_grant and cleared Keychain while the app
        // was closed), wipe every leftover artifact before showing sign-in.
        if (initialState.status === 'signed_out' && !isTempUnavailable) {
          try {
            const hasLeftovers = await hasLeftoverLocalData(roots, filesystem, textFileStore);
            if (!cancelled && hasLeftovers) {
              await executeTerminalWipe({
                wipeCoordinator: terminalWipe,
                event: { reason: 'auth_revoked' },
                markerStore,
              });
            }
          } catch {
            // Keep marker on disk if leftover wipe fails so next boot / sign-in retries.
          }
        }

        if (cancelled) {
          return;
        }

        if (initialState.status === 'signed_in') {
          try {
            const [cachedMeta, cachedPhoto, sharedAppLock] = await Promise.all([
              sessionMetaStore.read(),
              userPhotoCacheStore.read().catch(() => null),
              store.getSharedAppLock?.().catch(() => ({ appLockEnabled: false })) ??
                Promise.resolve({ appLockEnabled: false }),
            ]);
            if (!cancelled && sharedAppLock.appLockEnabled) {
              liveAppLockRef.current?.primeFromSharedMetadata(true);
            }
            if (
              !cancelled &&
              cachedMeta &&
              cachedMeta.instanceUrl === initialState.instanceUrl &&
              cachedMeta.familyId === initialState.familyId
            ) {
              store.updateSessionMetadata({
                userId: cachedMeta.userId,
                isAdmin: cachedMeta.isAdmin,
              });
              const photoDataUri =
                cachedPhoto &&
                (!cachedMeta.photoEtag || cachedPhoto.etag === cachedMeta.photoEtag)
                  ? cachedPhoto.dataUri
                  : null;
              setLiveUserProfile({
                id: cachedMeta.userId,
                email: cachedMeta.email ?? '',
                username: cachedMeta.email ?? cachedMeta.userId,
                displayName: cachedMeta.displayName ?? cachedMeta.email ?? 'Signed in',
                isAdmin: Boolean(cachedMeta.isAdmin),
                photoEtag: cachedMeta.photoEtag ?? null,
                photoDataUri,
              });
            }
          } catch {
            // Ignore unreadable session metadata cache; /api/v1/me will refresh it.
          }
        }

        let holdSplashForHydration = false;
        if (!cancelled) {
          const finalAuthState = store.getState();
          holdSplashForHydration =
            finalAuthState.status === 'signed_in' &&
            typeof finalAuthState.userId === 'string' &&
            finalAuthState.userId.trim().length > 0 &&
            typeof finalAuthState.instanceUrl === 'string' &&
            finalAuthState.instanceUrl.trim().length > 0;
          setLiveAuthState(finalAuthState);
        }
        if (!cancelled) {
          setLiveBootCompleted(true);
          if (holdSplashForHydration && !coldLaunchReleasedRef.current) {
            const rawTimeoutMs =
              liveRuntimeConfigRef.current?.coldLaunchHydrationTimeoutMs ??
              COLD_LAUNCH_HYDRATION_TIMEOUT_MS;
            const timeoutMs = Number.isFinite(rawTimeoutMs) ? Math.max(0, rawTimeoutMs) : COLD_LAUNCH_HYDRATION_TIMEOUT_MS;
            if (timeoutMs === 0) {
              releaseColdLaunchSplash();
            } else {
              clearColdLaunchTimer();
              coldLaunchTimerRef.current = setTimeout(() => {
                coldLaunchTimerRef.current = null;
                releaseColdLaunchSplash();
              }, timeoutMs);
            }
          } else {
            releaseColdLaunchSplash();
          }
        }
      } catch (error: unknown) {
        // H3: Never leave the app stuck on the splash screen if boot fails,
        // but log and record the startup failure instead of swallowing it.
        if (!cancelled) {
          console.error('[Outpost] Live runtime boot failed:', error);
          const attemptCount = startupStorageAttemptRef.current + 1;
          startupStorageAttemptRef.current = attemptCount;
          const recorded = formatStartupStorageError(error, 'boot', attemptCount);
          setLiveStartupStorageErrors((prev) =>
            [recorded, ...prev].slice(0, MAX_STARTUP_STORAGE_ERRORS),
          );
          setLiveCredsTemporarilyUnavailable(false);
          setLiveAuthState({ status: 'signed_out', reason: 'initial' });
          setLiveBootCompleted(true);
          releaseColdLaunchSplash();
        }
      } finally {
        if (!cancelled) {
          setLiveBootCompleted(true);
          if (coldLaunchTimerRef.current === null && !coldLaunchReleasedRef.current) {
            releaseColdLaunchSplash();
          }
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      clearColdLaunchTimer();
      unsubscribeAuth?.();
      unregisterWipe?.();
    };
  }, [isLiveMode, queryClient, reachabilityTracker, terminalWipe, clearColdLaunchTimer, releaseColdLaunchSplash]);

  // Wired AuthSessionProvider whose signOut routes through AuthSignOutController
  // so durable wipe-in-progress marker is ALWAYS persisted before credential deletion.
  const wiredAuthSession = useMemo<AuthSessionProvider>(() => {
    if (!isLiveMode || !liveAuthStore || !liveSignOutController) {
      return {
        ...DEFAULT_AUTH_SESSION,
        state: isLiveMode ? liveAuthState : DEFAULT_AUTH_SESSION.state,
      };
    }
    return {
      state: liveAuthState,
      getAccessToken: () => liveAuthStore.getAccessToken(),
      refreshSession: async () => {
        const result = await liveAuthStore.refreshSession();
        if (result.status === 'ok') {
          notifyAuthorizedImageAuthRefreshed();
        }
        return result;
      },
      signOut: async () => {
        await liveSignOutController.signOut();
      },
    };
  }, [isLiveMode, liveAuthState, liveAuthStore, liveSignOutController]);

  const effectiveAuthSession = providedAuthSession ?? wiredAuthSession;

  // Wired OutpostApiClient for active signed-in Instance.
  const signedInInstanceUrl =
    isLiveMode && liveAuthState.status === 'signed_in' ? liveAuthState.instanceUrl : null;
  const signedInFamilyId =
    isLiveMode && liveAuthState.status === 'signed_in' ? liveAuthState.familyId : null;
  const signedInUserId =
    isLiveMode && liveAuthState.status === 'signed_in' ? (liveAuthState.userId ?? null) : null;

  const wiredProtocolRevision =
    liveRuntime?.protocolPolicy?.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const wiredFetchImpl = useMemo(
    () => liveRuntime?.fetchImpl ?? resolveDefaultMobileFetch(),
    [liveRuntime?.fetchImpl],
  );
  const httpScheduler = useMemo<HostHttpScheduler>(() => createHostHttpScheduler(), []);

  const instanceHealthProbe = useMemo<InstanceHealthProbe | null>(() => {
    if (!isLiveMode || !signedInInstanceUrl || !reachabilityTracker) {
      return null;
    }
    return createInstanceHealthProbe({
      instanceUrl: signedInInstanceUrl,
      reachability: reachabilityTracker,
      fetchImpl: wiredFetchImpl,
      scheduler: httpScheduler,
      protocolRevision: wiredProtocolRevision,
    });
  }, [
    isLiveMode,
    signedInInstanceUrl,
    reachabilityTracker,
    httpScheduler,
    wiredFetchImpl,
    wiredProtocolRevision,
  ]);

  const wiredApiFetch = useMemo<typeof fetch | null>(() => {
    if (
      !isLiveMode ||
      !signedInInstanceUrl ||
      !liveSignOutController ||
      !reachabilityTracker
    ) {
      return null;
    }

    return createRuntimeApiFetch({
      baseFetch: wiredFetchImpl,
      protocolRevision: wiredProtocolRevision,
      reachability: reachabilityTracker,
      signOutController: liveSignOutController,
      scheduler: httpScheduler,
      defaultPriority: 'foreground',
      probeHealth: instanceHealthProbe ? () => instanceHealthProbe.probe() : undefined,
    });
  }, [
    isLiveMode,
    signedInInstanceUrl,
    liveSignOutController,
    reachabilityTracker,
    wiredFetchImpl,
    wiredProtocolRevision,
    httpScheduler,
    instanceHealthProbe,
  ]);

  const wiredApiClient = useMemo<OutpostApiClient | null>(() => {
    if (
      !isLiveMode ||
      !signedInInstanceUrl ||
      !liveAuthStore ||
      !liveSignOutController ||
      !reachabilityTracker ||
      !wiredApiFetch
    ) {
      return null;
    }

    return createOutpostClient({
      baseUrl: signedInInstanceUrl,
      auth: {
        mode: 'bearer',
        getAccessToken: async () => {
          const token = await liveAuthStore.getAccessToken();
          if (!token && liveAuthStore.getState().status === 'signed_in') {
            reachabilityTracker.recordFailure(
              reachabilityTracker.getOsNetworkConnected() === false
                ? 'network_offline'
                : 'instance_unreachable',
            );
          }
          return token;
        },
      },
      fetch: wiredApiFetch,
    });
  }, [
    isLiveMode,
    signedInInstanceUrl,
    liveAuthStore,
    liveSignOutController,
    reachabilityTracker,
    wiredApiFetch,
  ]);

  const backgroundApiClient = useMemo<OutpostApiClient | null>(() => {
    if (
      !isLiveMode ||
      !signedInInstanceUrl ||
      !liveAuthStore ||
      !liveSignOutController ||
      !reachabilityTracker
    ) {
      return null;
    }

    return createOutpostClient({
      baseUrl: signedInInstanceUrl,
      auth: {
        mode: 'bearer',
        getAccessToken: () => liveAuthStore.getAccessToken(),
      },
      fetch: createRuntimeApiFetch({
        baseFetch: wiredFetchImpl,
        protocolRevision: wiredProtocolRevision,
        reachability: reachabilityTracker,
        signOutController: liveSignOutController,
        scheduler: httpScheduler,
        defaultPriority: 'background',
        probeHealth: instanceHealthProbe ? () => instanceHealthProbe.probe() : undefined,
      }),
    });
  }, [
    isLiveMode,
    signedInInstanceUrl,
    liveAuthStore,
    liveSignOutController,
    reachabilityTracker,
    wiredFetchImpl,
    wiredProtocolRevision,
    httpScheduler,
    instanceHealthProbe,
  ]);

  const effectiveApiClient =
    providedApiClient !== undefined ? providedApiClient : wiredApiClient;

  useEffect(() => {
    wiredApiClientRef.current = wiredApiClient;
  }, [wiredApiClient]);

  // L2: Retry credential unlock when phone booted before first unlock
  // (`temporarily_unavailable`), both on manual tap and automatically on foreground resume.
  const retryCredentialUnlock = useCallback(async () => {
    const store = liveAuthStoreRef.current;
    if (!store) {
      return;
    }
    try {
      const next = await store.initialize();
      setLiveCredsTemporarilyUnavailable(store.isCredentialsTemporarilyUnavailable());
      setLiveAuthState(next);
    } catch {
      // Keep current state; user can retry again once unlocked.
    }
  }, []);

  useEffect(() => {
    if (!isLiveMode || !liveReady || !liveCredsTemporarilyUnavailable) {
      return;
    }
    return foregroundBridge.subscribe((next) => {
      if (next === 'foreground') {
        void retryCredentialUnlock();
      }
    });
  }, [
    isLiveMode,
    liveReady,
    liveCredsTemporarilyUnavailable,
    foregroundBridge,
    retryCredentialUnlock,
  ]);

  const liveAppearanceSyncRef = useRef<LiveAppearanceSyncController | null>(null);

  // M3 / L1: Sync server Appearance preferences after sign-in, on foreground
  // resume, and live whenever SSE `item.changed` or delta catch-up invalidates
  // `['me', 'preferences']` (guarding against self-patch re-entrancy and offline picks).
  useEffect(() => {
    if (!isLiveMode || !wiredApiClient) {
      liveAppearanceSyncRef.current = null;
      return;
    }
    liveAppearanceSyncRef.current = createLiveAppearanceSyncController({
      apiClient: wiredApiClient,
      queryClient,
      getAppearanceCacheStore: () => liveAppearanceCacheRef.current,
      onApply: (appearance) => {
        themeBridgeRef.current?.apply({
          paletteId: appearance.paletteId,
          mode: appearance.mode,
          desktopSurface: appearance.desktopSurface,
        });
      },
    });
    return () => {
      liveAppearanceSyncRef.current = null;
    };
  }, [isLiveMode, wiredApiClient, queryClient]);

  const syncServerAppearance = useCallback(async () => {
    await liveAppearanceSyncRef.current?.sync();
  }, []);

  // Post-sign-in /api/v1/meta, /api/v1/me, /api/v1/me/capabilities, and Appearance
  // hydration driving userId, isAdmin, SignedInCompatibilityBanner, and cached metadata.
  // Returns `true` once `userId` is known, `false` if `/api/v1/me` failed and needs retry (M1).
  const refreshUserProfile = useCallback(async (): Promise<boolean> => {
    if (
      !isLiveMode ||
      !wiredApiClient ||
      !liveAuthStore ||
      !signedInInstanceUrl ||
      !signedInFamilyId
    ) {
      return false;
    }
    const cfg = liveRuntimeConfigRef.current;
    const protocolPolicy = cfg?.protocolPolicy ?? DEFAULT_APP_PROTOCOL_POLICY;

    try {
      const [metaRes, meRes, capsRes] = await Promise.all([
        wiredApiClient.GET('/api/v1/meta').catch(() => null),
        wiredApiClient.GET('/api/v1/me').catch(() => null),
        wiredApiClient.GET('/api/v1/me/capabilities').catch(() => null),
      ]);

      const currentState = liveAuthStore.getState();
      if (
        currentState.status !== 'signed_in' ||
        currentState.instanceUrl !== signedInInstanceUrl ||
        currentState.familyId !== signedInFamilyId
      ) {
        return true;
      }

      const metaCaps =
        metaRes?.response.ok && Array.isArray(metaRes.data?.capabilities)
          ? metaRes.data.capabilities
          : [];
      const userCaps =
        capsRes?.response.ok && Array.isArray(capsRes.data?.capabilities)
          ? capsRes.data.capabilities
          : [];
      if (metaRes?.response.ok || capsRes?.response.ok) {
        liveCapabilitiesLoadedRef.current = true;
      }
      if (capsRes?.response.ok && capsRes.data) {
        liveCapabilitiesRef.current = capsRes.data as MeCapabilities;
        queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, capsRes.data);
      }
      if (capsRes?.response.ok && capsRes.data?.limits) {
        liveDriveLimitsRef.current = {
          maxSimpleUploadBytes: capsRes.data.limits.max_simple_upload_bytes,
          tusChunkBytes: capsRes.data.limits.tus_chunk_bytes,
        };
      }
      const mergedCaps = mergeCapabilities(metaCaps, userCaps);
      if (canQueueOfflineDriveStructuralMutation(mergedCaps)) {
        const engine = liveQueueEngineRef.current;
        if (engine) {
          const heldDriveRows = engine
            .getSnapshot()
            .items.filter(
              (row) =>
                row.status === 'waiting_user' &&
                row.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
            );
          for (const row of heldDriveRows) {
            void engine.retryItem(row.id).catch(() => undefined);
          }
        }
      }

      const isSameSession = () => {
        const st = liveAuthStore.getState();
        return (
          st.status === 'signed_in' &&
          st.instanceUrl === signedInInstanceUrl &&
          st.familyId === signedInFamilyId
        );
      };

      const meData = meRes?.response.ok ? meRes.data : undefined;
      let pendingPhotoDownload: {
        readonly etag: string;
        readonly fallbackDataUri: string | null;
        readonly baseProfile: MobileUserProfile;
      } | null = null;

      if (meData) {
        const nextPhotoEtag = meData.photo_etag ?? null;
        const photoCacheStore = liveUserPhotoCacheRef.current;
        const cachedPhoto = photoCacheStore
          ? await photoCacheStore.read().catch(() => null)
          : null;
        if (!isSameSession()) {
          return true;
        }
        const matchedPhotoDataUri: string | null =
          nextPhotoEtag && cachedPhoto?.etag === nextPhotoEtag ? cachedPhoto.dataUri : null;

        if (!nextPhotoEtag) {
          void photoCacheStore?.clear().catch(() => undefined);
        }

        const initialPhotoDataUri = nextPhotoEtag
          ? (matchedPhotoDataUri ?? cachedPhoto?.dataUri ?? null)
          : null;

        const profile: MobileUserProfile = {
          id: meData.id,
          email: meData.email,
          username: meData.username,
          displayName: meData.display_name || meData.username || meData.email,
          isAdmin: Boolean(meData.is_admin),
          photoEtag: nextPhotoEtag,
          photoDataUri: initialPhotoDataUri,
        };
        setLiveUserProfile(profile);
        void liveSessionMetaStoreRef.current
          ?.write({
            instanceUrl: signedInInstanceUrl,
            familyId: signedInFamilyId,
            userId: profile.id,
            email: profile.email,
            displayName: profile.displayName,
            isAdmin: profile.isAdmin,
            photoEtag: profile.photoEtag ?? null,
          })
          .catch(() => undefined);

        if (nextPhotoEtag && !matchedPhotoDataUri) {
          pendingPhotoDownload = {
            etag: nextPhotoEtag,
            fallbackDataUri: cachedPhoto?.dataUri ?? null,
            baseProfile: profile,
          };
        }
      }

      if (metaRes?.response.ok && metaRes.data) {
        const compatibility = evaluateProtocolCompatibility(
          {
            mobileProtocolRevision: metaRes.data.mobile_protocol_revision,
            minMobileProtocolRevision: metaRes.data.min_mobile_protocol_revision,
            warnMobileProtocolRevision: metaRes.data.warn_mobile_protocol_revision,
            serverVersion: metaRes.data.server_version,
          },
          protocolPolicy,
        );
        applyProtocolCompatibilityToStore(liveAuthStore, compatibility, {
          capabilities: mergedCaps,
          ...(meData ? { userId: meData.id, isAdmin: Boolean(meData.is_admin) } : {}),
        });
      } else if (meData || capsRes?.response.ok || mergedCaps.length > 0) {
        liveAuthStore.updateSessionMetadata({
          ...(meData ? { userId: meData.id, isAdmin: Boolean(meData.is_admin) } : {}),
          ...(capsRes?.response.ok || mergedCaps.length > 0 ? { capabilities: mergedCaps } : {}),
        });
      }

      void syncServerAppearance();

      // Download & cache the user's profile photo asynchronously after session metadata
      // is committed so a slow/stalled photo download never blocks storage or sync boot,
      // and re-verify session ownership before persisting to prevent post-wipe resurrection.
      if (pendingPhotoDownload) {
        const { etag: photoEtagToFetch, fallbackDataUri, baseProfile } = pendingPhotoDownload;
        const photoCacheStore = liveUserPhotoCacheRef.current;
        void (async () => {
          try {
            const accessToken = await liveAuthStore.getAccessToken();
            if (!accessToken || !isSameSession()) {
              return;
            }
            const photoUrl = `${signedInInstanceUrl.replace(/\/+$/, '')}/api/v1/me/photo?v=${encodeURIComponent(photoEtagToFetch)}`;
            await httpScheduler.schedule(
              photoUrl,
              async () => {
                if (!isSameSession()) {
                  return;
                }
                const controller = new AbortController();
                const timeoutId = setTimeout(
                  () => controller.abort(),
                  DEFAULT_API_REQUEST_TIMEOUT_MS,
                );
                try {
                  const photoRes = await wiredFetchImpl(photoUrl, {
                    method: 'GET',
                    headers: {
                      Authorization: `Bearer ${accessToken}`,
                      [MOBILE_PROTOCOL_HEADER]: String(wiredProtocolRevision),
                    },
                    cache: 'no-store',
                    credentials: 'omit',
                    signal: controller.signal,
                  });
                  if (!isSameSession()) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    return;
                  }
                  if (photoRes.status === 404) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    await photoCacheStore?.clear().catch(() => undefined);
                    if (isSameSession()) {
                      setLiveUserProfile({ ...baseProfile, photoDataUri: null });
                    }
                    return;
                  }
                  if (!photoRes.ok) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    if (fallbackDataUri !== baseProfile.photoDataUri && isSameSession()) {
                      setLiveUserProfile({ ...baseProfile, photoDataUri: fallbackDataUri });
                    }
                    return;
                  }
                  const contentType =
                    photoRes.headers.get('Content-Type')?.split(';', 1)[0]?.trim() || 'image/png';
                  if (!contentType.startsWith('image/')) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    return;
                  }
                  const buf = await photoRes.arrayBuffer();
                  if (
                    !isSameSession() ||
                    buf.byteLength === 0 ||
                    buf.byteLength > MAX_CACHED_PROFILE_PHOTO_BYTES
                  ) {
                    return;
                  }
                  const photoDataUri = `data:${contentType};base64,${bytesToBase64(new Uint8Array(buf))}`;
                  await photoCacheStore
                    ?.write({ etag: photoEtagToFetch, dataUri: photoDataUri })
                    .catch(() => undefined);
                  if (isSameSession()) {
                    setLiveUserProfile({ ...baseProfile, photoDataUri });
                  }
                } finally {
                  clearTimeout(timeoutId);
                }
              },
              { priority: 'background' },
            );
          } catch {
            // Keep existing cached photo on transient/offline failure.
          }
        })();
      }

      const updatedState = liveAuthStore.getState();
      return (
        updatedState.status !== 'signed_in' ||
        Boolean(meData) ||
        Boolean(updatedState.userId)
      );
    } catch {
      // Offline / transient error — cached offline session metadata stays intact.
      return false;
    }
  }, [
    isLiveMode,
    wiredApiClient,
    liveAuthStore,
    signedInInstanceUrl,
    signedInFamilyId,
    httpScheduler,
    wiredFetchImpl,
    wiredProtocolRevision,
    syncServerAppearance,
    queryClient,
  ]);

  // M1: Re-apply cached session metadata whenever state enters signed_in without userId
  // (e.g. after recovering from app_too_old via Retry), and retry /api/v1/me with
  // backoff / foreground / network-online triggers until userId is resolved.
  useEffect(() => {
    if (!isLiveMode || !liveReady || !signedInInstanceUrl || !signedInFamilyId || !liveAuthStore) {
      return;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const initialRetryMs = Math.max(
      10,
      liveRuntimeConfigRef.current?.profileRetryInitialDelayMs ?? 2_000,
    );
    let nextDelayMs = initialRetryMs;

    const clearTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const attemptRefresh = async () => {
      if (cancelled) {
        return;
      }
      clearTimer();

      // Immediately restore userId from cached session metadata if available
      // (covers app_too_old -> Retry -> signed_in transitions cleanly offline too).
      if (!liveAuthStore.getState().status || liveAuthStore.getState().status === 'signed_in') {
        const cur = liveAuthStore.getState();
        if (cur.status === 'signed_in' && !cur.userId) {
          const [cachedMeta, cachedPhoto] = await Promise.all([
            liveSessionMetaStoreRef.current?.read().catch(() => null),
            liveUserPhotoCacheRef.current?.read().catch(() => null),
          ]);
          if (
            !cancelled &&
            cachedMeta &&
            cachedMeta.instanceUrl === signedInInstanceUrl &&
            cachedMeta.familyId === signedInFamilyId
          ) {
            liveAuthStore.updateSessionMetadata({
              userId: cachedMeta.userId,
              isAdmin: cachedMeta.isAdmin,
            });
            const photoDataUri =
              cachedPhoto &&
              (!cachedMeta.photoEtag || cachedPhoto.etag === cachedMeta.photoEtag)
                ? cachedPhoto.dataUri
                : null;
            setLiveUserProfile({
              id: cachedMeta.userId,
              email: cachedMeta.email ?? '',
              username: cachedMeta.email ?? cachedMeta.userId,
              displayName: cachedMeta.displayName ?? cachedMeta.email ?? 'Signed in',
              isAdmin: Boolean(cachedMeta.isAdmin),
              photoEtag: cachedMeta.photoEtag ?? null,
              photoDataUri,
            });
          }
        }
      }

      const resolved = await refreshUserProfile();
      if (cancelled || resolved) {
        return;
      }

      const delay = nextDelayMs;
      nextDelayMs = Math.min(15_000, nextDelayMs * 2);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void attemptRefresh();
      }, delay);
    };

    void Promise.resolve().then(() => attemptRefresh());

    const unsubForeground = foregroundBridge.subscribe((next) => {
      if (next === 'foreground') {
        const cur = liveAuthStore.getState();
        if (cur.status === 'signed_in' && !cur.userId) {
          nextDelayMs = initialRetryMs;
          void attemptRefresh();
        } else if (cur.status === 'signed_in') {
          void syncServerAppearance();
        }
      }
    });

    const unsubNetwork = reachabilityTracker?.subscribeNetworkHintOnline(() => {
      const cur = liveAuthStore.getState();
      if (cur.status === 'signed_in' && !cur.userId) {
        nextDelayMs = initialRetryMs;
        void attemptRefresh();
      }
    });

    return () => {
      cancelled = true;
      clearTimer();
      unsubForeground();
      unsubNetwork?.();
    };
  }, [
    isLiveMode,
    liveReady,
    signedInInstanceUrl,
    signedInFamilyId,
    liveAuthStore,
    foregroundBridge,
    reachabilityTracker,
    refreshUserProfile,
    syncServerAppearance,
  ]);

  // Reset startup/storage attempt counter whenever the signed-in scope disappears.
  useEffect(() => {
    if (!signedInInstanceUrl || !signedInUserId) {
      startupStorageAttemptRef.current = 0;
    }
  }, [signedInInstanceUrl, signedInUserId]);

  const hasSignedInStorageScope = Boolean(signedInInstanceUrl && signedInUserId);
  const visibleStartupStorageError = hasSignedInStorageScope ? liveStartupStorageError : null;
  const visibleStartupStorageErrors = hasSignedInStorageScope
    ? liveStartupStorageErrors
    : EMPTY_STARTUP_STORAGE_ERRORS;
  const visibleRetryingStartupStorage = hasSignedInStorageScope
    ? liveRetryingStartupStorage
    : false;

  // Safety net: if boot completed and we are no longer in a known-user signed-in
  // scope while the splash gate is still held, release immediately so launch never hangs.
  useEffect(() => {
    if (isLiveMode && liveBootCompleted && !liveReady && (!signedInInstanceUrl || !signedInUserId)) {
      releaseColdLaunchSplash();
    }
  }, [isLiveMode, liveBootCompleted, liveReady, signedInInstanceUrl, signedInUserId, releaseColdLaunchSplash]);

  // Open per-(Instance, User) MobileStorage, hydrate compact first-frame
  // QueryClient snapshots BEFORE releasing the cold-launch splash screen (bounded
  // by COLD_LAUNCH_HYDRATION_TIMEOUT_MS), attach compact query persistence, and
  // start MobileSyncEngine + PendingChangesEngine cleanly with zero leaked handles.
  useEffect(() => {
    if (
      !isLiveMode ||
      !liveBootCompleted ||
      !signedInInstanceUrl ||
      !signedInUserId ||
      !liveAuthStore ||
      !liveSignOutController ||
      !reachabilityTracker ||
      !queueRegistry
    ) {
      return;
    }

    const roots = liveRootsRef.current;
    const sqliteDriver = liveSqliteDriverRef.current;
    const filesystem = liveFilesystemRef.current;
    const binaryFileStore = liveBinaryFileStoreRef.current ?? createExpoBinaryFileStore();
    if (!roots || !sqliteDriver || !filesystem) {
      releaseColdLaunchSplash();
      return;
    }

    let cancelled = false;
    let openedStorage: MobileStorage | null = null;
    let automaticFileCache: AutomaticFileCache | null = null;
    let detachAuthImageRebuild: (() => void) | null = null;
    let detachHeldBackResume: (() => void) | null = null;
    let mailStagingStore: DurableMailStagingStore | null = null;
    let wave2StagingStore: DurableWave2StagingStore | null = null;
    let notesStagingStore: DurableNotesStagingStore | null = null;
    let driveStagingStore: DurableDriveStagingStore | null = null;
    let unregisterMailRules: (() => void) | null = null;
    let unregisterCalendarRules: (() => void) | null = null;
    let unregisterTaskRules: (() => void) | null = null;
    let unregisterNoteRules: (() => void) | null = null;
    let unregisterDriveRules: (() => void) | null = null;
    let unregisterContactsRules: (() => void) | null = null;
    let detachWaitingReminder: (() => void) | null = null;
    let detachPushForeground: (() => void) | null = null;
    let detachPushReachability: (() => void) | null = null;
    let detachLocalRemindersFactory: (() => void) | null = null;
    let waitingReminder: WaitingMailReminderController | null = null;
    let pushManager: PushManager | null = null;
    let localReminders: LocalRemindersControllerHandle | null = null;
    let mailCacheInvalidation: MailCacheInvalidationHandle | null = null;
    let inactiveTabInvalidation: InactiveTabInvalidationRegistryHandle | null = null;
    const syncChangeListeners = new Set<(changes: readonly SyncChangeItem[]) => void>();
    let persistenceHandle: QueryCachePersistenceHandle | null = null;
    let syncEngine: MobileSyncEngine | null = null;
    let queueEngine: PendingChangesEngine | null = null;
    let driveTransferManager: DriveTransferManager | null = null;
    let startPromise: Promise<void> | null = null;
    let teardownPromise: Promise<void> | null = null;
    let bootStage: StartupStorageErrorStage = 'open_storage';

    const handleTerminalRejection = async (event: TerminalWipeEvent) => {
      if (liveAuthStore.getState().status !== 'signed_in') {
        return;
      }
      await liveSignOutController.handleApiAuthFailure({
        origin: event.reason === 'refresh_rejected' ? 'refresh' : 'sse',
        errorCode: event.reason === 'refresh_rejected' ? 'invalid_grant' : 'auth.revoked',
      });
    };

    const startSignedInSession = async () => {
      if (inFlightSessionTeardownRef.current) {
        await inFlightSessionTeardownRef.current.catch(() => undefined);
      }
      if (cancelled) {
        return;
      }

      bootStage = 'open_storage';
      const releaseLiveStorageOpening = markLiveStorageOpening();
      let storage: MobileStorage;
      try {
        await waitForHeadlessStorageIdle();
        if (cancelled) {
          return;
        }
        storage = await openMobileStorage({
          roots,
          scope: {
            instanceUrl: signedInInstanceUrl,
            userId: signedInUserId,
          },
          driver: sqliteDriver,
          filesystem,
        });
      } finally {
        releaseLiveStorageOpening();
      }

      if (cancelled) {
        await storage.close().catch(() => undefined);
        return;
      }

      bootStage = 'session_start';
      openedStorage = storage;
      liveStorageRef.current = storage;

      // Instant cached startup BEFORE network fetch AND before hiding the native
      // splash screen on cold launch (ADR-0036 / #1313).
      await hydrateQueryClientFromCache(queryClient, storage.cache).catch(() => undefined);
      if (cancelled) {
        liveStorageRef.current = null;
        await storage.close().catch(() => undefined);
        return;
      }

      // Persist strictly the compact first-frame launch snapshot set into
      // `query_snapshots` (enforcing ADR-0034 mail HTML exclusion & page-1 caps
      // inside `query-persistence.ts`).
      persistenceHandle = attachQueryCachePersistence(queryClient, storage.cache);
      livePersistenceRef.current = persistenceHandle;

      // Release the cold-launch splash gate as soon as local storage is open and
      // the compact hot launch snapshot set is hydrated, so the very first frame
      // renders cached data without waiting for network sync or queue startup.
      releaseColdLaunchSplash();

      // Reconcile the persisted per-device "Drive in Files app" toggle before starting
      // sync so the first Drive delta catch-up signals native Files when enabled (#1246).
      if (liveFilesProviderRef.current) {
        const deviceSettings = createDeviceSettingsStore({ durableStore: storage.durable });
        await liveFilesProviderRef.current
          .hydrateFromSettings(deviceSettings)
          .catch(() => undefined);
      }
      if (cancelled) {
        return;
      }

      automaticFileCache = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles: binaryFileStore,
        onEvict: (evictedKeys) => {
          if (evictedKeys.some((key) => key.startsWith('scoped:auth-images/'))) {
            clearAuthorizedImageCache();
          }
        },
      });
      liveAutomaticFileCacheRef.current = automaticFileCache;
      detachAuthImageRebuild = storage.onCacheRebuild(() => {
        clearAuthorizedImageCache();
      });
      // Reconcile any pre-mount fallback writes or crash-leftover orphans on startup.
      void automaticFileCache.reconcile().catch(() => undefined);

      const cfg = liveRuntimeConfigRef.current;
      const protocolRevision =
        cfg?.protocolPolicy?.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
      const fetchImpl = cfg?.fetchImpl ?? resolveDefaultMobileFetch();

      const engineAuthSession = {
        get state() {
          return liveAuthStore.getState();
        },
        getAccessToken: () => liveAuthStore.getAccessToken(),
        refreshSession: (opts?: { readonly force?: boolean; readonly staleAccessToken?: string | null }) =>
          liveAuthStore.refreshSession(opts),
        signOut: async () => {
          await liveSignOutController.signOut();
        },
      };

      const emitSyncChange = (change: SyncChangeItem) => {
        for (const listener of [...syncChangeListeners]) {
          if (syncChangeListeners.has(listener)) {
            listener([change]);
          }
        }
      };

      const prefsRegistry = createPreferencesInvalidationRegistry((change) => {
        void liveAppearanceSyncRef.current?.sync({ syncChange: change });
      });
      const pushDeviceRegistry = createPushDeviceInvalidationRegistry((change) => {
        void livePushManagerRef.current?.onPushDeviceSyncChange(change).catch(() => undefined);
      });
      const handleNotesOrDriveDelta = (qc: QueryClient, change: SyncChangeItem) => {
        invalidateDefaultQueriesForChange(qc, change);
        liveNotesHydratorRef.current?.queueSyncChanges([change]);
        // A Note edited elsewhere inside an Available Offline folder refreshes too.
        if (isAvailableOfflineSyncChange(change)) {
          void liveDriveTransferManagerRef.current?.syncFromDriveChanges([change]).catch(() => undefined);
        }
        // Signal iOS File Provider (.workingSet) / Android DocumentsProvider when enabled (#1246).
        void liveFilesProviderRef.current?.notifyDriveChanges([change]).catch(() => undefined);
        if (change.pillar.trim().toLowerCase() === 'drive' && wiredApiClientRef.current) {
          const authState = liveAuthStore.getState();
          const userId = liveStorageRef.current?.layout.scope.userId ?? signedInUserId;
          if (authState.status === 'signed_in' && userId) {
            void liveDriveFolderSnapshotPublisherRef.current
              ?.refreshFromApi(
                { instanceUrl: authState.instanceUrl, userId },
                wiredApiClientRef.current,
              )
              .catch(() => undefined);
          }
        }
      };
      const notesDeltaRegistry = {
        notes: handleNotesOrDriveDelta,
        drive: handleNotesOrDriveDelta,
      };
      const handleReminderPillarDelta = (qc: QueryClient, change: SyncChangeItem) => {
        invalidateDefaultQueriesForChange(qc, change);
        emitSyncChange(change);
      };
      const localRemindersSyncRegistry = {
        mail: handleReminderPillarDelta,
        calendar: handleReminderPillarDelta,
        tasks: handleReminderPillarDelta,
        notifications: handleReminderPillarDelta,
        // `prefsRegistry` already handles default `settings` query invalidation.
        settings: (_qc: QueryClient, change: SyncChangeItem) => {
          emitSyncChange(change);
        },
      };
      const shouldRunQuietForegroundRefresh = () =>
        !cancelled &&
        foregroundLifecycleSource.getState() === 'foreground' &&
        liveStorageRef.current === storage &&
        Boolean(wiredApiClientRef.current);

      mailCacheInvalidation = createMailCacheInvalidationRegistry({
        cacheStore: storage.cache,
        shouldRunQuietRefresh: shouldRunQuietForegroundRefresh,
        onInactiveMailRefresh: async ({ threadIds, messageIds, signal }) => {
          const apiClient = wiredApiClientRef.current;
          if (!apiClient || cancelled || liveStorageRef.current !== storage) {
            return;
          }
          const { runMailBackgroundPrefetch } = await import('../sync/mail-background-prefetch');
          await runMailBackgroundPrefetch({
            apiClient,
            cacheStore: storage.cache,
            queryClient,
            instanceUrl: signedInInstanceUrl,
            getAccessToken: () => engineAuthSession.getAccessToken(),
            fetchImpl,
            protocolRevision,
            budget: 'short',
            signal,
            targetThreadIds: threadIds,
            targetMessageIds: messageIds,
          });
        },
      });
      inactiveTabInvalidation = createInactiveTabInvalidationRegistry({
        shouldRunQuietRefresh: shouldRunQuietForegroundRefresh,
        pillars: {
          calendar: {
            reconcile: async (change) => {
              const op = change.op.trim().toLowerCase();
              if (op !== 'delete' && op !== 'upsert') {
                return;
              }
              const { reconcileCalendarBulkCacheForSyncChanges } = await import(
                '../sync/calendar-background-prefetch'
              );
              await reconcileCalendarBulkCacheForSyncChanges(storage.cache, [change]);
            },
            refresh: async ({ changes, signal }) => {
              const apiClient = wiredApiClientRef.current;
              if (!apiClient || cancelled || liveStorageRef.current !== storage) {
                return;
              }
              const targetEventIds = changes
                .filter(
                  (c) =>
                    c.op.trim().toLowerCase() !== 'delete' &&
                    (c.resource_type.trim().toLowerCase() === 'event' ||
                      c.resource_type.trim().toLowerCase() === 'calendar_event') &&
                    c.resource_id.trim().length > 0,
                )
                .map((c) => c.resource_id.trim());
              const { runCalendarBackgroundPrefetch } = await import(
                '../sync/calendar-background-prefetch'
              );
              await runCalendarBackgroundPrefetch({
                apiClient,
                cacheStore: storage.cache,
                queryClient,
                budget: 'short',
                signal,
                targetEventIds,
              });
            },
          },
          contacts: {
            reconcile: async (change) => {
              if (change.op.trim().toLowerCase() !== 'delete') {
                return;
              }
              const { reconcileContactsBulkCacheForSyncChanges } = await import(
                '../sync/contacts-background-prefetch'
              );
              await reconcileContactsBulkCacheForSyncChanges(storage.cache, [change]);
            },
            refresh: async ({ changes, signal }) => {
              const apiClient = wiredApiClientRef.current;
              if (!apiClient || cancelled || liveStorageRef.current !== storage) {
                return;
              }
              const authState = liveAuthStore.getState();
              const caps = authState.status === 'signed_in' ? authState.capabilities : [];
              const hasUnifiedContacts = supportsUnifiedContacts(caps);
              const targetContactIds = changes
                .filter(
                  (c) =>
                    c.op.trim().toLowerCase() !== 'delete' &&
                    c.resource_type.trim().toLowerCase() === 'contact' &&
                    c.resource_id.trim().length > 0,
                )
                .map((c) => c.resource_id.trim());
              const { runContactsBackgroundPrefetch } = await import(
                '../sync/contacts-background-prefetch'
              );
              await runContactsBackgroundPrefetch({
                apiClient,
                cacheStore: storage.cache,
                queryClient,
                hasUnifiedContacts,
                budget: 'short',
                signal,
                targetContactIds,
              });
            },
          },
          tasks: {
            reconcile: async (change) => {
              if (change.op.trim().toLowerCase() !== 'delete') {
                return;
              }
              const { reconcileTasksCacheForSyncChanges } = await import(
                '../sync/tasks-background-prefetch'
              );
              await reconcileTasksCacheForSyncChanges(storage.cache, [change]);
            },
            refresh: async ({ signal }) => {
              const apiClient = wiredApiClientRef.current;
              if (!apiClient || cancelled || liveStorageRef.current !== storage) {
                return;
              }
              const { runTasksBackgroundPrefetch } = await import(
                '../sync/tasks-background-prefetch'
              );
              await runTasksBackgroundPrefetch({
                apiClient,
                cacheStore: storage.cache,
                queryClient,
                budget: 'short',
                signal,
              });
            },
          },
          drive: {
            reconcile: async (change) => {
              const resourceType = change.resource_type.trim().toLowerCase();
              if (resourceType === 'storage' || resourceType === 'trash_item') {
                return false;
              }
              if (change.op.trim().toLowerCase() !== 'delete') {
                return;
              }
              const { reconcileDriveBulkCacheForSyncChanges } = await import(
                '../sync/drive-background-prefetch'
              );
              await reconcileDriveBulkCacheForSyncChanges(storage.cache, [change]);
            },
            refresh: async ({ changes, signal }) => {
              const apiClient = wiredApiClientRef.current;
              if (!apiClient || cancelled || liveStorageRef.current !== storage) {
                return;
              }
              const authState = liveAuthStore.getState();
              const caps = authState.status === 'signed_in' ? authState.capabilities : [];
              const targetItemIds = changes
                .filter((c) => {
                  const op = c.op.trim().toLowerCase();
                  const resourceType = c.resource_type.trim().toLowerCase();
                  return (
                    op !== 'delete' &&
                    (resourceType === 'item' || resourceType === 'drive_item') &&
                    c.resource_id.trim().length > 0
                  );
                })
                .map((c) => c.resource_id.trim());
              const { runDriveBackgroundPrefetch } = await import(
                '../sync/drive-background-prefetch'
              );
              await runDriveBackgroundPrefetch({
                apiClient,
                cacheStore: storage.cache,
                queryClient,
                capabilities: caps,
                budget: 'short',
                signal,
                targetItemIds,
              });
            },
          },
          notes: {
            refresh: async ({ changes, signal }) => {
              const apiClient = wiredApiClientRef.current;
              if (!apiClient || cancelled || liveStorageRef.current !== storage) {
                return;
              }
              const authState = liveAuthStore.getState();
              const caps = authState.status === 'signed_in' ? authState.capabilities : [];
              const targetNoteIds = changes
                .filter((c) => {
                  const op = c.op.trim().toLowerCase();
                  const resourceType = c.resource_type.trim().toLowerCase();
                  return (
                    op !== 'delete' &&
                    resourceType === 'note_metadata' &&
                    c.resource_id.trim().length > 0
                  );
                })
                .map((c) => c.resource_id.trim());
              const [{ runNotesBackgroundPrefetch }, scratchpad] = await Promise.all([
                import('../sync/notes-background-prefetch'),
                import('../notes/scratchpad-session'),
              ]);
              const activeQueue = liveQueueEngineRef.current;
              const stagingStore = liveNotesStagingStoreRef.current;
              await runNotesBackgroundPrefetch({
                apiClient,
                cacheStore: storage.cache,
                queryClient,
                hydrator: liveNotesHydratorRef.current ?? undefined,
                capabilities: caps,
                budget: 'short',
                signal,
                targetNoteIds,
                hydrateAllBodies: false,
                refreshScratchpad:
                  activeQueue && stagingStore
                    ? async () => {
                        await scratchpad
                          .getSharedScratchpadSession({
                            engine: activeQueue,
                            stagingStore,
                            transport: scratchpad.createApiScratchpadTransport(apiClient),
                            cache: scratchpad.createCacheScratchpadOfflineCache(storage.cache),
                          })
                          .refresh({ throwOnError: true });
                      }
                    : undefined,
              });
            },
          },
        },
      });
      const syncInvalidationRegistry = composeInvalidationRegistries(
        prefsRegistry,
        pushDeviceRegistry,
        notesDeltaRegistry,
        localRemindersSyncRegistry,
        mailCacheInvalidation.registry,
        inactiveTabInvalidation.registry,
      );

      syncEngine = createMobileSyncEngine({
        instanceUrl: signedInInstanceUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: engineAuthSession,
        foregroundLifecycle: foregroundLifecycleSource,
        reachability: reachabilityTracker,
        fetchImpl,
        scheduler: httpScheduler,
        protocolRevision,
        invalidationRegistry: syncInvalidationRegistry,
        healthProbe: instanceHealthProbe
          ? {
              intervalMs: DEFAULT_HEALTH_PROBE_INTERVAL_MS,
              probe: (probeSignal) => instanceHealthProbe.probe({ signal: probeSignal }),
            }
          : undefined,
        onCatchUpTimeoutProbe: instanceHealthProbe
          ? () => instanceHealthProbe.probe()
          : undefined,
        onRebuildCache: () => storage.rebuildCache(),
        onAppTooOld: (details) => {
          liveAuthStore.markAppTooOld(details);
        },
        onTerminalAuthRejection: handleTerminalRejection,
      });

      mailStagingStore = createDurableMailStagingStore({
        durableStore: storage.durable,
        binaryFiles: binaryFileStore,
        pendingUploadsDir: storage.layout.pendingUploadsDir,
        durableFilesDir: storage.layout.durableFilesDir,
        automaticCacheDir: storage.layout.automaticCacheDir,
      });
      unregisterMailRules = registerMailReplayRules(queueRegistry, {
        durableStore: storage.durable,
        stagingStore: mailStagingStore,
        getCapabilities: () => {
          const authState = liveAuthStore.getState();
          return authState.status === 'signed_in' ? authState.capabilities : [];
        },
        getAppState: () => foregroundLifecycleSource.getState(),
      });

      wave2StagingStore = createDurableWave2StagingStore({
        durableStore: storage.durable,
      });
      unregisterCalendarRules = registerCalendarReplayRules(queueRegistry, {
        stagingStore: wave2StagingStore,
        getCapabilities: () => {
          const authState = liveAuthStore.getState();
          return authState.status === 'signed_in' ? authState.capabilities : [];
        },
        getAppState: () => foregroundLifecycleSource.getState(),
      });
      unregisterTaskRules = registerTaskReplayRules(queueRegistry, {
        stagingStore: wave2StagingStore,
        durableStore: storage.durable,
        getCapabilities: () => {
          const authState = liveAuthStore.getState();
          return authState.status === 'signed_in' ? authState.capabilities : [];
        },
      });
      notesStagingStore = createDurableNotesStagingStore({
        durableStore: storage.durable,
      });
      unregisterNoteRules = registerNoteReplayRules(queueRegistry, {
        stagingStore: notesStagingStore,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        getCapabilities: () => {
          const authState = liveAuthStore.getState();
          return authState.status === 'signed_in' ? authState.capabilities : [];
        },
      });
      driveStagingStore = createDurableDriveStagingStore({
        durableStore: storage.durable,
      });
      unregisterDriveRules = registerDriveReplayRules(queueRegistry, {
        durableStore: storage.durable,
        driveStagingStore,
        binaryFiles: binaryFileStore,
        filesystem,
        pendingUploadsDir: storage.layout.pendingUploadsDir,
        getUploadLimits: () => liveDriveLimitsRef.current,
        getLocalDeviceName: () => getDefaultDeviceMetadata().deviceName,
        isCapabilitiesLoaded: () => {
          const authState = liveAuthStore.getState();
          return (
            liveCapabilitiesLoadedRef.current ||
            (authState.status === 'signed_in' && authState.capabilities.length > 0)
          );
        },
        getCapabilities: () => {
          const authState = liveAuthStore.getState();
          return authState.status === 'signed_in' ? authState.capabilities : [];
        },
      });
      unregisterContactsRules = registerContactsReplayRules(queueRegistry);

      const notificationsAdapter =
        cfg?.notificationsAdapter ?? createExpoNotificationsAdapter();
      waitingReminder = createWaitingMailReminderController({
        adapter: notificationsAdapter,
      });

      // While a background wakeup runs (and until its flush settles), this queue
      // replays only safe, non-sending changes; the rest replays once the app is
      // in front again. Queued mail goes through the send pass.
      const backgroundGate = createBackgroundReplayGate({
        isForeground: () => foregroundLifecycleSource.getState() === 'foreground',
        resume: () => {
          void queueEngine?.flush().catch(() => undefined);
        },
      });
      queueEngine = createPendingChangesEngine({
        instanceUrl: signedInInstanceUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry: queueRegistry,
        replayFilter: backgroundGate.filter,
        authSession: engineAuthSession,
        reachability: reachabilityTracker,
        fetchImpl,
        protocolRevision,
        onAppTooOld: (details) => {
          liveAuthStore.markAppTooOld(details);
        },
        onTerminalAuthRejection: handleTerminalRejection,
      });

      liveMailStagingStoreRef.current = mailStagingStore;
      liveWave2StagingStoreRef.current = wave2StagingStore;
      liveNotesStagingStoreRef.current = notesStagingStore;
      liveDriveStagingStoreRef.current = driveStagingStore;
      liveWaitingMailReminderRef.current = waitingReminder;
      liveSyncEngineRef.current = syncEngine;
      liveQueueEngineRef.current = queueEngine;
      if (wiredApiClient) {
        const nativeTransport = await createNativeOutpostTusTransportIfAvailable();
        // "Allow large transfers over cellular" is saved per device and account
        // (Settings -> Storage); it is off until the User turns it on.
        const allowCellularLargeTransfers = await createDeviceSettingsStore({
          durableStore: storage.durable,
        })
          .getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false)
          .catch(() => false);
        if (!cancelled) {
          const uploadJobsStore = createDurableUploadJobsStore({
            durableStore: storage.durable,
          });
          liveUploadJobsStoreRef.current = uploadJobsStore;
          driveTransferManager = createDriveTransferManager({
            instanceUrl: signedInInstanceUrl,
            apiClient: wiredApiClient,
            durableStore: storage.durable,
            availableOfflineStore: createDurableAvailableOfflineStore({
              durableStore: storage.durable,
            }),
            uploadJobsStore,
            availableOfflineDir: storage.layout.availableOfflineDir,
            tusStagingDir: storage.layout.tusStagingDir,
            filesystem,
            binaryFiles: binaryFileStore,
            getAccessToken: () => engineAuthSession.getAccessToken(),
            getCapabilities: () => {
              const authState = liveAuthStore.getState();
              return authState.status === 'signed_in' ? authState.capabilities : [];
            },
            getDriveLimits: () => liveDriveLimitsRef.current,
            getNetworkKind: () => liveNetworkKindRef.current,
            allowCellularLargeTransfers,
            protocolRevision,
            fetchImpl,
            ...(nativeTransport ? { transport: nativeTransport } : {}),
            onDriveMutated: () => invalidateDriveQueries(queryClient),
          });
          liveDriveTransferManagerRef.current = driveTransferManager;
          setLiveDriveTransferManager(driveTransferManager);
          void driveTransferManager.reconcileNativeTransfers().catch(() => undefined);
          void liveDriveFolderSnapshotPublisherRef.current
            ?.refreshFromApi(
              { instanceUrl: signedInInstanceUrl, userId: signedInUserId },
              wiredApiClient,
            )
            .catch(() => undefined);
        } else {
          nativeTransport?.dispose?.();
        }
      }
      setLiveStorage(storage);
      setLiveAutomaticFileCache(automaticFileCache);
      setLiveMailStagingStore(mailStagingStore);
      setLiveWave2StagingStore(wave2StagingStore);
      setLiveNotesStagingStore(notesStagingStore);
      setLiveDriveStagingStore(driveStagingStore);
      setLiveWaitingMailReminder(waitingReminder);
      setLiveSyncEngine(syncEngine);
      setLiveQueueEngine(queueEngine);

      syncEngine.start();
      await queueEngine.start();

      if (cancelled) {
        return;
      }

      // Ingest any Share Extension / Android Share Activity hand-off captures
      // and native Files-provider conflict hand-offs once signed-in storage & queue are ready.
      liveShareHandoffIngestorRef.current?.scheduleIngest();

      const conflictHandoffStore = createFilesProviderConflictHandoffStore({
        handoffRootDir: resolveFilesProviderConflictHandoffRoot(roots),
        filesystem,
        textFiles: cfg?.textFileStore ?? createExpoTextFileStore(),
        binaryFiles: binaryFileStore,
      });
      const conflictIngestor = createFilesProviderConflictIngestor({
        store: conflictHandoffStore,
        durableStore: storage.durable,
        driveStagingStore,
        queueEngine,
        binaryFiles: binaryFileStore,
        filesystem,
        pendingUploadsDir: storage.layout.pendingUploadsDir,
      });
      liveFilesProviderConflictIngestorRef.current = conflictIngestor;
      void conflictIngestor
        .ingestForAccount({
          instanceUrl: signedInInstanceUrl,
          userId: signedInUserId,
        })
        .catch(() => undefined);

      // Attach AFTER queueEngine.start() so pre-existing rows loaded from durable.db
      // on launch/sign-in NEVER trigger a notification permission prompt (#1089).
      detachWaitingReminder = waitingReminder.attachToEngine(queueEngine, {
        isOffline: () => {
          const status = reachabilityTracker.getState().status;
          return (
            status === 'offline' ||
            status === 'reconnecting' ||
            reachabilityTracker.getOsNetworkConnected() === false
          );
        },
      });

      const activeStaging = mailStagingStore;
      const activeReminder = waitingReminder;
      const activeQueue = queueEngine;
      setActiveBackgroundMailSendProvider(() => {
        if (cancelled || liveStorageRef.current !== storage) {
          return null;
        }
        return {
          instanceUrl: signedInInstanceUrl,
          durableStore: storage.durable,
          stagingStore: activeStaging,
          authSession: engineAuthSession,
          getCapabilities: () => {
            const authState = liveAuthStore.getState();
            return authState.status === 'signed_in' ? authState.capabilities : [];
          },
          fetchImpl,
          protocolRevision,
          reminderController: activeReminder,
          notificationsAdapter,
          onAppTooOld: (details) => {
            liveAuthStore.markAppTooOld(details);
          },
          onTerminalAuthRejection: handleTerminalRejection,
          onQueueMutated: async () => {
            await activeQueue.refreshSnapshot().catch(() => undefined);
          },
        };
      });

      detachHeldBackResume = foregroundLifecycleSource.subscribe((next) => {
        if (next === 'foreground') {
          backgroundGate.onForeground();
          liveShareHandoffIngestorRef.current?.scheduleIngest();
          void liveFilesProviderConflictIngestorRef.current
            ?.ingestForAccount({
              instanceUrl: signedInInstanceUrl,
              userId: signedInUserId,
            })
            .catch(() => undefined);
        }
      });

      // Mobile push lifecycle manager (#1182): registers device automatically after
      // sign-in when features.mobile_push is on & OS permission is granted, checks in
      // on foreground resume, retries pending challenges, re-registers on needs_reregister
      // or 90-day prune, and invokes native sweepDelivered() on launch/foreground/reconnect.
      if (cfg?.enablePushManager !== false) {
        pushManager = createPushManager({
          getApiClient: () => wiredApiClientRef.current,
          pushBridge: pushBridgeRef.current,
          persistence: createDurablePushManagerPersistence(storage.durable),
          ...(cfg?.notificationsAdapter
            ? { permissionsAdapter: cfg.notificationsAdapter }
            : {}),
          getCapabilities: () =>
            liveCapabilitiesRef.current ??
            queryClient.getQueryData<MeCapabilities>(ME_CAPABILITIES_QUERY_KEY) ??
            null,
        });
        livePushManagerRef.current = pushManager;
        setLivePushManager(pushManager);
        void pushManager.start().catch(() => undefined);

        detachPushForeground = foregroundLifecycleSource.subscribe((next) => {
          if (next === 'foreground') {
            void pushManager?.onForegroundResume().catch(() => undefined);
            void localReminders?.refresh({ reason: 'foreground' }).catch(() => undefined);
          }
        });

        let prevReachabilityStatus = reachabilityTracker.getState().status;
        detachPushReachability = reachabilityTracker.subscribe((next) => {
          const wasOffline =
            prevReachabilityStatus === 'offline' || prevReachabilityStatus === 'reconnecting';
          prevReachabilityStatus = next.status;
          if (wasOffline && next.status === 'online') {
            void pushManager?.onReconnect().catch(() => undefined);
          }
        });

        // Local-reminders registration seam (#1182 / #1183): allows local-reminders.ts
        // to attach to synced caches, pushManager coverage transitions, foreground
        // resume, and Wave 3's setActiveBackgroundRefreshProvider without editing this file.
        const mountLocalReminders = (factory: LocalRemindersFactory | null) => {
          const previous = localReminders;
          localReminders = null;
          if (liveLocalRemindersRef.current === previous) {
            liveLocalRemindersRef.current = null;
            setLiveLocalReminders(null);
          }
          try {
            previous?.dispose();
          } catch {
            // Never let a faulty local-reminders teardown disrupt session wiring.
          }
          if (!factory || cancelled || !pushManager) {
            return;
          }
          try {
            const handle = factory({
              instanceUrl: signedInInstanceUrl,
              userId: signedInUserId,
              queryClient,
              storage,
              getApiClient: () => wiredApiClientRef.current,
              apiClient: wiredApiClientRef.current,
              pushManager,
              notificationsAdapter,
              foregroundLifecycle: foregroundLifecycleSource,
              reachability: reachabilityTracker,
              subscribeSyncChanges: (listener) => {
                syncChangeListeners.add(listener);
                return () => {
                  syncChangeListeners.delete(listener);
                };
              },
            });
            localReminders = handle;
            liveLocalRemindersRef.current = handle;
            setLiveLocalReminders(handle);
            void handle.refresh({ reason: 'launch' }).catch(() => undefined);
          } catch {
            // Guard against a throwing factory so background refresh and session wiring continue.
          }
        };

        const initialLocalRemindersFactory =
          cfg?.localRemindersFactory !== undefined
            ? cfg.localRemindersFactory
            : getRegisteredLocalRemindersFactory();
        mountLocalReminders(initialLocalRemindersFactory);
        if (cfg?.localRemindersFactory === undefined) {
          detachLocalRemindersFactory = subscribeLocalRemindersFactory((nextFactory) => {
            mountLocalReminders(nextFactory);
          });
        }
      }

      // Unified background refresh (#1158 / #1318): while this runtime is in memory,
      // foreground wakeups defer cleanly to the active foreground sync engine (ADR-0036),
      // and background wakeups catch up on server changes, refresh cached data, and
      // flush safe Pending Changes before the queued-mail send pass.
      const activeSyncEngine = syncEngine;
      setActiveBackgroundRefreshProvider(() => {
        if (cancelled || liveStorageRef.current !== storage) {
          return null;
        }
        return {
          isForeground: () => foregroundLifecycleSource.getState() === 'foreground',
          onDeferToForeground: () => {
            if (!activeSyncEngine) {
              return;
            }
            const sseState = activeSyncEngine.getSnapshot().sseState;
            if (
              sseState !== 'connected' &&
              sseState !== 'catching_up' &&
              sseState !== 'connecting'
            ) {
              activeSyncEngine.triggerSyncNow();
            }
          },
          begin: () => {
            backgroundGate.begin();
            // Sign-in refreshes started by this wakeup's requests (token reads,
            // 401 retries) give up after 3 seconds; the app in front waits as usual.
            liveAuthStore.setDefaultLockTimeout?.(() =>
              backgroundGate.isActive() ? BACKGROUND_REFRESH_LOCK_TIMEOUT_MS : undefined,
            );
          },
          end: () => {
            backgroundGate.end();
            liveAuthStore.setDefaultLockTimeout?.(null);
          },
          runPushNewMailWake: async ({ signal, wake, isForeground }) => {
            const apiClient = wiredApiClientRef.current;
            if (!apiClient || isForeground()) {
              return 'success';
            }
            const { runPushNewMailPrefetch } = await import('../sync/mail-background-prefetch');
            const outcome = await runPushNewMailPrefetch({
              reference: wake.reference,
              apiClient,
              cacheStore: storage.cache,
              queryClient,
              instanceUrl: signedInInstanceUrl,
              getAccessToken: () => engineAuthSession.getAccessToken(),
              fetchImpl,
              protocolRevision,
              signal,
              isForeground,
              onAppTooOld: (details) => {
                liveAuthStore.markAppTooOld(details);
              },
            });
            if (
              outcome.status === 'completed' ||
              outcome.status === 'deferred_foreground' ||
              outcome.status === 'not_found' ||
              outcome.status === 'app_too_old' ||
              outcome.status === 'disk_full'
            ) {
              return 'success';
            }
            return 'failed';
          },
          steps: {
            delta_catch_up: async ({ signal, authSession }) => {
              const result = await runDeltaCatchUp({
                instanceUrl: signedInInstanceUrl,
                cacheStore: storage.cache,
                queryClient,
                authSession: { ...engineAuthSession, refreshSession: authSession.refreshSession },
                fetchImpl,
                scheduler: httpScheduler,
                protocolRevision,
                signal,
                reachability: reachabilityTracker,
                invalidationRegistry: syncInvalidationRegistry,
                onTimeoutProbe: instanceHealthProbe
                  ? () => instanceHealthProbe.probe()
                  : undefined,
                onRebuildCache: () => storage.rebuildCache(),
                onAppTooOld: (details) => {
                  liveAuthStore.markAppTooOld(details);
                },
                onTerminalAuthRejection: handleTerminalRejection,
              });
              if (result.status === 'error') {
                throw new Error('Background catch-up failed');
              }
            },
            read_prefetch: async ({ signal, budget }) => {
              const apiClient = wiredApiClientRef.current;
              const stagingStore = notesStagingStore;
              const [
                {
                  createBackgroundPrefetchFetchers,
                  createCalendarBackgroundPrefetchRunner,
                  createContactsBackgroundPrefetchRunner,
                  createDriveBackgroundPrefetchRunner,
                  createMailBackgroundPrefetchRunner,
                  createNotesBackgroundPrefetchRunner,
                  createTasksBackgroundPrefetchRunner,
                },
                scratchpad,
                { createDiskFullGuard },
              ] = await Promise.all([
                import('../sync/background-prefetch-fetchers'),
                import('../notes/scratchpad-session'),
                import('../storage/bulk-cache'),
              ]);
              const diskFullGuard = createDiskFullGuard();
              const authState = liveAuthStore.getState();
              const caps = authState.status === 'signed_in' ? authState.capabilities : [];
              const hasUnifiedContacts = supportsUnifiedContacts(caps);
              const result = await runBackgroundReadPrefetch({
                queryClient,
                signal,
                budget,
                diskFullGuard,
                prefetchCalendar: apiClient
                  ? createCalendarBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                    })
                  : undefined,
                prefetchContacts: apiClient
                  ? createContactsBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                      hasUnifiedContacts,
                    })
                  : undefined,
                prefetchTasks: apiClient
                  ? createTasksBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                    })
                  : undefined,
                prefetchDrive: apiClient
                  ? createDriveBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                      capabilities: caps,
                    })
                  : undefined,
                prefetchNotes: apiClient
                  ? createNotesBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                      hydrator: liveNotesHydratorRef.current ?? undefined,
                      capabilities: caps,
                      refreshScratchpad: stagingStore
                        ? async () => {
                            await scratchpad
                              .getSharedScratchpadSession({
                                engine: activeQueue,
                                stagingStore,
                                transport: scratchpad.createApiScratchpadTransport(apiClient),
                                cache: scratchpad.createCacheScratchpadOfflineCache(storage.cache),
                              })
                              .refresh({ throwOnError: true });
                          }
                        : undefined,
                    })
                  : undefined,
                prefetchMail: apiClient
                  ? createMailBackgroundPrefetchRunner({
                      apiClient,
                      cacheStore: storage.cache,
                      queryClient,
                      instanceUrl: signedInInstanceUrl,
                      getAccessToken: () => engineAuthSession.getAccessToken(),
                      fetchImpl,
                      protocolRevision,
                    })
                  : undefined,
                fetcherFor: apiClient
                  ? createBackgroundPrefetchFetchers({ apiClient, cacheStore: storage.cache, queryClient })
                  : undefined,
                waitForNotesText: async () => {
                  await liveNotesHydratorRef.current?.waitForIdle();
                },
              });
              await liveLocalRemindersRef.current
                ?.refresh({ signal, reason: 'background_refresh' })
                .catch(() => undefined);
              if (result.stoppedOnDiskFull) {
                return;
              }
              if (result.failedKeys.length > 0) {
                throw new Error(`Background prefetch could not refresh ${result.failedKeys.length} item(s).`);
              }
            },
            pending_flush: async ({ signal }) => {
              // The gate stays closed until this flush has really settled, even
              // if the OS ends the wakeup first.
              const flushing = backgroundGate.track(activeQueue.flush());
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => resolve();
                signal.addEventListener('abort', onAbort, { once: true });
                flushing.then(
                  () => {
                    signal.removeEventListener('abort', onAbort);
                    resolve();
                  },
                  (error: unknown) => {
                    signal.removeEventListener('abort', onAbort);
                    reject(error instanceof Error ? error : new Error(String(error)));
                  },
                );
              });
            },
          },
        };
      });

      if (cfg?.enableBackgroundMailTask !== false) {
        const bgAdapter =
          cfg?.backgroundTaskAdapter ?? createExpoBackgroundMailTaskAdapter();
        void registerBackgroundMailSendTask({
          adapter: bgAdapter,
          notificationsAdapter,
        }).catch(() => undefined);
      }

      if (!cancelled) {
        startupStorageAttemptRef.current = 0;
        setLiveStartupStorageError(null);
        setLiveRetryingStartupStorage(false);
      }
    };

    const disposeSessionResources = async () => {
      setActiveBackgroundMailSendProvider(null);
      setActiveBackgroundRefreshProvider(null);
      mailCacheInvalidation?.dispose();
      mailCacheInvalidation = null;
      inactiveTabInvalidation?.dispose();
      inactiveTabInvalidation = null;
      detachLocalRemindersFactory?.();
      detachLocalRemindersFactory = null;
      detachPushForeground?.();
      detachPushForeground = null;
      detachPushReachability?.();
      detachPushReachability = null;
      detachHeldBackResume?.();
      detachHeldBackResume = null;
      detachAuthImageRebuild?.();
      detachAuthImageRebuild = null;
      detachWaitingReminder?.();
      detachWaitingReminder = null;
      unregisterTaskRules?.();
      unregisterTaskRules = null;
      unregisterNoteRules?.();
      unregisterNoteRules = null;
      unregisterDriveRules?.();
      unregisterDriveRules = null;
      unregisterContactsRules?.();
      unregisterContactsRules = null;
      unregisterCalendarRules?.();
      unregisterCalendarRules = null;
      unregisterMailRules?.();
      unregisterMailRules = null;

      const syncToStop = syncEngine;
      const queueToStop = queueEngine;
      const driveTransfersToStop = driveTransferManager;
      const persistenceToDispose = persistenceHandle;
      const storageToClose = openedStorage;
      const autoCacheToClear = automaticFileCache;
      const stagingToClear = mailStagingStore;
      const wave2StagingToClear = wave2StagingStore;
      const notesStagingToClear = notesStagingStore;
      const driveStagingToClear = driveStagingStore;
      const reminderToClear = waitingReminder;
      const pushManagerToDispose = pushManager;
      const localRemindersToDispose = localReminders;

      syncEngine = null;
      queueEngine = null;
      driveTransferManager = null;
      persistenceHandle = null;
      openedStorage = null;
      automaticFileCache = null;
      mailStagingStore = null;
      wave2StagingStore = null;
      notesStagingStore = null;
      driveStagingStore = null;
      waitingReminder = null;
      pushManager = null;
      localReminders = null;

      if (liveLocalRemindersRef.current === localRemindersToDispose) {
        liveLocalRemindersRef.current = null;
        setLiveLocalReminders(null);
      }
      if (livePushManagerRef.current === pushManagerToDispose) {
        livePushManagerRef.current = null;
        setLivePushManager(null);
      }
      localRemindersToDispose?.dispose();
      pushManagerToDispose?.dispose();
      syncChangeListeners.clear();

      if (liveSyncEngineRef.current === syncToStop) {
        liveSyncEngineRef.current = null;
        setLiveSyncEngine(null);
      }
      if (liveQueueEngineRef.current === queueToStop) {
        liveQueueEngineRef.current = null;
        setLiveQueueEngine(null);
      }
      if (liveDriveTransferManagerRef.current === driveTransfersToStop) {
        liveDriveTransferManagerRef.current = null;
        setLiveDriveTransferManager(null);
      }
      if (liveMailStagingStoreRef.current === stagingToClear) {
        liveMailStagingStoreRef.current = null;
        setLiveMailStagingStore(null);
      }
      if (liveWave2StagingStoreRef.current === wave2StagingToClear) {
        liveWave2StagingStoreRef.current = null;
        setLiveWave2StagingStore(null);
      }
      if (liveNotesStagingStoreRef.current === notesStagingToClear) {
        liveNotesStagingStoreRef.current = null;
        setLiveNotesStagingStore(null);
      }
      if (liveDriveStagingStoreRef.current === driveStagingToClear) {
        liveDriveStagingStoreRef.current = null;
        setLiveDriveStagingStore(null);
      }
      liveFilesProviderConflictIngestorRef.current = null;
      if (liveWaitingMailReminderRef.current === reminderToClear) {
        liveWaitingMailReminderRef.current = null;
        setLiveWaitingMailReminder(null);
      }
      if (livePersistenceRef.current === persistenceToDispose) {
        livePersistenceRef.current = null;
      }
      if (liveAutomaticFileCacheRef.current === autoCacheToClear) {
        liveAutomaticFileCacheRef.current = null;
        setLiveAutomaticFileCache(null);
      }
      if (liveStorageRef.current === storageToClose) {
        liveStorageRef.current = null;
        setLiveStorage(null);
      }

      syncToStop?.stop();
      if (driveTransfersToStop) {
        await driveTransfersToStop.dispose().catch(() => undefined);
      }
      if (queueToStop) {
        await queueToStop.stop().catch(() => undefined);
      }
      if (persistenceToDispose) {
        await persistenceToDispose.dispose().catch(() => undefined);
      }
      if (storageToClose) {
        await storageToClose.close().catch(() => undefined);
      }
    };

    const teardownSession = (): Promise<void> => {
      cancelled = true;
      if (teardownPromise) {
        return teardownPromise;
      }
      const run = (async () => {
        // Wait for any in-flight openMobileStorage/start to settle so we never
        // delete SQLite files while an open handle is still initializing.
        await startPromise?.catch(() => undefined);
        await disposeSessionResources();
      })().finally(() => {
        if (liveSessionTeardownRef.current === teardownSession) {
          liveSessionTeardownRef.current = null;
        }
        if (inFlightSessionTeardownRef.current === run) {
          inFlightSessionTeardownRef.current = null;
        }
      });

      teardownPromise = run;
      inFlightSessionTeardownRef.current = run;
      return run;
    };

    liveSessionTeardownRef.current = teardownSession;
    startPromise = startSignedInSession().catch(async (error: unknown) => {
      if (cancelled) {
        return;
      }
      console.error('[Outpost] startSignedInSession failed:', error);
      await disposeSessionResources().catch(() => undefined);
      if (cancelled) {
        return;
      }
      const attemptCount = startupStorageAttemptRef.current + 1;
      startupStorageAttemptRef.current = attemptCount;
      const recorded = formatStartupStorageError(error, bootStage, attemptCount);
      setLiveStartupStorageError(recorded);
      setLiveStartupStorageErrors((prev) => [recorded, ...prev].slice(0, MAX_STARTUP_STORAGE_ERRORS));
      setLiveRetryingStartupStorage(false);
      // Fall through immediately to the startup recovery banner instead of
      // waiting for the cold-launch fail-safe timeout (#1313).
      releaseColdLaunchSplash();
    });

    return () => {
      void teardownSession();
    };
  }, [
    isLiveMode,
    liveBootCompleted,
    signedInInstanceUrl,
    signedInUserId,
    wiredApiClient,
    httpScheduler,
    instanceHealthProbe,
    liveAuthStore,
    liveSignOutController,
    reachabilityTracker,
    queueRegistry,
    queryClient,
    foregroundLifecycleSource,
    sessionStartRetryNonce,
    releaseColdLaunchSplash,
  ]);

  const effectiveReachability = providedReachability ?? liveReachabilityState;

  // Eagerly cache all Contacts (books, groups, paginated directory, FTS5 search index,
  // and full detail cards) right after sign-in so opening any Contact never flashes a
  // loading spinner. Re-attempts automatically if initial boot happened offline.
  useEffect(() => {
    if (
      !isLiveMode ||
      !liveReady ||
      !liveStorage ||
      !wiredApiClient ||
      !signedInUserId ||
      liveRuntimeConfigRef.current?.enableContactsPrefetch === false
    ) {
      return;
    }

    const controller = new AbortController();
    let completed = false;
    let inFlight = false;

    const runPrefetch = () => {
      if (completed || inFlight || controller.signal.aborted) {
        return;
      }
      if (reachabilityTracker?.getState().status === 'offline') {
        return;
      }
      inFlight = true;
      const authState = liveAuthStore?.getState();
      const caps = authState?.status === 'signed_in' ? authState.capabilities : [];
      const hasUnifiedContacts = supportsUnifiedContacts(caps);
      void prefetchAllContactsToCache({
        apiClient: backgroundApiClient ?? wiredApiClient,
        queryClient,
        cacheStore: liveStorage.cache,
        hasUnifiedContacts,
        concurrency: 2,
        signal: controller.signal,
      })
        .then((res) => {
          if (res.booksCount > 0 || res.summariesCached > 0) {
            completed = true;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };

    runPrefetch();

    const unsubNetwork = reachabilityTracker?.subscribeNetworkHintOnline(() => {
      runPrefetch();
    });

    return () => {
      controller.abort();
      unsubNetwork?.();
    };
  }, [
    isLiveMode,
    liveReady,
    liveStorage,
    wiredApiClient,
    backgroundApiClient,
    signedInUserId,
    liveAuthStore,
    reachabilityTracker,
    queryClient,
  ]);

  // Memoize the 500 MiB offline note text hydrator bound to the active storage
  // and signed-in API client so no synchronous setState happens in effects.
  const liveNotesHydrator = useMemo<OfflineNotesHydrator | null>(() => {
    if (!isLiveMode || !liveReady || !liveStorage || !wiredApiClient || !signedInUserId) {
      return null;
    }
    return createOfflineNotesHydrator({
      cacheStore: liveStorage.cache,
      apiClient: backgroundApiClient ?? wiredApiClient,
      fallbackConcurrency: 2,
      getCapabilities: () => {
        const authState = liveAuthStore?.getState();
        return authState?.status === 'signed_in' ? authState.capabilities : [];
      },
    });
  }, [
    isLiveMode,
    liveReady,
    liveStorage,
    wiredApiClient,
    backgroundApiClient,
    signedInUserId,
    liveAuthStore,
  ]);

  // Hydrate the 500 MiB offline note text store (`notes_offline_text` + `notes_search_fts`)
  // on sign-in, on reconnect if initial boot happened offline, and automatically after
  // every `cache.db` rebuild (`410` resync or schema bump 3->4).
  useEffect(() => {
    liveNotesHydratorRef.current = liveNotesHydrator;
    if (!liveNotesHydrator || !liveStorage) {
      return () => {
        if (liveNotesHydratorRef.current === liveNotesHydrator) {
          liveNotesHydratorRef.current = null;
        }
      };
    }

    if (liveRuntimeConfigRef.current?.enableNotesPrefetch === false) {
      return () => {
        if (liveNotesHydratorRef.current === liveNotesHydrator) {
          liveNotesHydratorRef.current = null;
        }
      };
    }

    const controller = new AbortController();
    let completed = false;
    let inFlight = false;
    let pendingForcedRerun = false;
    let rebuildEpoch = 0;

    const runNotesHydration = (force = false) => {
      if (controller.signal.aborted) {
        return;
      }
      if (inFlight) {
        if (force) {
          pendingForcedRerun = true;
        }
        return;
      }
      if (!force && completed) {
        return;
      }
      if (reachabilityTracker?.getState().status === 'offline') {
        if (force) {
          pendingForcedRerun = true;
        }
        return;
      }
      inFlight = true;
      pendingForcedRerun = false;
      const runEpoch = rebuildEpoch;
      void liveNotesHydrator
        .hydrateAll({ signal: controller.signal })
        .then((res) => {
          // Only mark completed if no cache rebuild invalidated this run and it wasn't aborted.
          if (runEpoch === rebuildEpoch && !res.aborted) {
            completed = true;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (pendingForcedRerun && !controller.signal.aborted) {
            pendingForcedRerun = false;
            runNotesHydration(true);
          }
        });
    };

    const detachRebuild = liveStorage.onCacheRebuild(() => {
      rebuildEpoch += 1;
      completed = false;
      runNotesHydration(true);
    });

    runNotesHydration(liveStorage.cacheRebuiltOnOpen);

    const unsubNetwork = reachabilityTracker?.subscribeNetworkHintOnline(() => {
      runNotesHydration(pendingForcedRerun);
    });

    return () => {
      controller.abort();
      detachRebuild();
      unsubNetwork?.();
      if (liveNotesHydratorRef.current === liveNotesHydrator) {
        liveNotesHydratorRef.current = null;
      }
    };
  }, [liveNotesHydrator, liveStorage, reachabilityTracker]);

  const wiredOfflineIndicatorRenderer = useMemo<OfflineIndicatorRenderer>(() => {
    if (!isLiveMode) {
      return DEFAULT_RENDER_OFFLINE_INDICATOR;
    }
    const baseRenderer = createOfflineIndicatorRenderer({
      onRetry: liveSyncEngine ? () => liveSyncEngine.triggerSyncNow() : undefined,
      queueEngine: liveQueueEngine,
      stagingStore: liveWave2StagingStore,
      notesStagingStore: liveNotesStagingStore,
      driveStagingStore: liveDriveStagingStore,
    });
    if (!visibleStartupStorageError) {
      return baseRenderer;
    }
    return createStartupErrorOfflineIndicatorRenderer(
      visibleStartupStorageError,
      visibleRetryingStartupStorage,
      retryStartupStorage,
      baseRenderer,
    );
  }, [
    isLiveMode,
    liveSyncEngine,
    liveQueueEngine,
    liveWave2StagingStore,
    liveNotesStagingStore,
    liveDriveStagingStore,
    visibleStartupStorageError,
    visibleRetryingStartupStorage,
    retryStartupStorage,
  ]);

  const effectiveRenderOfflineIndicator =
    providedRenderOfflineIndicator ?? wiredOfflineIndicatorRenderer;

  // Wire TanStack Query focus & online managers to React Native foreground
  // lifecycle and Instance reachability so queries refetch on resume/reconnect.
  useEffect(() => {
    focusManager.setFocused(foregroundState === 'foreground');
  }, [foregroundState]);

  useEffect(() => {
    onlineManager.setOnline(effectiveReachability.status !== 'offline');
  }, [effectiveReachability.status]);

  const foregroundLifecycle = useMemo<ForegroundLifecycleContextValue>(
    () => ({
      state: foregroundState,
      isForeground: foregroundState === 'foreground',
      subscribe: foregroundBridge.subscribe,
    }),
    [foregroundState, foregroundBridge],
  );

  const runtimeValue = useMemo<CoreRuntimeContextValue>(
    () => ({
      authSession: effectiveAuthSession,
      apiClient: effectiveApiClient,
      terminalWipe,
      foregroundLifecycle,
      reachability: effectiveReachability,
      renderOfflineIndicator: effectiveRenderOfflineIndicator,
    }),
    [
      effectiveAuthSession,
      effectiveApiClient,
      terminalWipe,
      foregroundLifecycle,
      effectiveReachability,
      effectiveRenderOfflineIndicator,
    ],
  );

  // Wire notification tap-router (#1182): captures cold-launch initial taps (queuing
  // until boot + auth + storage are ready) and warm native/local notification taps.
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const cfg = liveRuntimeConfigRef.current;
    const localTapSource =
      cfg?.localNotificationTapSource !== undefined
        ? cfg.localNotificationTapSource
        : createExpoLocalNotificationTapSource();

    const tapRouter = createNotificationTapRouter({
      pushBridge,
      localTapSource,
      getApiClient: () => wiredApiClientRef.current,
      queryClient,
      getCacheStore: () => liveStorageRef.current?.cache,
      isOffline: () => reachabilityTracker?.getState().status === 'offline',
      isReady: () =>
        liveReadyRef.current &&
        liveAuthStoreRef.current?.getState().status === 'signed_in' &&
        liveStorageRef.current !== null &&
        wiredApiClientRef.current !== null,
      isLocked: () =>
        Boolean(liveAppLockRef.current?.isLocked() || liveRuntimeConfigRef.current?.isAppLocked?.()),
      getAuthStatus: () => liveAuthStoreRef.current?.getState().status ?? 'loading',
      getSessionContext: () => {
        const st = liveAuthStoreRef.current?.getState();
        return st?.status === 'signed_in'
          ? { instanceUrl: st.instanceUrl, familyId: st.familyId }
          : {};
      },
      terminalWipe,
      wipeMarkerStore: {
        read: () => liveMarkerStoreRef.current?.read() ?? Promise.resolve(null),
        write: (event) => liveMarkerStoreRef.current?.write(event) ?? Promise.resolve(),
        clear: () => liveMarkerStoreRef.current?.clear() ?? Promise.resolve(),
      },
      authSignOutController: {
        handleApiAuthFailure: (failure, opts) =>
          liveSignOutControllerRef.current
            ? liveSignOutControllerRef.current.handleApiAuthFailure(failure, opts)
            : Promise.resolve({ action: 'retry_later', wiped: false }),
      },
      navigateToApp: (appId, opts) => {
        const customNav = liveRuntimeConfigRef.current?.navigateToApp;
        if (customNav) {
          return customNav(appId, opts);
        }
        defaultNavigateToApp(appId);
      },
      showToast: (toast) => {
        const customToast = liveRuntimeConfigRef.current?.onNotificationTapToast;
        if (customToast) {
          customToast(toast);
          return;
        }
        showNotificationTapToast(toast);
      },
    });

    liveTapRouterRef.current = tapRouter;
    setLiveTapRouter(tapRouter);
    void tapRouter.start().catch(() => undefined);

    return () => {
      if (liveTapRouterRef.current === tapRouter) {
        liveTapRouterRef.current = null;
        setLiveTapRouter(null);
      }
      tapRouter.dispose();
    };
  }, [isLiveMode, pushBridge, queryClient, reachabilityTracker, terminalWipe]);

  // Flush any queued cold-launch notification tap as soon as boot, auth, storage,
  // and API client are ready; clear any queued tap when signed out.
  useEffect(() => {
    if (!isLiveMode || !liveTapRouter) {
      return;
    }
    if (liveAuthState.status === 'signed_out') {
      liveTapRouter.clearPendingTap();
      return;
    }
    if (liveReady && liveAuthState.status === 'signed_in' && liveStorage && wiredApiClient) {
      void liveTapRouter.flushPendingTap().catch(() => undefined);
    }
  }, [isLiveMode, liveTapRouter, liveReady, liveAuthState.status, liveStorage, wiredApiClient]);

  // Wire unified external-intent coordinator (#1238): captures cold-launch initial URLs,
  // warm background resume deep links (`com.tumbleweedlabs.outpost(.dev)://open?...`),
  // Default Mail App `mailto:` links, and exposes lock-deferral + custom-handler hooks.
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const cfg = liveRuntimeConfigRef.current;
    const coordinator = createExternalIntentCoordinator({
      ...(cfg?.linking !== undefined ? { linking: cfg.linking } : {}),
      getAuthState: () => {
        const st = liveAuthStoreRef.current?.getState();
        if (!st) {
          return { status: 'loading' };
        }
        return st.status === 'signed_in'
          ? { status: 'signed_in', instanceUrl: st.instanceUrl }
          : { status: st.status };
      },
      isReady: () =>
        liveReadyRef.current &&
        liveAuthStoreRef.current?.getState().status === 'signed_in' &&
        liveStorageRef.current !== null &&
        wiredApiClientRef.current !== null,
      isLocked: () =>
        Boolean(liveAppLockRef.current?.isLocked() || liveRuntimeConfigRef.current?.isAppLocked?.()),
      navigateToApp: (appId, opts) => {
        const customNav = liveRuntimeConfigRef.current?.navigateToApp;
        if (customNav) {
          return customNav(appId, opts);
        }
        defaultNavigateToApp(appId);
      },
      ...(cfg?.onExternalIntentToast
        ? {
            showToast: (toast) => {
              liveRuntimeConfigRef.current?.onExternalIntentToast?.(toast);
            },
          }
        : {}),
    });

    liveExternalIntentCoordinatorRef.current = coordinator;
    setLiveExternalIntentCoordinator(coordinator);
    const unregisterImportHandler = coordinator.registerHandler(
      createOsImportExternalIntentHandler({
        getIntakeStore: () => liveIntakeStoreRef.current,
        getUserId: () => liveStorageRef.current?.layout.scope.userId ?? null,
        ...(cfg?.onExternalIntentToast
          ? {
              presentToast: (toast) => {
                liveRuntimeConfigRef.current?.onExternalIntentToast?.(toast);
              },
            }
          : {}),
      }),
    );
    const unregisterShareHandler = coordinator.registerHandler({
      id: 'share-handoff',
      canHandle: (rawUrl: string) => {
        const lower = rawUrl.trim().toLowerCase();
        if (/^\/?share(?:$|[/?#])/i.test(lower)) {
          return true;
        }
        return OUTPOST_LINK_SCHEMES.some((scheme) =>
          lower.startsWith(`${scheme}://share`),
        );
      },
      handle: async () => {
        const ingestor = liveShareHandoffIngestorRef.current;
        if (!ingestor) {
          return false;
        }
        await ingestor.ingestPendingCaptures();
        return true;
      },
    });
    void coordinator.start().catch(() => undefined);

    return () => {
      unregisterShareHandler();
      unregisterImportHandler();
      if (liveExternalIntentCoordinatorRef.current === coordinator) {
        liveExternalIntentCoordinatorRef.current = null;
        setLiveExternalIntentCoordinator(null);
      }
      coordinator.dispose();
    };
  }, [isLiveMode]);

  // Flush any queued cold-launch or deferred external intent when boot finishes
  // (whether signed in + ready, or signed out to prompt sign-in via toast).
  useEffect(() => {
    if (!isLiveMode || !liveExternalIntentCoordinator || !liveReady) {
      return;
    }
    if (
      liveAuthState.status === 'signed_out' ||
      (liveAuthState.status === 'signed_in' && liveStorage && wiredApiClient)
    ) {
      void liveExternalIntentCoordinator.flushPendingIntent().catch(() => undefined);
    }
  }, [
    isLiveMode,
    liveExternalIntentCoordinator,
    liveReady,
    liveAuthState.status,
    liveStorage,
    wiredApiClient,
  ]);

  const mobileRuntimeValue = useMemo<MobileRuntimeContextValue>(
    () => ({
      ready: liveReady,
      credentialsTemporarilyUnavailable: liveCredsTemporarilyUnavailable,
      authStore: liveAuthStore,
      signOutController: liveSignOutController,
      apiFetch: wiredApiFetch,
      httpScheduler,
      storage: liveStorage,
      automaticFileCache: liveAutomaticFileCache,
      notesHydrator: liveNotesHydrator,
      driveTransferManager: liveDriveTransferManager,
      mailStagingStore: liveMailStagingStore,
      wave2StagingStore: liveWave2StagingStore,
      notesStagingStore: liveNotesStagingStore,
      driveStagingStore: liveDriveStagingStore,
      syncEngine: liveSyncEngine,
      queueEngine: liveQueueEngine,
      queueRegistry,
      waitingMailReminder: liveWaitingMailReminder,
      pushManager: livePushManager,
      tapRouter: liveTapRouter,
      externalIntentCoordinator: liveExternalIntentCoordinator,
      intakeStore: liveIntakeStore,
      driveFolderSnapshotPublisher: liveDriveFolderSnapshotPublisher,
      shareHandoffIngestor: liveShareHandoffIngestor,
      filesProvider: liveFilesProvider,
      appLock: liveAppLock,
      localReminders: liveLocalReminders,
      appearanceCache: liveAppearanceCache,
      userProfile: liveUserProfile,
      refreshUserProfile,
      retryCredentialUnlock,
      startupStorageError: visibleStartupStorageError,
      startupStorageErrors: visibleStartupStorageErrors,
      retryingStartupStorage: visibleRetryingStartupStorage,
      retryStartupStorage,
    }),
    [
      liveReady,
      liveCredsTemporarilyUnavailable,
      liveAuthStore,
      liveSignOutController,
      wiredApiFetch,
      httpScheduler,
      liveStorage,
      liveAutomaticFileCache,
      liveNotesHydrator,
      liveDriveTransferManager,
      liveMailStagingStore,
      liveWave2StagingStore,
      liveNotesStagingStore,
      liveDriveStagingStore,
      liveSyncEngine,
      liveQueueEngine,
      queueRegistry,
      liveWaitingMailReminder,
      livePushManager,
      liveTapRouter,
      liveExternalIntentCoordinator,
      liveIntakeStore,
      liveDriveFolderSnapshotPublisher,
      liveShareHandoffIngestor,
      liveFilesProvider,
      liveAppLock,
      liveLocalReminders,
      liveAppearanceCache,
      liveUserProfile,
      refreshUserProfile,
      retryCredentialUnlock,
      visibleStartupStorageError,
      visibleStartupStorageErrors,
      visibleRetryingStartupStorage,
      retryStartupStorage,
    ],
  );

  let content = children;
  if (isLiveMode && liveAuthStore) {
    content = <AuthStoreProvider store={liveAuthStore}>{content}</AuthStoreProvider>;
  }
  if (isLiveMode) {
    content = (
      <MobileRuntimeProvider value={mobileRuntimeValue}>{content}</MobileRuntimeProvider>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <CoreRuntimeContext.Provider value={runtimeValue}>
        <ThemeProvider
          initialPaletteId={initialPaletteId}
          initialMode={initialMode}
        >
          <BottomChromeInsetProvider>
            <NativeAppearanceSyncBridge />
            {isLiveMode ? (
              <ThemeControllerBridge
                bridgeRef={themeBridgeRef}
                ready={liveReady}
                isForeground={foregroundState === 'foreground'}
              />
            ) : null}
            {isLiveMode && liveReady && liveRuntime?.enableBadgeSync !== false ? (
              <OsBadgeSyncBridge
                pushBridge={pushBridge}
                enabled={liveAuthState.status === 'signed_in'}
              />
            ) : null}
            {content}
            {isLiveMode ? (
              <ForegroundPushBannerHost
                pushBridge={pushBridge}
                tapRouter={liveTapRouter}
                pushManager={livePushManager}
                enabled={liveAuthState.status === 'signed_in' && !appLockOverlayActive}
              />
            ) : null}
            <ToastHost />
          </BottomChromeInsetProvider>
        </ThemeProvider>
      </CoreRuntimeContext.Provider>
    </QueryClientProvider>
  );
}

export function useCoreRuntime(): CoreRuntimeContextValue {
  const ctx = useContext(CoreRuntimeContext);
  if (!ctx) {
    throw new Error('useCoreRuntime must be used within RootProviders');
  }
  return ctx;
}

export function useOptionalCoreRuntime(): CoreRuntimeContextValue | null {
  return useContext(CoreRuntimeContext);
}

export function useAuthSession(): AuthSessionProvider {
  return useCoreRuntime().authSession;
}

export function useOutpostApiClient(): OutpostApiClient | null {
  return useCoreRuntime().apiClient;
}

export function useTerminalWipe(): TerminalWipeCoordinator {
  return useCoreRuntime().terminalWipe;
}

export function useForegroundLifecycle(): ForegroundLifecycleContextValue {
  return useCoreRuntime().foregroundLifecycle;
}

export function useForegroundEffect(handlers: {
  readonly onForeground?: () => void;
  readonly onBackground?: () => void;
}): void {
  const { subscribe } = useForegroundLifecycle();
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    return subscribe((next) => {
      if (next === 'foreground') {
        handlersRef.current.onForeground?.();
      } else {
        handlersRef.current.onBackground?.();
      }
    });
  }, [subscribe]);
}

export function useInstanceReachability(): InstanceReachabilityState {
  return useCoreRuntime().reachability;
}

/**
 * Renders the shell offline-indicator slot element from RootProviders when mounted,
 * or returns null when AppShell is rendered standalone outside RootProviders.
 *
 * Subscribes to `MobileRuntimeContext`'s `queueEngine` stuck count so `AppShell`
 * omits `shell-offline-indicator-slot` (and keeps `hasTopBanner = false`) when
 * online & healthy, while reactively waking up the moment any item enters
 * `conflict`, `failed`, or `waiting_user`.
 */
export function useOfflineIndicatorSlot(): React.ReactNode {
  const runtime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queueEngine = mobileRuntime?.queueEngine ?? null;

  const subscribe = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getStuckCount = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot().counts.stuck : 0),
    [queueEngine],
  );
  useSyncExternalStore(subscribe, getStuckCount, getStuckCount);

  if (!runtime) {
    return null;
  }
  return runtime.renderOfflineIndicator(runtime.reachability);
}
