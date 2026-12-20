import { QueryClientContext } from '@tanstack/react-query';
import { CalendarClock, Link2Off, Mail, ShieldAlert, Trash2, X } from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  type ForegroundAppState,
} from '../core';
import type { PendingChangeRecord } from '../storage/durable-db';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '../surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  CALENDAR_PENDING_ACTIONS,
  CALENDAR_QUEUE_ERROR_CODES,
  confirmForegroundAttendeeNotification,
  confirmSaveWithoutNotifyingAttendees,
} from './calendar-replay-rules';
import type { PendingChangesEngine } from './engine';
import { confirmNoteDeleteRevokesShares, isHeldNoteDeleteShareItem } from './notes-replay-rules';
import type { PendingChangesSnapshot } from './types';

const ATTENDEE_NOTIFY_ACTIONS: ReadonlySet<string> = new Set([
  CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
  CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
  CALENDAR_PENDING_ACTIONS.EVENT_DELETE,
]);

const EMPTY_SNAPSHOT: PendingChangesSnapshot = {
  engineState: 'idle',
  items: [],
  counts: {
    total: 0,
    pending: 0,
    inFlight: 0,
    waitingRetry: 0,
    failed: 0,
    conflict: 0,
    waitingUser: 0,
    stuck: 0,
  },
  inFlightCount: 0,
  nextRetryAt: null,
  lastDrainAt: null,
  appTooOldDetails: null,
};

/**
 * Returns `true` when a `Pending Changes` record is a held offline Calendar
 * create/edit/delete awaiting explicit foreground confirmation before emailing
 * external attendees (ADR-0036 / #1113).
 */
export function isHeldAttendeeNotifyCalendarItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.lastErrorCode ===
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION &&
    ATTENDEE_NOTIFY_ACTIONS.has(record.action)
  );
}

/**
 * Returns `true` when the held Calendar mutation belongs to a synced external
 * calendar (`isSyncedCalendar: true`), where remote providers notify guests
 * automatically on save so "Save without emailing" is strictly disallowed.
 */
export function isSyncedCalendarPendingItem(record: PendingChangeRecord): boolean {
  const payload = record.payload as Record<string, unknown> | null | undefined;
  return Boolean(payload && payload.isSyncedCalendar === true);
}

export function listHeldAttendeeNotifyCalendarItems(
  snapshot: PendingChangesSnapshot,
): PendingChangeRecord[] {
  return snapshot.items.filter(isHeldAttendeeNotifyCalendarItem);
}

/**
 * Held changes that need a foreground decision as soon as the app is online: Calendar
 * edits that would email external guests, and Note deletes that would break an active
 * Share Link.
 */
export function isHeldForegroundPromptItem(record: PendingChangeRecord): boolean {
  return isHeldAttendeeNotifyCalendarItem(record) || isHeldNoteDeleteShareItem(record);
}

export function listHeldForegroundPromptItems(
  snapshot: PendingChangesSnapshot,
): PendingChangeRecord[] {
  return snapshot.items.filter(isHeldForegroundPromptItem);
}

function heldShareCount(record: PendingChangeRecord): number {
  const payload = record.payload as Record<string, unknown> | null | undefined;
  const observed = payload?.observedActiveShareCount;
  return typeof observed === 'number' && observed > 0 ? observed : 1;
}

function resolveNoteItemTitle(record: PendingChangeRecord): string {
  const label = record.displayLabel?.trim();
  if (label) {
    return label;
  }
  const payload = record.payload as Record<string, unknown> | null | undefined;
  const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
  return title || 'Note';
}

function describeCalendarHeldAction(record: PendingChangeRecord): string {
  switch (record.action) {
    case CALENDAR_PENDING_ACTIONS.EVENT_CREATE:
      return 'New event created offline';
    case CALENDAR_PENDING_ACTIONS.EVENT_DELETE:
      return 'Event deleted offline';
    case CALENDAR_PENDING_ACTIONS.EVENT_PATCH:
    default:
      return 'Event edited offline';
  }
}

