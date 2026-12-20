import { QueryClientContext } from '@tanstack/react-query';
import { CalendarClock, Mail, ShieldAlert, Trash2, X } from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ModalProps,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  type ForegroundAppState,
} from '../core';
import type { PendingChangeRecord } from '../storage/durable-db';
import { shadowTokenToStyle } from '../surfaces';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
  type PaletteColors,
  type PaletteShadows,
  type SurfaceStyle,
} from '../theme';
import {
  CALENDAR_PENDING_ACTIONS,
  CALENDAR_QUEUE_ERROR_CODES,
  confirmForegroundAttendeeNotification,
  confirmSaveWithoutNotifyingAttendees,
} from './calendar-replay-rules';
import type { PendingChangesEngine } from './engine';
import type { PendingChangesSnapshot } from './types';

const ATTENDEE_NOTIFY_ACTIONS: ReadonlySet<string> = new Set([
  CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
  CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
  CALENDAR_PENDING_ACTIONS.EVENT_DELETE,
]);

export const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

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

function resolveTabletDialogSurfaceStyle(
  surface: SurfaceStyle,
  colors: PaletteColors,
  shadows: PaletteShadows,
  radii: { readonly none: number; readonly sheet: number; readonly lg: number },
): ViewStyle {
  if (surface === 'inset') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgSubtle,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  if (surface === 'hybrid') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgCanvas,
      borderRadius: radii.sheet,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  return {
    backgroundColor: colors.bgCanvas,
    borderRadius: radii.none,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  };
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
  /** Optional callback fired after **Send updates** succeeds. */
  readonly onConfirmed?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Save without emailing** succeeds (local calendars only). */
  readonly onSavedWithoutEmail?: (record: PendingChangeRecord) => void;
  /** Optional callback fired after **Discard** cancels the queued change. */
  readonly onDiscarded?: (record: PendingChangeRecord) => void;
  /**
   * When `true`, renders the backdrop + prompt content without its own `<Modal>`
   * wrapper so a parent host (`OfflineIndicator`) can swap between this prompt
   * and `SyncIssuesSheet` inside one shared `<Modal>` cleanly on iOS.
   */
  readonly embedded?: boolean;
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
 */
export function PendingCalendarConfirmPrompt({
  engine: explicitEngine,
  snapshot: explicitSnapshot,
  isOnline: explicitIsOnline,
  appState: explicitAppState,
  visible = true,
  dismissedIds,
  onReview,
  onConfirmed,
  onSavedWithoutEmail,
  onDiscarded,
  embedded = false,
  testID = 'pending-calendar-confirm-prompt',
}: PendingCalendarConfirmPromptProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const insets = useSafeAreaInsets();
  const { theme, surface, isPhone } = useTheme();
  const { colors, shadows, spacing, radii, typography } = theme;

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
    null | 'send' | 'save_silent' | 'discard'
  >(null);
  const busyRef = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const heldItems = useMemo(() => {
    const allHeld = listHeldAttendeeNotifyCalendarItems(snapshot);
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
      void queryClient?.invalidateQueries({ queryKey: ['calendar'] });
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

  const handleReview = useCallback(() => {
    if (!activeItem || busyRef.current) {
      return;
    }
    setErrorMessage(null);
    onReview?.(activeItem);
  }, [activeItem, onReview]);

  if (!shouldShow || !activeItem) {
    return null;
  }

  const isSynced = isSyncedCalendarPendingItem(activeItem);
  const itemTitle = resolveCalendarItemTitle(activeItem);
  const actionSubtitle = describeCalendarHeldAction(activeItem);
  const isBusy = busyAction !== null;
  const isInsetTabletCard = !isPhone && surface === 'inset';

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
        {heldItems.length > 1 ? ` · 1 of ${heldItems.length} held calendar updates` : ''}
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
    <ScrollView
      bounces={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        paddingHorizontal: isPhone ? spacing.md : spacing.xl,
        paddingTop: isPhone ? spacing.md : spacing.xl,
        paddingBottom: isPhone ? Math.max(insets.bottom, spacing.md) : spacing.xl,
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
            disabled={isBusy}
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
          disabled={isBusy || !engine}
          accessibilityRole="button"
          accessibilityLabel="Send updates"
          accessibilityState={{ disabled: isBusy || !engine, busy: busyAction === 'send' }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
              backgroundColor: pressed ? colors.accentHover : colors.accent,
              opacity: isBusy || !engine ? 0.6 : 1,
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
            disabled={isBusy || !engine}
            accessibilityRole="button"
            accessibilityLabel="Save without emailing"
            accessibilityState={{
              disabled: isBusy || !engine,
              busy: busyAction === 'save_silent',
            }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: isBusy || !engine ? 0.6 : 1,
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
            disabled={isBusy}
            accessibilityRole="button"
            accessibilityLabel="Review"
            accessibilityState={{ disabled: isBusy }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              styles.flexButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                opacity: isBusy ? 0.6 : 1,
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
            disabled={isBusy || !engine}
            accessibilityRole="button"
            accessibilityLabel="Discard"
            accessibilityState={{ disabled: isBusy || !engine, busy: busyAction === 'discard' }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.secondaryButton,
              styles.flexButton,
              {
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                opacity: isBusy || !engine ? 0.6 : 1,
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
    </ScrollView>
  );

  if (isPhone) {
    const phoneNode = (
      <View
        testID={testID}
        accessibilityViewIsModal
        style={styles.phoneBackdropWrap}
      >
        <Pressable
          testID="calendar-confirm-backdrop"
          onPress={handleReview}
          accessibilityRole="button"
          accessibilityLabel="Review in Sync issues"
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          testID="calendar-confirm-phone-sheet"
          style={[
            styles.phoneSheet,
            {
              backgroundColor: colors.bgCanvas,
              borderTopColor: colors.borderHairline,
              borderTopLeftRadius: radii.xl,
              borderTopRightRadius: radii.xl,
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
              paddingLeft: insets.left,
              paddingRight: insets.right,
              marginTop: insets.top + spacing.xl,
            },
          ]}
        >
          {promptContent}
        </View>
      </View>
    );

    if (embedded) {
      return phoneNode;
    }
    return (
      <Modal
        visible
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={handleReview}
      >
        {phoneNode}
      </Modal>
    );
  }

  const tabletSurfaceStyle = resolveTabletDialogSurfaceStyle(
    surface,
    colors,
    shadows,
    radii,
  );

  const tabletNode = (
    <View
      testID={testID}
      accessibilityViewIsModal
      style={[
        styles.tabletBackdropWrap,
        {
          paddingTop: Math.max(insets.top, spacing.lg),
          paddingBottom: Math.max(insets.bottom, spacing.lg),
          paddingLeft: Math.max(insets.left, spacing.lg),
          paddingRight: Math.max(insets.right, spacing.lg),
        },
      ]}
    >
      <Pressable
        testID="calendar-confirm-backdrop"
        onPress={handleReview}
        accessibilityRole="button"
        accessibilityLabel="Review in Sync issues"
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
      />
      <View
        testID="calendar-confirm-dialog"
        style={[styles.tabletDialog, tabletSurfaceStyle]}
      >
        {promptContent}
      </View>
    </View>
  );

  if (embedded) {
    return tabletNode;
  }

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={handleReview}
    >
      {tabletNode}
    </Modal>
  );
}

const styles = StyleSheet.create({
  phoneBackdropWrap: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  phoneSheet: {
    width: '100%',
    borderTopWidth: 1,
    maxHeight: '85%',
  },
  tabletBackdropWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabletDialog: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '85%',
    overflow: 'hidden',
  },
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
