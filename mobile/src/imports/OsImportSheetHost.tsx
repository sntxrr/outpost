import { isAPIError, newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { WritableCalendarPicker } from '../calendar-primitives/WritableCalendarPicker';
import type { CalendarResource } from '../calendar-primitives/types';
import { WritableAddressBookPicker } from '../contacts-primitives/WritableAddressBookPicker';
import { useOptionalMobileRuntime } from '../core/mobile-runtime-context';
import { useOptionalCoreRuntime } from '../core/root-providers';
import { useAppLockOverlayActive } from '../security/app-lock-overlay-context';
import {
  AsyncImportSheet,
  type AsyncImportJobSnapshot,
  type AsyncImportPreviewStatus,
} from '../surfaces/AsyncImportSheet';
import { showToast, type ToastOptions } from '../surfaces/toast-store';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  commitCalendarIcsImport,
  commitContactsVcfImport,
  deriveCalendarFeedDefaultName,
  fetchAsyncImportJob,
  previewCalendarIcsImport,
  previewContactsVcfImport,
  subscribeCalendarFeed,
  testCalendarFeedUrl,
  type CalendarImportPreview,
  type ContactImportPreview,
  type ImportDuplicatePolicy,
} from './import-api';
import {
  consumeImportRequest,
  useImportSheetLauncher,
  type ImportLaunchRequest,
  type ImportSheetRequest,
} from './import-bus';
import type { DurableIntakeStore } from './intake-storage';

const DUPLICATE_POLICY_OPTIONS: readonly {
  readonly value: ImportDuplicatePolicy;
  readonly label: string;
}[] = [
  { value: 'skip', label: 'Skip existing' },
  { value: 'update', label: 'Update existing' },
  { value: 'duplicate', label: 'Import as duplicates' },
];

function plural(n: number, singular: string, pluralWord = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

function formatCalendarSuccess(job: AsyncImportJobSnapshot): string {
  const raw = job.progress;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const p = raw as Record<string, unknown>;
    const created = typeof p.created === 'number' ? p.created : 0;
    const updated = typeof p.updated === 'number' ? p.updated : 0;
    const skipped = typeof p.skipped === 'number' ? p.skipped : 0;
    return `${created} imported, ${updated} updated, ${skipped} skipped.`;
  }
  return 'Calendar import complete.';
}

function formatContactsSuccess(job: AsyncImportJobSnapshot): string {
  const raw = job.progress;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const p = raw as Record<string, unknown>;
    const imported =
      (typeof p.created === 'number' ? p.created : 0) +
      (typeof p.updated === 'number' ? p.updated : 0);
    const skipped =
      (typeof p.skipped === 'number' ? p.skipped : 0) +
      (typeof p.malformed === 'number' ? p.malformed : 0);
    return `${imported} imported, ${skipped} skipped.`;
  }
  return 'Contacts import complete.';
}

