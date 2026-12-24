import React, { createContext, useContext } from 'react';

import type {
  AuthSignOutController,
  OutpostAuthStore,
  PreFirstPaintAppearanceStore,
} from '../auth';
import type { FilesProviderController } from '../files-provider';
import type { DurableIntakeStore } from '../imports/intake-storage';
import type { ExternalIntentCoordinator } from '../navigation/external-intent-coordinator';
import type {
  LocalRemindersControllerHandle,
  NotificationTapRouter,
  PushManager,
} from '../notifications';
import type {
  PendingChangesEngine,
  PendingChangesRegistry,
  WaitingMailReminderController,
} from '../queue';
import type {
  AutomaticFileCache,
  DurableDriveStagingStore,
  DurableMailStagingStore,
  DurableNotesStagingStore,
  DurableWave2StagingStore,
  MobileStorage,
  OfflineNotesHydrator,
} from '../storage';
import type { DriveTransferManager } from '../screens/drive/drive-transfer-manager';
import type { AppLockController } from '../security/app-lock';
import type {
  DriveFolderSnapshotPublisher,
  ShareHandoffIngestor,
} from '../share-handoff';
import type { MobileSyncEngine } from '../sync';
import type { HostHttpScheduler } from './http';

export type StartupStorageErrorStage = 'boot' | 'open_storage' | 'session_start';

export interface StartupStorageError {
  readonly message: string;
  readonly code?: string;
  readonly stage: StartupStorageErrorStage;
  readonly occurredAt: string;
  readonly attemptCount: number;
}

export interface MobileUserProfile {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly displayName: string;
  readonly isAdmin: boolean;
  readonly photoEtag?: string | null;
  /** Locally cached data URI for offline / cold-start avatar rendering. */
  readonly photoDataUri?: string | null;
}

export interface MobileRuntimeContextValue {
  readonly ready: boolean;
  readonly credentialsTemporarilyUnavailable: boolean;
  readonly authStore: OutpostAuthStore | null;
  readonly signOutController: AuthSignOutController | null;
  /**
   * Authenticated, refresh-capable, scheduler-backed foreground `fetch`
   * (`createRuntimeApiFetch`) shared by API calls and `AuthorizedImage`.
   */
  readonly apiFetch?: typeof fetch | null;
  /** Shared per-host HTTP concurrency limiter (`#1204`). */
  readonly httpScheduler?: HostHttpScheduler | null;
  readonly storage: MobileStorage | null;
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly notesHydrator?: OfflineNotesHydrator | null;
  readonly driveTransferManager?: DriveTransferManager | null;
  readonly mailStagingStore?: DurableMailStagingStore | null;
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly driveStagingStore?: DurableDriveStagingStore | null;
  readonly syncEngine: MobileSyncEngine | null;
  readonly queueEngine: PendingChangesEngine | null;
  readonly queueRegistry: PendingChangesRegistry | null;
  readonly waitingMailReminder?: WaitingMailReminderController | null;
  readonly pushManager?: PushManager | null;
  readonly tapRouter?: NotificationTapRouter | null;
  readonly externalIntentCoordinator?: ExternalIntentCoordinator | null;
  readonly intakeStore?: DurableIntakeStore | null;
  readonly driveFolderSnapshotPublisher?: DriveFolderSnapshotPublisher | null;
  readonly shareHandoffIngestor?: ShareHandoffIngestor | null;
  readonly filesProvider?: FilesProviderController | null;
  readonly appLock?: AppLockController | null;
  readonly localReminders?: LocalRemindersControllerHandle | null;
  readonly appearanceCache: PreFirstPaintAppearanceStore | null;
  readonly userProfile: MobileUserProfile | null;
  readonly refreshUserProfile: () => Promise<boolean>;
  readonly retryCredentialUnlock: () => Promise<void>;
  /** Active signed-in startup/storage failure (null once local storage opens cleanly). */
  readonly startupStorageError?: StartupStorageError | null;
  /** Recorded startup/storage failures for the current session, surfaced in Dev Diagnostics. */
  readonly startupStorageErrors?: readonly StartupStorageError[];
  /** True while a manual Retry of signed-in storage startup is in progress. */
  readonly retryingStartupStorage?: boolean;
  /** Retries opening local storage and starting the signed-in session (#1308). */
  readonly retryStartupStorage?: () => void;
}

const MobileRuntimeContext = createContext<MobileRuntimeContextValue | null>(null);

export interface MobileRuntimeProviderProps {
  readonly value: MobileRuntimeContextValue;
  readonly children: React.ReactNode;
}

export function MobileRuntimeProvider({ value, children }: MobileRuntimeProviderProps) {
  return (
    <MobileRuntimeContext.Provider value={value}>
      {children}
    </MobileRuntimeContext.Provider>
  );
}

export function useOptionalMobileRuntime(): MobileRuntimeContextValue | null {
  return useContext(MobileRuntimeContext);
}

export function useMobileRuntime(): MobileRuntimeContextValue {
  const ctx = useContext(MobileRuntimeContext);
  if (!ctx) {
    throw new Error('useMobileRuntime must be used within MobileRuntimeProvider');
  }
  return ctx;
}