function resolveCalendarItemTitle(record: PendingChangeRecord): string {
  const label = record.displayLabel?.trim();
  if (label) {
    return label;
  }
  const payload = record.payload as Record<string, unknown> | null | undefined;
  const eventObj = payload?.event as Record<string, unknown> | undefined;
  const patchObj = payload?.patch as Record<string, unknown> | undefined;
  const summary =
    (typeof eventObj?.summary === 'string' && eventObj.summary.trim()) ||
    (typeof patchObj?.summary === 'string' && patchObj.summary.trim());
  if (summary) {
    return summary;
  }
  return 'Calendar event';
}

export interface PendingCalendarConfirmPromptProps {
  /** Live `PendingChangesEngine` (defaults to `useOptionalMobileRuntime()?.queueEngine`). */
  readonly engine?: PendingChangesEngine | null;
  /** Optional explicit snapshot override (primarily for tests). */
  readonly snapshot?: PendingChangesSnapshot;
  /** Explicit online flag (defaults to `useOptionalCoreRuntime()?.reachability.status === 'online'`). */
  readonly isOnline?: boolean;
  /** Explicit foreground app state (defaults to `useOptionalCoreRuntime()?.foregroundLifecycle.state ?? 'foreground'`). */
  readonly appState?: ForegroundAppState;
  /** Optional external visibility override (e.g. `false` while `SyncIssuesSheet` is already open). */
  readonly visible?: boolean;
  /** Record IDs already dismissed to Sync issues in this session so closing the sheet does not re-loop. */
  readonly dismissedIds?: ReadonlySet<string>;
  /** Called when the user taps **Review** (typically opens `SyncIssuesSheet`). */
  readonly onReview?: (record: PendingChangeRecord) => void;
  /**
   * Called when the user swipes the prompt away (or taps the backdrop / Android Back).
   * The held change stays in Sync issues. Defaults to `onReview`.
   */
  readonly onDismissed?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Send updates** succeeds. */
  readonly onConfirmed?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Save without emailing** succeeds (local calendars only). */
  readonly onSavedWithoutEmail?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Discard** / **Keep note** cancels the queued change. */
  readonly onDiscarded?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Delete anyway** releases a held Note delete. */
  readonly onDeleteConfirmed?: (record: PendingChangeRecord) => void;
  readonly testID?: string;
}

/**
 * Reconnect foreground confirmation prompt (ADR-0036 / #1119):
 *
 * Whenever Outpost is online and in the foreground with a held offline Calendar
 * change that would email external guests (`waiting_user` /
 * `calendar_attendee_notify_requires_foreground_confirmation`), surfaces
 * **"Send updated invitations?"** with explicit **Send updates**, **Review**,
 * **Discard** (cancelling cleanly without emailing), and — strictly for local
 * non-synced calendars — **Save without emailing**.
 *
 * The same prompt asks **"Delete shared note?"** for an offline Note delete that
 * reconnect found would break an active Share Link: **Delete anyway**, **Keep note**
 * (cancels the delete), or **Review**. Presented on the shared `SwipeDismissSheet`.
 */