function extractErrMessage(error: unknown, fallback: string): string {
  if (isAPIError(error)) {
    return error.problem?.detail || error.message || fallback;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

export interface OsImportSheetHostProps {
  /** Optional explicit API client override (defaults to `CoreRuntimeContext.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional explicit durable intake store override (defaults to `MobileRuntimeContext.intakeStore`). */
  readonly intakeStore?: DurableIntakeStore | null;
  /** Optional poll interval override for tests. */
  readonly pollIntervalMs?: number;
  /** Optional toast callback override for tests. */
  readonly announceToast?: (toast: ToastOptions) => void;
}

/**
 * AppShell-mounted host rendering ONE shared `AsyncImportSheet` across all three
 * OS import/subscription flows (#1240):
 * - **Import to Calendar** (`.ics` reusing `WritableCalendarPicker`)
 * - **Import to Contacts** (`.vcf` using `WritableAddressBookPicker`)
 * - **Subscribe to Calendar** (`webcal://` / `webcals://` via `calendar-feed/test` & `calendar-feed`)
 *
 * Also recovers copied-in `.ics` / `.vcf` intake files left on disk after an OS kill
 * behind App Lock, and recovers active `202 Accepted` import jobs after app restart.
 */
export function OsImportSheetHost({
  apiClient: explicitApiClient,
  intakeStore: explicitIntakeStore,
  pollIntervalMs,
  announceToast = showToast,
}: OsImportSheetHostProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const appLockOverlayActive = useAppLockOverlayActive();
  const queryClient = useContext(QueryClientContext);
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const intakeStore =
    explicitIntakeStore !== undefined
      ? explicitIntakeStore
      : (mobileRuntime?.intakeStore ?? null);
  const authState = coreRuntime?.authSession.state;
  const instanceUrl = authState?.status === 'signed_in' ? authState.instanceUrl : null;
  const userId = mobileRuntime?.userProfile?.id ?? null;
  const isOffline = coreRuntime?.reachability.status === 'offline';

  const [activeRequest, setActiveRequest] = useState<ImportSheetRequest | null>(null);
  const [previewToken, setPreviewToken] = useState(0);

  // `.ics` Calendar import form state
  const [calendarMode, setCalendarMode] = useState<'existing' | 'new'>('existing');
  const [selectedCalendarId, setSelectedCalendarId] = useState<string | null>(null);
  const [selectedCalendar, setSelectedCalendar] = useState<CalendarResource | null>(null);
  const [newCalendarName, setNewCalendarName] = useState('');

  // `.vcf` Contacts import form state
  const [addressBookMode, setAddressBookMode] = useState<'existing' | 'new'>('existing');
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const [newBookName, setNewBookName] = useState('');

  // Shared duplicate policy (`.ics` & `.vcf`)
  const [duplicatePolicy, setDuplicatePolicy] = useState<ImportDuplicatePolicy>('skip');

  // `webcal://` Subscribe to Calendar form state
  const [feedName, setFeedName] = useState('');

  const [fileLoadState, setFileLoadState] = useState<{
    readonly forKey: string;
    readonly text: string | null;
    readonly error: string | null;
  }>({ forKey: '', text: null, error: null });

  const [previewResultState, setPreviewResultState] = useState<{
    readonly forKey: string;
    readonly status: 'ready' | 'error';
    readonly error: string | null;
    readonly calendarPreview: CalendarImportPreview | null;
    readonly contactsPreview: ContactImportPreview | null;
    readonly feedEventCount: number | null;
  }>({
    forKey: '',
    status: 'ready',
    error: null,
    calendarPreview: null,
    contactsPreview: null,
    feedEventCount: null,
  });

  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const recoveredOnceRef = useRef(false);

  const resetFormState = useCallback((req: ImportSheetRequest) => {
    setCalendarMode('existing');
    setSelectedCalendarId(null);
    setSelectedCalendar(null);
    setNewCalendarName('');
    setAddressBookMode('existing');
    setSelectedBookId(null);
    setNewBookName('');
    setDuplicatePolicy('skip');
    setFeedName(
      req.kind === 'webcal'
        ? req.initialName ?? deriveCalendarFeedDefaultName(req.url)
        : '',
    );
    idempotencyRef.current = null;
    activeJobIdRef.current = req.initialJobId ?? null;
    setPreviewToken((n) => n + 1);
  }, []);

  const handleLaunch = useCallback(
    (launch: ImportLaunchRequest) => {
      consumeImportRequest(launch.seq);
      resetFormState(launch.request);
      setActiveRequest(launch.request);
    },
    [resetFormState],
  );

  useImportSheetLauncher(handleLaunch, !appLockOverlayActive);

  // Recover any durable staged intake file (survived OS kill while App Lock was active)
  // or any in-flight `202 Accepted` import job (survived app close) once signed in AND unlocked.
  useEffect(() => {
    if (
      appLockOverlayActive ||
      !intakeStore ||
      !apiClient ||
      activeRequest ||
      recoveredOnceRef.current
    ) {
      return;
    }
    let cancelled = false;

    void (async () => {
      try {
        const activeJobs = await intakeStore.listActiveImportJobs({ instanceUrl, userId });
        if (cancelled) {
          return;
        }
        if (activeJobs.length > 0) {
          recoveredOnceRef.current = true;
          const job = activeJobs[0]!;
          const req: ImportSheetRequest =
            job.kind === 'webcal'
              ? {
                  kind: 'webcal',
                  url: job.url ?? '',
                  initialName: job.label,
                  initialJobId: job.jobId,
                }
              : {
                  kind: job.kind,
                  originalName: job.label,
                  intakeId: job.intakeId,
                  initialJobId: job.jobId,
                };
          resetFormState(req);
          setActiveRequest(req);
          return;
        }

        const pendingFiles = await intakeStore.listPendingIntakeFiles({ instanceUrl, userId });
        if (cancelled) {
          return;
        }
        recoveredOnceRef.current = true;
        if (pendingFiles.length > 0) {
          const next = pendingFiles[0]!;
          const req: ImportSheetRequest = {
            kind: next.kind,
            intakeId: next.id,
            filePath: next.filePath,
            originalName: next.originalName,
          };
          resetFormState(req);
          setActiveRequest(req);
        }
      } catch {
        // Ignore non-fatal recovery errors.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    appLockOverlayActive,
    intakeStore,
    apiClient,
    activeRequest,
    instanceUrl,
    userId,
    resetFormState,
  ]);

  const fileLoadKey =
    activeRequest &&
    activeRequest.kind !== 'webcal' &&
    !activeRequest.initialJobId &&
    activeRequest.content === undefined &&
    activeRequest.filePath
      ? `${activeRequest.filePath}|${previewToken}`
      : '';

  // Load file text from durable intake storage when `content` wasn't passed inline.
  useEffect(() => {
    if (!fileLoadKey || !activeRequest || activeRequest.kind === 'webcal' || !activeRequest.filePath || !intakeStore) {
      return;
    }
    let cancelled = false;

    void intakeStore
      .readStagedContent({ filePath: activeRequest.filePath })
      .then((text) => {
        if (cancelled) return;
        if (!text) {
          setFileLoadState({
            forKey: fileLoadKey,
            text: null,
            error: 'The selected import file is empty or no longer available.',
          });
          return;
        }
        setFileLoadState({ forKey: fileLoadKey, text, error: null });
      })
      .catch((error) => {
        if (cancelled) return;
        setFileLoadState({
          forKey: fileLoadKey,
          text: null,
          error: extractErrMessage(error, 'Could not read the import file.'),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [fileLoadKey, activeRequest, intakeStore]);

  const loadedText: string | null = !activeRequest || activeRequest.kind === 'webcal'
    ? null
    : activeRequest.content !== undefined
      ? activeRequest.content
      : fileLoadKey && fileLoadState.forKey === fileLoadKey
        ? fileLoadState.text
        : null;

  const fileLoadError: string | null =
    !activeRequest || activeRequest.kind === 'webcal' || activeRequest.initialJobId
      ? null
      : activeRequest.content !== undefined
        ? null
        : !activeRequest.filePath || !intakeStore
          ? 'Could not read the import file.'
          : fileLoadState.forKey === fileLoadKey
            ? fileLoadState.error
            : null;

  const previewRequestSpec = useMemo(() => {
    if (!activeRequest || !apiClient || activeRequest.initialJobId) {
      return null;
    }
    if (activeRequest.kind === 'webcal') {
      return {
        kind: 'webcal' as const,
        key: `webcal|${activeRequest.url}|${previewToken}`,
        url: activeRequest.url,
      };
    }
    if (!loadedText) {
      return null;
    }
    if (activeRequest.kind === 'ics') {
      const targetBody =
        calendarMode === 'new'
          ? newCalendarName.trim()
            ? { new_calendar_name: newCalendarName.trim(), icalendar: loadedText }
            : null
          : selectedCalendarId
            ? { calendar_id: selectedCalendarId, icalendar: loadedText }
            : null;
      if (!targetBody) {
        return null;
      }
      return {
        kind: 'ics' as const,
        key: `ics|${calendarMode}|${selectedCalendarId ?? ''}|${newCalendarName.trim()}|${previewToken}`,
        body: targetBody,
      };
    }
    const targetBody =
      addressBookMode === 'new'
        ? newBookName.trim()
          ? { new_address_book_name: newBookName.trim(), vcard: loadedText }
          : null
        : selectedBookId
          ? { address_book_id: selectedBookId, vcard: loadedText }
          : null;
    if (!targetBody) {
      return null;
    }
    return {
      kind: 'vcf' as const,
      key: `vcf|${addressBookMode}|${selectedBookId ?? ''}|${newBookName.trim()}|${previewToken}`,
      body: targetBody,
    };
  }, [
    activeRequest,
    apiClient,
    loadedText,
    calendarMode,
    selectedCalendarId,
    newCalendarName,
    addressBookMode,
    selectedBookId,
    newBookName,
    previewToken,
  ]);

  // Run preview/test endpoint whenever source + destination are ready.
  useEffect(() => {
    if (!previewRequestSpec || !apiClient) {
      return;
    }
    const controller = new AbortController();
    const specKey = previewRequestSpec.key;

    if (previewRequestSpec.kind === 'webcal') {
      void testCalendarFeedUrl(apiClient, previewRequestSpec.url, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setPreviewResultState({
            forKey: specKey,
            status: 'ready',
            error: null,
            calendarPreview: null,
            contactsPreview: null,
            feedEventCount: res.events,
          });
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setPreviewResultState({
            forKey: specKey,
            status: 'error',
            error: extractErrMessage(error, 'Could not reach this calendar feed.'),
            calendarPreview: null,
            contactsPreview: null,
            feedEventCount: null,
          });
        });
      return () => controller.abort();
    }

    if (previewRequestSpec.kind === 'ics') {
      void previewCalendarIcsImport(apiClient, previewRequestSpec.body, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setPreviewResultState({
            forKey: specKey,
            status: 'ready',
            error: null,
            calendarPreview: res,
            contactsPreview: null,
            feedEventCount: null,
          });
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setPreviewResultState({
            forKey: specKey,
            status: 'error',
            error: extractErrMessage(error, 'Could not inspect this iCalendar file.'),
            calendarPreview: null,
            contactsPreview: null,
            feedEventCount: null,
          });
        });
      return () => controller.abort();
    }

    void previewContactsVcfImport(apiClient, previewRequestSpec.body, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setPreviewResultState({
          forKey: specKey,
          status: 'ready',
          error: null,
          calendarPreview: null,
          contactsPreview: res,
          feedEventCount: null,
        });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setPreviewResultState({
          forKey: specKey,
          status: 'error',
          error: extractErrMessage(error, 'Could not inspect this vCard file.'),
          calendarPreview: null,
          contactsPreview: null,
          feedEventCount: null,
        });
      });
    return () => controller.abort();
  }, [previewRequestSpec, apiClient]);

  const previewResultMatches = Boolean(
    previewRequestSpec && previewResultState.forKey === previewRequestSpec.key,
  );
  const calendarPreview = previewResultMatches ? previewResultState.calendarPreview : null;
  const contactsPreview = previewResultMatches ? previewResultState.contactsPreview : null;
  const feedEventCount = previewResultMatches ? previewResultState.feedEventCount : null;

  const previewStatus: AsyncImportPreviewStatus = !activeRequest
    ? 'idle'
    : activeRequest.initialJobId
      ? 'ready'
      : fileLoadError
        ? 'error'
        : !previewRequestSpec
          ? activeRequest.kind === 'webcal' ||
            (activeRequest.kind === 'ics' && calendarMode === 'new' && !newCalendarName.trim()) ||
            (activeRequest.kind === 'vcf' && addressBookMode === 'new' && !newBookName.trim())
            ? 'idle'
            : 'loading'
          : previewResultMatches
            ? previewResultState.status
            : 'loading';

  const previewError: string | null = fileLoadError
    ? fileLoadError
    : previewResultMatches
      ? previewResultState.error
      : null;

  const handleSubmit = useCallback(async () => {
    if (!activeRequest || !apiClient) {
      throw new Error('Sign in to Outpost first.');
    }

    const getIdempotencyKey = (payload: unknown): string => {
      const signature = JSON.stringify(payload);
      if (idempotencyRef.current?.signature !== signature) {
        idempotencyRef.current = { signature, key: newIdempotencyKey() };
      }
      return idempotencyRef.current.key;
    };

    if (activeRequest.kind === 'webcal') {
      const trimmedName = feedName.trim();
      if (!trimmedName) {
        throw new Error('Enter a calendar name.');
      }
      const body = { name: trimmedName, url: activeRequest.url };
      const accepted = await subscribeCalendarFeed(apiClient, body, getIdempotencyKey(body));
      return { jobId: accepted.job_id };
    }

    if (!loadedText) {
      throw new Error('Import file contents are not loaded.');
    }

    if (activeRequest.kind === 'ics') {
      const target =
        calendarMode === 'new'
          ? { new_calendar_name: newCalendarName.trim() }
          : { calendar_id: selectedCalendarId ?? undefined };
      const expectedEtags =
        duplicatePolicy === 'update'
          ? Object.fromEntries(
              (calendarPreview?.collisions ?? []).map((c) => [c.uid, c.etag]),
            )
          : undefined;
      const body = {
        ...target,
        icalendar: loadedText,
        duplicate_policy: duplicatePolicy,
        ...(expectedEtags ? { expected_etags: expectedEtags } : {}),
      };
      const accepted = await commitCalendarIcsImport(apiClient, body, getIdempotencyKey(body));
      return { jobId: accepted.job_id };
    }

    // `.vcf` Contacts import
    const target =
      addressBookMode === 'new'
        ? { new_address_book_name: newBookName.trim() }
        : { address_book_id: selectedBookId ?? undefined };
    const body = {
      ...target,
      vcard: loadedText,
      duplicate_policy: duplicatePolicy,
    };
    const accepted = await commitContactsVcfImport(apiClient, body, getIdempotencyKey(body));
    return { jobId: accepted.job_id };
  }, [
    activeRequest,
    apiClient,
    feedName,
    loadedText,
    calendarMode,
    newCalendarName,
    selectedCalendarId,
    duplicatePolicy,
    calendarPreview,
    addressBookMode,
    newBookName,
    selectedBookId,
  ]);

  const handlePollJob = useCallback(
    async (jobId: string, signal?: AbortSignal) => {
      if (!apiClient) {
        throw new Error('Sign in to Outpost first.');
      }
      return fetchAsyncImportJob(apiClient, jobId, signal);
    },
    [apiClient],
  );

  const handleJobStarted = useCallback(
    async (jobId: string) => {
      activeJobIdRef.current = jobId;
      if (!intakeStore || !activeRequest) {
        return;
      }
      await intakeStore.saveActiveImportJob({
        jobId,
        kind: activeRequest.kind,
        label:
          activeRequest.kind === 'webcal'
            ? feedName.trim() || deriveCalendarFeedDefaultName(activeRequest.url)
            : activeRequest.originalName,
        ...(activeRequest.kind === 'webcal' ? { url: activeRequest.url } : {}),
        ...(activeRequest.kind !== 'webcal' && activeRequest.intakeId
          ? { intakeId: activeRequest.intakeId }
          : {}),
        instanceUrl,
        userId,
        startedAt: new Date().toISOString(),
      });
    },
    [intakeStore, activeRequest, feedName, instanceUrl, userId],
  );

  const cleanupConsumedIntake = useCallback(
    async (jobId: string | null) => {
      if (!intakeStore) {
        return;
      }
      if (jobId) {
        await intakeStore.deleteActiveImportJob(jobId).catch(() => undefined);
      }
      if (activeRequest && activeRequest.kind !== 'webcal' && activeRequest.intakeId) {
        await intakeStore.deleteStagedRecord(activeRequest.intakeId).catch(() => undefined);
      }
    },
    [intakeStore, activeRequest],
  );

  const handleJobSucceeded = useCallback(
    async (job: AsyncImportJobSnapshot) => {
      await cleanupConsumedIntake(job.id);
      if (queryClient && activeRequest) {
        if (activeRequest.kind === 'vcf') {
          await queryClient.invalidateQueries({ queryKey: ['contacts'] });
        } else {
          await queryClient.invalidateQueries({ queryKey: ['calendar'] });
        }
      }
      if (mobileRuntime?.syncEngine) {
        mobileRuntime.syncEngine.triggerSyncNow();
      }
    },
    [cleanupConsumedIntake, queryClient, activeRequest, mobileRuntime],
  );

  const handleJobFailed = useCallback(
    async (job: AsyncImportJobSnapshot) => {
      if (intakeStore) {
        await intakeStore.deleteActiveImportJob(job.id).catch(() => undefined);
      }
      idempotencyRef.current = null;
    },
    [intakeStore],
  );

  const handleCommitError = useCallback((error: unknown) => {
    if (isAPIError(error) && (error.status === 412 || error.status === 428)) {
      idempotencyRef.current = null;
      setPreviewToken((n) => n + 1);
      return {
        message: 'A matching event changed. Preview refreshed — please try again.',
        resetToForm: true,
      };
    }
    return null;
  }, []);

  const handleDismiss = useCallback(() => {
    const req = activeRequest;
    setActiveRequest(null);
    if (req && req.kind !== 'webcal' && req.intakeId && !activeJobIdRef.current) {
      void intakeStore?.deleteStagedRecord(req.intakeId).catch(() => undefined);
    }
  }, [activeRequest, intakeStore]);

  const title = useMemo(() => {
    if (!activeRequest) return '';
    if (activeRequest.kind === 'ics') return 'Import to Calendar';
    if (activeRequest.kind === 'vcf') return 'Import to Contacts';
    return 'Subscribe to Calendar';
  }, [activeRequest]);

  const subtitle = useMemo(() => {
    if (!activeRequest) return null;
    return activeRequest.kind === 'webcal' ? activeRequest.url : activeRequest.originalName;
  }, [activeRequest]);

  const primaryActionLabel = useMemo(() => {
    if (!activeRequest) return 'Import';
    if (activeRequest.kind === 'ics') return 'Import events';
    if (activeRequest.kind === 'vcf') return 'Import contacts';
    return 'Subscribe';
  }, [activeRequest]);

  const previewSummary = useMemo(() => {
    if (!activeRequest || previewStatus !== 'ready') return null;
    if (activeRequest.kind === 'webcal' && feedEventCount !== null) {
      return `Feed reachable · ${plural(feedEventCount, 'event')}`;
    }
    if (activeRequest.kind === 'ics' && calendarPreview) {
      const parts = [
        plural(calendarPreview.events, 'event'),
        plural(calendarPreview.components, 'component'),
      ];
      const collisionCount = calendarPreview.collisions?.length ?? 0;
      if (collisionCount > 0) {
        parts.push(plural(collisionCount, 'matching UID'));
      }
      return parts.join(' · ');
    }
    if (activeRequest.kind === 'vcf' && contactsPreview) {
      const parts = [plural(contactsPreview.contacts, 'Contact')];
      if (contactsPreview.groups > 0) {
        parts.push(plural(contactsPreview.groups, 'Group'));
      }
      if (contactsPreview.collisions > 0) {
        parts.push(plural(contactsPreview.collisions, 'matching UID'));
      }
      if (contactsPreview.malformed > 0) {
        parts.push(`${contactsPreview.malformed} unreadable`);
      }
      return parts.join(' · ');
    }
    return null;
  }, [activeRequest, previewStatus, feedEventCount, calendarPreview, contactsPreview]);

  const previewDetails = useMemo(() => {
    if (!activeRequest || previewStatus !== 'ready') return undefined;
    if (activeRequest.kind === 'ics' && calendarPreview?.warnings?.length) {
      return calendarPreview.warnings.map(
        (w) => `Entry ${w.entry}${w.uid ? ` · ${w.uid}` : ''} · ${w.message}`,
      );
    }
    if (activeRequest.kind === 'vcf' && contactsPreview?.entries?.length) {
      const lines: string[] = [];
      for (const entry of contactsPreview.entries) {
        for (const warning of entry.warnings ?? []) {
          lines.push(`Entry ${entry.entry}${entry.name ? ` · ${entry.name}` : ''} · ${warning}`);
        }
      }
      return lines.length > 0 ? lines : undefined;
    }
    return undefined;
  }, [activeRequest, previewStatus, calendarPreview, contactsPreview]);

  const canSubmit = useMemo(() => {
    if (!activeRequest || previewStatus !== 'ready') return false;
    if (activeRequest.kind === 'webcal') {
      return feedName.trim().length > 0;
    }
    if (activeRequest.kind === 'ics') {
      const hasDest =
        calendarMode === 'new' ? newCalendarName.trim().length > 0 : Boolean(selectedCalendarId);
      return hasDest && (calendarPreview?.events ?? 0) > 0;
    }
    const hasDest =
      addressBookMode === 'new' ? newBookName.trim().length > 0 : Boolean(selectedBookId);
    return hasDest && ((contactsPreview?.contacts ?? 0) + (contactsPreview?.groups ?? 0)) > 0;
  }, [
    activeRequest,
    previewStatus,
    feedName,
    calendarMode,
    newCalendarName,
    selectedCalendarId,
    calendarPreview,
    addressBookMode,
    newBookName,
    selectedBookId,
    contactsPreview,
  ]);

  const formatSuccessSummary = useCallback(
    (job: AsyncImportJobSnapshot) => {
      if (!activeRequest) return 'Complete.';
      if (activeRequest.kind === 'ics') return formatCalendarSuccess(job);
      if (activeRequest.kind === 'vcf') return formatContactsSuccess(job);
      const label = feedName.trim() || deriveCalendarFeedDefaultName(activeRequest.url);
      return `Subscribed to ${label}.`;
    },
    [activeRequest, feedName],
  );

  const renderDuplicatePolicySelector = () => (
    <View style={{ gap: 6 }}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>
        Duplicate policy
      </Text>
      <View style={styles.policyRow}>
        {DUPLICATE_POLICY_OPTIONS.map((opt) => {
          const selected = duplicatePolicy === opt.value;
          return (
            <Pressable
              key={opt.value}
              testID={`os-import-policy-${opt.value}`}
              accessibilityRole="radio"
              accessibilityLabel={opt.label}
              accessibilityState={{ selected }}
              onPress={() => {
                setDuplicatePolicy(opt.value);
                idempotencyRef.current = null;
              }}
              style={[
                styles.policyChip,
                {
                  borderRadius: radii.pill,
                  borderColor: selected ? colors.selectionBorder : colors.borderStrong,
                  backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                },
              ]}
            >
              <Text
                style={[
                  typography.caption,
                  {
                    color: selected ? colors.accentText : colors.textPrimary,
                    fontWeight: selected ? '600' : '400',
                  },
                ]}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  const renderForm = () => {
    if (!activeRequest) return null;

    if (activeRequest.kind === 'webcal') {
      return (
        <View style={{ gap: spacing.sm }}>
          <View style={{ gap: 4 }}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              Calendar name
            </Text>
            <TextInput
              testID="os-import-feed-name"
              value={feedName}
              onChangeText={(text) => {
                setFeedName(text);
                idempotencyRef.current = null;
              }}
              placeholder="Calendar name"
              placeholderTextColor={colors.textMuted}
              maxLength={128}
              style={[
                styles.input,
                typography.body,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: radii.sm,
                },
              ]}
            />
          </View>
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            Outpost keeps a read-only copy of this feed up to date.
          </Text>
        </View>
      );
    }

    if (activeRequest.kind === 'ics') {
      return (
        <View style={{ gap: spacing.md }}>
          <View style={styles.policyRow}>
            {(
              [
                ['existing', 'Existing calendar'],
                ['new', 'New local calendar'],
              ] as const
            ).map(([modeKey, modeLabel]) => {
              const selected = calendarMode === modeKey;
              return (
                <Pressable
                  key={modeKey}
                  testID={`os-import-calendar-mode-${modeKey}`}
                  accessibilityRole="radio"
                  accessibilityLabel={modeLabel}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setCalendarMode(modeKey);
                    idempotencyRef.current = null;
                  }}
                  style={[
                    styles.policyChip,
                    {
                      borderRadius: radii.pill,
                      borderColor: selected ? colors.selectionBorder : colors.borderStrong,
                      backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: selected ? colors.accentText : colors.textPrimary,
                        fontWeight: selected ? '600' : '400',
                      },
                    ]}
                  >
                    {modeLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {calendarMode === 'existing' ? (
            <WritableCalendarPicker
              testID="os-import-calendar-picker"
              scope="all"
              label="Destination calendar"
              apiClient={apiClient}
              value={selectedCalendarId}
              autoSelectDefault
              persistChoice={false}
              onChange={(calId, cal) => {
                setSelectedCalendarId(calId);
                setSelectedCalendar(cal);
                idempotencyRef.current = null;
              }}
            />
          ) : (
            <View style={{ gap: 4 }}>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                New calendar name
              </Text>
              <TextInput
                testID="os-import-new-calendar-name"
                value={newCalendarName}
                onChangeText={(text) => {
                  setNewCalendarName(text);
                  idempotencyRef.current = null;
                }}
                placeholder="Calendar name"
                placeholderTextColor={colors.textMuted}
                maxLength={128}
                style={[
                  styles.input,
                  typography.body,
                  {
                    color: colors.textPrimary,
                    backgroundColor: colors.bgElevated,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              />
            </View>
          )}

          {calendarMode === 'existing' && selectedCalendar?.sync_connection_id ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              This Calendar syncs with a provider account. Imported events will sync there too.
            </Text>
          ) : null}

          {renderDuplicatePolicySelector()}
        </View>
      );
    }

    // `.vcf` Contacts import form using shared `WritableAddressBookPicker`
    return (
      <View style={{ gap: spacing.md }}>
        <WritableAddressBookPicker
          testID="os-import-address-book-picker"
          label="Destination Address Book"
          apiClient={apiClient}
          value={addressBookMode === 'existing' ? selectedBookId : null}
          createNewOption={{ label: 'Create new Address Book' }}
          createNewSelected={addressBookMode === 'new'}
          autoSelectDefault={addressBookMode === 'existing'}
          onChange={(bookId) => {
            setAddressBookMode('existing');
            setSelectedBookId(bookId);
            idempotencyRef.current = null;
          }}
          onSelectCreateNew={() => {
            setAddressBookMode('new');
            setSelectedBookId(null);
            idempotencyRef.current = null;
          }}
        />

        {addressBookMode === 'new' ? (
          <View style={{ gap: 4 }}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              New Address Book name
            </Text>
            <TextInput
              testID="os-import-new-book-name"
              value={newBookName}
              onChangeText={(text) => {
                setNewBookName(text);
                idempotencyRef.current = null;
              }}
              placeholder="Address Book name"
              placeholderTextColor={colors.textMuted}
              maxLength={128}
              style={[
                styles.input,
                typography.body,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: radii.sm,
                },
              ]}
            />
          </View>
        ) : null}

        {renderDuplicatePolicySelector()}
      </View>
    );
  };

  if (!activeRequest) {
    return null;
  }

  return (
    <AsyncImportSheet
      visible
      testID="os-import-sheet"
      title={title}
      subtitle={subtitle}
      primaryActionLabel={primaryActionLabel}
      canSubmit={canSubmit}
      isOffline={isOffline}
      previewStatus={previewStatus}
      previewLoadingMessage={
        activeRequest.kind === 'webcal'
          ? 'Testing calendar feed…'
          : 'Inspecting import file…'
      }
      previewError={previewError}
      onRetryPreview={() => setPreviewToken((n) => n + 1)}
      previewSummary={previewSummary}
      previewDetails={previewDetails}
      renderForm={renderForm}
      initialJobId={activeRequest.initialJobId ?? null}
      pollIntervalMs={pollIntervalMs}
      onSubmit={handleSubmit}
      pollJob={handlePollJob}
      onJobStarted={handleJobStarted}
      onJobSucceeded={handleJobSucceeded}
      onJobFailed={handleJobFailed}
      onCommitError={handleCommitError}
      formatSuccessSummary={formatSuccessSummary}
      announceToast={announceToast}
      onDismiss={handleDismiss}
    />
  );
}

const styles = StyleSheet.create({
  input: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  policyRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  policyChip: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 36,
    justifyContent: 'center',
  },
});