export function PendingCalendarConfirmPrompt({
  engine: explicitEngine,
  snapshot: explicitSnapshot,
  isOnline: explicitIsOnline,
  appState: explicitAppState,
  visible = true,
  dismissedIds,
  onReview,
  onDismissed,
  onConfirmed,
  onSavedWithoutEmail,
  onDiscarded,
  onDeleteConfirmed,
  testID = 'pending-calendar-confirm-prompt',
}: PendingCalendarConfirmPromptProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const { theme, surface, isPhone } = useTheme();
  const { colors, spacing, radii, typography } = theme;

  const engine =
    explicitEngine !== undefined ? explicitEngine : (mobileRuntime?.queueEngine ?? null);

  const subscribe = useCallback(
    (listener: () => void) => (engine ? engine.subscribe(listener) : () => undefined),
    [engine],
  );
  const getSnapshot = useCallback(
    () => (engine ? engine.getSnapshot() : EMPTY_SNAPSHOT),
    [engine],
  );
  const subscribedSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const snapshot = explicitSnapshot ?? subscribedSnapshot;

  const isOnline =
    explicitIsOnline !== undefined
      ? explicitIsOnline
      : coreRuntime?.reachability.status === 'online';
  const appState: ForegroundAppState =
    explicitAppState ?? coreRuntime?.foregroundLifecycle.state ?? 'foreground';

  const [busyAction, setBusyAction] = useState<
    null | 'send' | 'save_silent' | 'discard' | 'delete_anyway'
  >(null);
  const busyRef = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const heldItems = useMemo(() => {
    const allHeld = listHeldForegroundPromptItems(snapshot);
    if (!dismissedIds || dismissedIds.size === 0) {
      return allHeld;
    }
    return allHeld.filter((item) => !dismissedIds.has(item.id));
  }, [snapshot, dismissedIds]);

  const activeItem = heldItems[0] ?? null;
  const shouldShow =
    visible && isOnline && appState === 'foreground' && activeItem !== null;

  const handleSendUpdates = useCallback(async () => {
    if (!activeItem || !engine || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusyAction('send');
    setErrorMessage(null);
    try {
      await confirmForegroundAttendeeNotification(
        engine,
        activeItem.id,
        () => appState,
      );
      void queryClient?.invalidateQueries({ queryKey: ['calendar'] });
      onConfirmed?.(activeItem);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Unable to send updated invitations.',
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [activeItem, appState, engine, onConfirmed, queryClient]);

  const handleSaveWithoutEmailing = useCallback(async () => {
    if (!activeItem || !engine || busyRef.current) {
      return;
    }
    if (isSyncedCalendarPendingItem(activeItem)) {
      return;
    }
    busyRef.current = true;
    setBusyAction('save_silent');
    setErrorMessage(null);
    try {
      await confirmSaveWithoutNotifyingAttendees(engine, activeItem.id);
      void queryClient?.invalidateQueries({ queryKey: ['calendar'] });
      onSavedWithoutEmail?.(activeItem);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Unable to save without notifying attendees.',
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [activeItem, engine, onSavedWithoutEmail, queryClient]);

  const handleDiscard = useCallback(async () => {
    if (!activeItem || !engine || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusyAction('discard');
    setErrorMessage(null);
    try {
      await engine.discardItem(activeItem.id);
      void queryClient?.invalidateQueries({
        queryKey: activeItem.entityType === 'note' ? ['notes'] : ['calendar'],
      });
      onDiscarded?.(activeItem);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Unable to discard offline change.',
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [activeItem, engine, onDiscarded, queryClient]);

  const handleDeleteAnyway = useCallback(async () => {
    if (!activeItem || !engine || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusyAction('delete_anyway');
    setErrorMessage(null);
    try {
      await confirmNoteDeleteRevokesShares(engine, activeItem.id);
      void queryClient?.invalidateQueries({ queryKey: ['notes'] });
      onDeleteConfirmed?.(activeItem);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Unable to delete this note.');
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [activeItem, engine, onDeleteConfirmed, queryClient]);

  const handleReview = useCallback(() => {
    if (!activeItem || busyRef.current) {
      return;
    }
    setErrorMessage(null);
    onReview?.(activeItem);
  }, [activeItem, onReview]);

  const handleSheetDismiss = useCallback(() => {
    if (!activeItem) {
      return;
    }
    setErrorMessage(null);
    (onDismissed ?? onReview)?.(activeItem);
  }, [activeItem, onDismissed, onReview]);

  if (!shouldShow || !activeItem) {
    return null;
  }

  const isNoteDelete = isHeldNoteDeleteShareItem(activeItem);
  const buttonRadius = !isPhone && surface === 'flat' ? radii.none : radii.sm;
  const sheetTestID = isPhone ? 'calendar-confirm-phone-sheet' : 'calendar-confirm-dialog';
  const sheetStyle = !isPhone && surface === 'inset' ? { backgroundColor: colors.bgSubtle } : undefined;

  if (isNoteDelete) {
    const shareCount = heldShareCount(activeItem);
    const noteTitle = resolveNoteItemTitle(activeItem);
    const noteDeleteCount = heldItems.filter(isHeldNoteDeleteShareItem).length;
    return (
      <SwipeDismissSheet
        visible
        onDismiss={handleSheetDismiss}
        testID={testID}
        sheetTestID={sheetTestID}
        backdropAccessibilityLabel="Decide later"
        tabletMaxWidth={480}
        maxHeightRatio={0.85}
        avoidKeyboard={false}
        sheetStyle={sheetStyle}
      >
        <SwipeDismissSheetScrollView
          bounces={false}
          contentContainerStyle={{
            paddingHorizontal: isPhone ? spacing.md : spacing.xl,
            paddingTop: isPhone ? spacing.xs : spacing.lg,
            paddingBottom: isPhone ? spacing.sm : spacing.md,
            gap: spacing.md,
          }}
        >
          <View style={styles.headerCopy}>
            <Text accessibilityRole="header" style={[typography.heading, { color: colors.textPrimary }]}>
              Delete shared note?
            </Text>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              {`You deleted this note while offline. It has ${
                shareCount === 1 ? 'an active Share Link' : `${shareCount} active Share Links`
              }, so deleting it now stops ${shareCount === 1 ? 'that link' : 'those links'} from working.`}
            </Text>
          </View>

          <View
            testID="note-delete-confirm-item-summary"
            style={[
              styles.summaryBlock,
              {
                backgroundColor: !isPhone && surface === 'inset' ? colors.bgElevated : colors.bgSubtle,
                borderRadius: !isPhone && surface === 'inset' ? radii.md : buttonRadius,
                borderWidth: 1,
                borderColor: colors.borderHairline,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <View style={styles.summaryTitleRow}>
              <Link2Off size={16} color={colors.statusWarn} strokeWidth={2} />
              <Text
                numberOfLines={2}
                style={[typography.bodyMedium, styles.summaryTitle, { color: colors.textPrimary }]}
              >
                {noteTitle}
              </Text>
            </View>
            {noteDeleteCount > 1 ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {`1 of ${noteDeleteCount} held note deletes`}
              </Text>
            ) : null}
          </View>

          {errorMessage ? (
            <View
              testID="calendar-confirm-error"
              accessibilityRole="alert"
              style={[
                styles.errorBox,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.bgSubtle,
                  padding: spacing.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.statusErr }]}>{errorMessage}</Text>
            </View>
          ) : null}

          <View style={[styles.actionsStack, { gap: spacing.sm }]}>
            <Pressable
              testID="note-delete-confirm-delete-anyway"
              onPress={() => {
                void handleDeleteAnyway();
              }}
              disabled={isBusy(busyAction) || !engine}
              accessibilityRole="button"
              accessibilityLabel="Delete anyway"
              accessibilityState={{ disabled: isBusy(busyAction) || !engine, busy: busyAction === 'delete_anyway' }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : colors.statusErr,
                  opacity: isBusy(busyAction) || !engine ? 0.6 : 1,
                },
              ]}
            >
              {busyAction === 'delete_anyway' ? (
                <ActivityIndicator size="small" color={colors.accentFg} />
              ) : (
                <Trash2 size={16} color={colors.accentFg} strokeWidth={2} />
              )}
              <Text style={[typography.bodyMedium, styles.primaryButtonText, { color: colors.accentFg }]}>
                Delete anyway
              </Text>
            </Pressable>
            <View style={[styles.secondaryRow, { gap: spacing.sm }]}>
              <Pressable
                testID="note-delete-confirm-keep-note"
                onPress={() => {
                  void handleDiscard();
                }}
                disabled={isBusy(busyAction) || !engine}
                accessibilityRole="button"
                accessibilityLabel="Keep note"
                accessibilityState={{ disabled: isBusy(busyAction) || !engine, busy: busyAction === 'discard' }}
                style={({ pressed }) => [
                  styles.actionButton,
                  styles.secondaryButton,
                  styles.flexButton,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                    opacity: isBusy(busyAction) || !engine ? 0.6 : 1,
                  },
                ]}
              >
                {busyAction === 'discard' ? (
                  <ActivityIndicator size="small" color={colors.textPrimary} />
                ) : null}
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Keep note</Text>
              </Pressable>
              {onReview ? (
                <Pressable
                  testID="calendar-confirm-review"
                  onPress={handleReview}
                  disabled={isBusy(busyAction)}
                  accessibilityRole="button"
                  accessibilityLabel="Review"
                  style={({ pressed }) => [
                    styles.actionButton,
                    styles.secondaryButton,
                    styles.flexButton,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                      opacity: isBusy(busyAction) ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.accentText }]}>Review</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>
    );
  }

  const isSynced = isSyncedCalendarPendingItem(activeItem);
  const itemTitle = resolveCalendarItemTitle(activeItem);
  const actionSubtitle = describeCalendarHeldAction(activeItem);
  const isBusyNow = isBusy(busyAction);
  const isInsetTabletCard = !isPhone && surface === 'inset';
  const calendarHeldCount = heldItems.filter(isHeldAttendeeNotifyCalendarItem).length;

  const summaryBlock = (
    <View
      testID="calendar-confirm-item-summary"
      style={[
        styles.summaryBlock,
        isInsetTabletCard
          ? {
              backgroundColor: colors.bgElevated,
              borderRadius: radii.md,
              borderWidth: 1,
              borderColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.md,
            }
          : {
              backgroundColor: colors.bgSubtle,
              borderRadius: isPhone ? radii.sm : surface === 'flat' ? radii.none : radii.sm,
              borderWidth: 1,
              borderColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
      ]}
    >
      <View style={styles.summaryTitleRow}>
        <CalendarClock size={16} color={colors.statusWarn} strokeWidth={2} />
        <Text
          numberOfLines={2}
          style={[typography.bodyMedium, styles.summaryTitle, { color: colors.textPrimary }]}
        >
          {itemTitle}
        </Text>
      </View>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>
        {actionSubtitle}
        {calendarHeldCount > 1 ? ` · 1 of ${calendarHeldCount} held calendar updates` : ''}
      </Text>
      {isSynced ? (
        <View style={[styles.syncedNoticeRow, { marginTop: spacing.xs }]}>
          <ShieldAlert size={14} color={colors.statusWarn} strokeWidth={2} />
          <Text style={[typography.caption, styles.syncedNoticeText, { color: colors.textSecondary }]}>
            Synced calendar events notify guests automatically on save. Send updates or discard this change.
          </Text>
        </View>
      ) : null}
    </View>
  );

  const promptContent = (
    <SwipeDismissSheetScrollView
      bounces={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        paddingHorizontal: isPhone ? spacing.md : spacing.xl,
        paddingTop: isPhone ? spacing.xs : spacing.lg,
        paddingBottom: isPhone ? spacing.sm : spacing.md,
        gap: spacing.md,
      }}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerCopy}>
          <Text
            accessibilityRole="header"
            style={[typography.heading, { color: colors.textPrimary }]}
          >
            Send updated invitations?
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            This offline Calendar change affects external guests and was held until you reconnected.
          </Text>
        </View>
        {onReview ? (
          <Pressable
            testID="calendar-confirm-close"
            onPress={handleReview}
            disabled={isBusyNow}
            accessibilityRole="button"
            accessibilityLabel="Review in Sync issues"
            hitSlop={8}
            style={({ pressed }) => [
              styles.closeButton,
              {
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <X size={18} color={colors.textSecondary} strokeWidth={2} />
          </Pressable>
        ) : null}
      </View>

      {summaryBlock}

      {errorMessage ? (
        <View
          testID="calendar-confirm-error"
          accessibilityRole="alert"
          style={[
            styles.errorBox,
            {
              borderRadius: isPhone || surface !== 'flat' ? radii.sm : radii.none,
              borderColor: colors.statusErr,
              backgroundColor: colors.bgSubtle,
              padding: spacing.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr }]}>{errorMessage}</Text>
        </View>
      ) : null}

      <View style={[styles.actionsStack, { gap: spacing.sm }]}>
        <Pressable
          testID="calendar-confirm-send-updates"
          onPress={() => {
            void handleSendUpdates();
          }}
          disabled={isBusyNow || !engine}
          accessibilityRole="button"
          accessibilityLabel="Send updates"
          accessibilityState={{ disabled: isBusyNow || !engine, busy: busyAction === 'send' }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
              backgroundColor: pressed ? colors.accentHover : colors.accent,
              opacity: isBusyNow || !engine ? 0.6 : 1,
            },
          ]}
        >
          {busyAction === 'send' ? (
            <ActivityIndicator size="small" color={colors.accentFg} />
          ) : (
            <Mail size={16} color={colors.accentFg} strokeWidth={2} />
          )}
          <Text style={[typography.bodyMedium, styles.primaryButtonText, { color: colors.accentFg }]}>
            Send updates
          </Text>
        </Pressable>

        {!isSynced ? (
          <Pressable
            testID="calendar-confirm-save-without-emailing"
            onPress={() => {
              void handleSaveWithoutEmailing();
            }}
            disabled={isBusyNow || !engine}
            accessibilityRole="button"
            accessibilityLabel="Save without emailing"
            accessibilityState={{
              disabled: isBusyNow || !engine,
              busy: busyAction === 'save_silent',
            }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: isBusyNow || !engine ? 0.6 : 1,
              },
            ]}
          >
            {busyAction === 'save_silent' ? (
              <ActivityIndicator size="small" color={colors.textPrimary} />
            ) : null}
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              Save without emailing
            </Text>
          </Pressable>
        ) : null}

        <View style={[styles.secondaryRow, { gap: spacing.sm }]}>
          <Pressable
            testID="calendar-confirm-review"
            onPress={handleReview}
            disabled={isBusyNow}
            accessibilityRole="button"
            accessibilityLabel="Review"
            accessibilityState={{ disabled: isBusyNow }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              styles.flexButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                opacity: isBusyNow ? 0.6 : 1,
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.accentText }]}>Review</Text>
          </Pressable>

          <Pressable
            testID="calendar-confirm-discard"
            onPress={() => {
              void handleDiscard();
            }}
            disabled={isBusyNow || !engine}
            accessibilityRole="button"
            accessibilityLabel="Discard"
            accessibilityState={{ disabled: isBusyNow || !engine, busy: busyAction === 'discard' }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              styles.flexButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                opacity: isBusyNow || !engine ? 0.6 : 1,
              },
            ]}
          >
            {busyAction === 'discard' ? (
              <ActivityIndicator size="small" color={colors.statusErr} />
            ) : (
              <Trash2 size={15} color={colors.statusErr} strokeWidth={2} />
            )}
            <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>Discard</Text>
          </Pressable>
        </View>
      </View>
    </SwipeDismissSheetScrollView>
  );

  return (
    <SwipeDismissSheet
      visible
      onDismiss={handleSheetDismiss}
      testID={testID}
      sheetTestID={sheetTestID}
      backdropAccessibilityLabel="Decide later"
      tabletMaxWidth={480}
      maxHeightRatio={0.85}
      avoidKeyboard={false}
      sheetStyle={sheetStyle}
    >
      {promptContent}
    </SwipeDismissSheet>
  );
}

function isBusy(action: string | null): boolean {
  return action !== null;
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerCopy: {
    flex: 1,
    gap: 4,
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: -8,
    marginRight: -8,
  },
  summaryBlock: {
    gap: 4,
  },
  summaryTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  summaryTitle: {
    flex: 1,
    fontWeight: '600',
  },
  syncedNoticeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  syncedNoticeText: {
    flex: 1,
  },
  errorBox: {
    borderWidth: 1,
  },
  actionsStack: {
    width: '100%',
  },
  secondaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  secondaryButton: {
    borderWidth: 1,
  },
  flexButton: {
    flex: 1,
  },
  primaryButtonText: {
    fontWeight: '600',
  },
});
