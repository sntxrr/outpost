import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '../core';
import { BottomChromeInsetProvider, useResponsiveLayout } from '../layout';
import { CALENDAR_QUERY_KEYS } from '../screens/calendar/query-keys';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { CacheStore, DurableNotesStagingStore } from '../storage';
import { shadowTokenToStyle } from '../surfaces/shadows';
import {
  SHEET_CLOSE_SPRING_CONFIG,
  SHEET_OPEN_SPRING_CONFIG,
  SHEET_SETTLE_SPRING_CONFIG,
  clampSheetSettleVelocity,
  computeSheetCloseVelocity,
} from '../surfaces/swipe-dismiss-sheet-math';
import {
  SwipeDismissScrollProvider,
  SwipeDismissSheetFlatList,
  SwipeDismissSheetScrollView,
  useSwipeDismissScrollable,
  type SwipeDismissScrollContextValue,
} from '../surfaces/SwipeDismissSheet';
import { closeToast, showToast } from '../surfaces/toast-store';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { getShellRouteDefinition, type AppId } from './apps';
import {
  OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
  closeAllOverlayDetails,
  createNoteWikilinkTarget,
  emitOverlayOpenInApp,
  getOverlayDetailRenderer,
  getOverlayDetailStack,
  isBuiltLinkTargetKind,
  openInAppLink,
  popOverlayDetail,
  registerOverlayDetailRenderer,
  resolveCalendarEventOverlayTarget,
  resolveDriveOverlayTarget,
  resolveNoteOverlayTarget,
  resolveTaskOverlayTarget,
  updateOverlayDetailStatus,
  useOverlayDetailStack,
  useOverlayRendererRegistryVersion,
  type BuiltLinkTargetKind,
  type OverlayCalendarEventDocument,
  type OverlayDetailEntry,
  type OverlayDetailRenderProps,
  type OverlayDetailRenderer,
  type OverlayDriveItem,
  type OverlayTaskResource,
  type OverlayTrashApp,
  type WorkspaceLinkTarget,
} from './link-router';

function writeSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

const OVERLAY_SWIPE_DISMISS_DISTANCE = 96;
const OVERLAY_SWIPE_DISMISS_VELOCITY = 800;
const OVERLAY_SWIPE_FLICK_MIN_DISTANCE = 12;
const OVERLAY_SWIPE_REVERSE_VELOCITY_BLOCK = 200;
const overlayBeforeCloseGuards = new Map<string, () => boolean | Promise<boolean>>();

type NativeScrollGesture = ReturnType<typeof Gesture.Native>;

/**
 * ScrollView coordinated with `OverlayDetailHost` (and `SwipeDismissSheet`):
 * scrolls normally while `scrollY > 0` and hands downward drags at the top to the host.
 */
export const OverlayDetailScrollView = SwipeDismissSheetScrollView;

/** FlatList counterpart of `OverlayDetailScrollView`. */
export const OverlayDetailFlatList = SwipeDismissSheetFlatList;

/**
 * Hook for connecting custom scroll containers (e.g. `KeyboardAwareScrollView`)
 * inside `OverlayDetailHost` to scroll-at-top swipe-down dismissal.
 */
export const useOverlayDetailScrollCoordinator = useSwipeDismissScrollable;

function shouldDismissOverlayOnRelease(
  translationY: number,
  velocityY: number,
): boolean {
  'worklet';
  if (translationY <= 0) {
    return false;
  }
  if (velocityY <= -OVERLAY_SWIPE_REVERSE_VELOCITY_BLOCK) {
    return false;
  }
  const farEnough = translationY >= OVERLAY_SWIPE_DISMISS_DISTANCE;
  const flick =
    velocityY >= OVERLAY_SWIPE_DISMISS_VELOCITY &&
    translationY >= OVERLAY_SWIPE_FLICK_MIN_DISTANCE;
  return farEnough || flick;
}

export interface DeletedAppLinkChipProps {
  readonly appId: AppId;
  readonly label: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Greyed non-interactive chip shown for deleted link targets across Workspace Apps.
 */
export function DeletedAppLinkChip({
  appId,
  label,
  style,
  testID,
}: DeletedAppLinkChipProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const appDef = getShellRouteDefinition(appId);
  const Icon = appDef.icon;

  return (
    <View
      testID={testID ?? `deleted-app-link-chip-${appId}`}
      accessible
      accessibilityRole="text"
      accessibilityLabel={`${label} (Deleted)`}
      style={[
        styles.chipBase,
        styles.deletedChip,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderRadius: radii.sm,
          paddingHorizontal: spacing.sm,
          paddingVertical: spacing.xs,
        },
        style,
      ]}
    >
      <Icon size={13} color={colors.textMuted} strokeWidth={1.85} />
      <Text
        numberOfLines={1}
        style={[
          typography.caption,
          styles.chipLabel,
          styles.deletedChipLabel,
          { color: colors.textMuted },
        ]}
      >
        {label}
      </Text>
      <Text style={[typography.micro, { color: colors.textMuted }]}>Deleted</Text>
    </View>
  );
}

function getTargetNoun(target: WorkspaceLinkTarget): string {
  switch (target.kind) {
    case 'email-thread':
      return 'conversation';
    case 'email-message':
      return 'message';
    case 'contact':
      return 'contact';
    case 'task':
      return 'task';
    case 'calendar-event':
      return 'event';
    case 'note':
      return 'note';
    case 'drive-file':
      return target.isFolder ? 'folder' : 'file';
  }
}

function OverlayStatusNotice({
  entry,
  onOpenTrash,
}: {
  readonly entry: OverlayDetailEntry;
  readonly onOpenTrash?: (trashApp: OverlayTrashApp) => void;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const noun = getTargetNoun(entry.target);
  const appDef = getShellRouteDefinition(entry.target.appId);

  if (entry.status === 'ready') {
    return null;
  }

  if (entry.status === 'loading') {
    return (
      <View
        testID="overlay-detail-status-loading"
        style={[styles.statusStateBox, { padding: spacing.xl, gap: spacing.sm }]}
      >
        <ActivityIndicator size="small" color={colors.accent} />
        <Text style={[typography.secondary, { color: colors.textMuted }]}>
          {entry.statusMessage ?? `Loading ${noun}…`}
        </Text>
      </View>
    );
  }

  if (entry.status === 'moved') {
    const location = entry.movedToLabel ? `Moved to ${entry.movedToLabel}` : 'Item moved';
    return (
      <View
        testID="overlay-detail-status-moved"
        style={[
          styles.movedBanner,
          {
            backgroundColor: colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
          },
        ]}
      >
        <AlertCircle size={15} color={colors.textSecondary} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
          {entry.statusMessage ?? location}
        </Text>
      </View>
    );
  }

  const Icon =
    entry.status === 'offline'
      ? WifiOff
      : entry.status === 'trashed'
        ? Trash2
        : AlertCircle;

  const fallbackText =
    entry.status === 'offline'
      ? OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE
      : entry.status === 'trashed'
        ? `This ${noun} is in Trash.`
        : entry.status === 'error'
          ? `Could not load this ${noun}.`
          : `This ${noun} is no longer available.`;

  const trashApp = entry.status === 'trashed' ? entry.trashView : undefined;
  const trashButtonLabel =
    trashApp === 'calendar'
      ? 'Open Calendar Trash'
      : trashApp === 'tasks'
        ? 'Open Tasks Trash'
        : trashApp === 'notes'
          ? 'Open Notes Trash'
          : trashApp === 'drive'
            ? 'Open Drive Trash'
            : null;

  return (
    <View
      testID={`overlay-detail-status-${entry.status}`}
      style={[
        styles.statusStateBox,
        {
          padding: spacing.xl,
          gap: spacing.sm,
        },
      ]}
    >
      <View
        style={[
          styles.statusIconWrap,
          {
            backgroundColor: colors.bgSubtle,
            borderRadius: radii.pill,
          },
        ]}
      >
        <Icon size={20} color={colors.textMuted} strokeWidth={1.85} />
      </View>
      {entry.status === 'deleted' ? (
        <DeletedAppLinkChip
          testID="overlay-detail-deleted-chip"
          appId={entry.target.appId}
          label={entry.target.label ?? appDef.label}
        />
      ) : null}
      <Text
        style={[
          typography.body,
          styles.statusMessageText,
          { color: colors.textSecondary },
        ]}
      >
        {entry.statusMessage ?? fallbackText}
      </Text>
      {trashApp && trashButtonLabel && onOpenTrash ? (
        <Pressable
          testID="overlay-detail-open-trash-button"
          onPress={() => onOpenTrash(trashApp)}
          accessibilityRole="button"
          accessibilityLabel={trashButtonLabel}
          style={({ pressed }) => [
            styles.trashActionButton,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              paddingHorizontal: spacing.md,
              marginTop: spacing.xs,
            },
          ]}
        >
          <Trash2 size={15} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
            {trashButtonLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Lazy Wave 2 overlay renderer registration (Calendar events & Tasks)
// Zero static imports of CalendarEventDetailPane, TaskDetailPane, or markdown-editor!
// ---------------------------------------------------------------------------

export interface CalendarEventDetailOverlayComponentProps {
  readonly eventId?: string | null;
  readonly recurrenceId?: string | null;
  readonly eventDocument?: OverlayCalendarEventDocument | null;
  readonly calendars?: readonly components['schemas']['CalendarResource'][];
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly presentation?: 'panel' | 'sheet' | 'overlay';
  readonly onDeleted?: (info: { readonly eventId: string; readonly queuedOffline: boolean }) => void;
  readonly onClose?: () => void;
}

export interface TaskDetailOverlayComponentProps {
  readonly task?: OverlayTaskResource | null;
  readonly taskIdOrRef?: string | null;
  readonly stages?: readonly components['schemas']['ColumnResource'][];
  readonly presentation?: 'panel' | 'sheet' | 'overlay';
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly onClose?: () => void;
  readonly onOpenLink?: (link: {
    readonly kind: string;
    readonly target_id: string;
    readonly title?: string;
    readonly status?: string;
    readonly task_ref?: string;
  }) => void | Promise<void>;
  readonly onPressTag?: (tag: string) => void;
  readonly onOpenNoteLink?: (target: string, alias?: string) => void;
  readonly onTaskDeleted?: (task: OverlayTaskResource) => void;
}

export interface LazyWave2OverlayRenderersOptions {
  /** Lazy dynamic loader for `CalendarEventDetailPane` (invoked only when a Calendar event overlay opens). */
  readonly loadCalendarEventDetailPane: () => Promise<{
    readonly default: React.ComponentType<CalendarEventDetailOverlayComponentProps>;
  }>;
  /** Lazy dynamic loader for `TaskDetailPane` (invoked only when a Task overlay opens). */
  readonly loadTaskDetailPane: () => Promise<{
    readonly default: React.ComponentType<TaskDetailOverlayComponentProps>;
  }>;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly getIsOffline?: () => boolean;
  readonly onPressTag?: (tag: string) => void;
}

function getDeviceTimezoneSafe(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function OverlaySuspenseFallback() {
  const { theme } = useTheme();
  return (
    <View
      testID="overlay-detail-lazy-fallback"
      style={[styles.statusStateBox, { padding: theme.spacing.xl }]}
    >
      <ActivityIndicator size="small" color={theme.colors.accent} />
    </View>
  );
}

function LazyCalendarEventOverlayHost({
  props,
  LazyPane,
  options,
}: {
  readonly props: OverlayDetailRenderProps;
  readonly LazyPane: React.LazyExoticComponent<
    React.ComponentType<CalendarEventDetailOverlayComponentProps>
  >;
  readonly options: LazyWave2OverlayRenderersOptions;
}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);

  const apiClient =
    options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    options.getIsOffline !== undefined
      ? options.getIsOffline()
      : options.isOffline !== undefined
        ? options.isOffline
        : coreRuntime?.reachability.status === 'offline';

  const [initialTarget] = useState(props.target);
  const [resolvedState, setResolvedState] = useState<{
    readonly phase: 'loading' | 'resolved' | 'offline-blocked' | 'terminal';
    readonly doc: OverlayCalendarEventDocument | null;
    readonly eventId: string;
    readonly recurrenceId: string | null;
  }>({
    phase: 'loading',
    doc: null,
    eventId: props.target.id,
    recurrenceId: props.target.occurrence ?? null,
  });

  const onUpdateStatusRef = useRef(props.onUpdateStatus);
  useLayoutEffect(() => {
    onUpdateStatusRef.current = props.onUpdateStatus;
  }, [props.onUpdateStatus]);

  // Run on initial mount, and only re-run if previously offline-blocked and now back online.
  const shouldFetch =
    resolvedState.phase === 'loading' ||
    (resolvedState.phase === 'offline-blocked' && !isOffline);

  useEffect(() => {
    if (!shouldFetch) {
      return;
    }
    const controller = new AbortController();
    let active = true;

    void resolveCalendarEventOverlayTarget({
      target: initialTarget,
      apiClient,
      queryClient,
      cacheStore,
      isOffline,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active || controller.signal.aborted) {
          return;
        }
        if (res.kind === 'live') {
          setResolvedState({
            phase: 'resolved',
            doc: res.document,
            eventId: res.resolvedTarget.id,
            recurrenceId: res.resolvedTarget.occurrence ?? null,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'healed') {
          setResolvedState({
            phase: 'resolved',
            doc: res.document,
            eventId: res.resolvedTarget.id,
            recurrenceId: res.resolvedTarget.occurrence ?? null,
          });
          onUpdateStatusRef.current({
            status: 'moved',
            resolvedTarget: res.resolvedTarget,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'cached-offline') {
          setResolvedState({
            phase: 'resolved',
            doc: res.document,
            eventId: res.resolvedTarget.id,
            recurrenceId: res.resolvedTarget.occurrence ?? null,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
            offlineCached: true,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'trashed') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'trashed',
            resolvedTarget: res.resolvedTarget,
            trashView: 'calendar',
            toastMessage: res.message,
            message: 'Open Calendar Trash to view or restore it.',
          });
          return;
        }
        if (res.kind === 'deleted') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'deleted',
            message: res.message,
          });
          return;
        }
        if (res.kind === 'error') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'error',
            message: res.message,
          });
          return;
        }
        setResolvedState((prev) => ({ ...prev, phase: 'offline-blocked' }));
        onUpdateStatusRef.current({
          status: 'offline',
          message: res.message,
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) {
          return;
        }
        setResolvedState((prev) => ({ ...prev, phase: 'offline-blocked' }));
        onUpdateStatusRef.current({
          status: 'offline',
          message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
        });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiClient, cacheStore, initialTarget, isOffline, queryClient, shouldFetch]);

  const cachedCalendars = useMemo(
    () =>
      queryClient?.getQueryData<readonly components['schemas']['CalendarResource'][]>(
        CALENDAR_QUERY_KEYS.calendars,
      ) ?? [],
    [queryClient],
  );

  if (resolvedState.phase !== 'resolved') {
    return <OverlaySuspenseFallback />;
  }

  return (
    <Suspense fallback={<OverlaySuspenseFallback />}>
      <LazyPane
        eventDocument={resolvedState.doc}
        eventId={resolvedState.eventId}
        recurrenceId={resolvedState.recurrenceId}
        calendars={cachedCalendars}
        apiClient={apiClient}
        isOffline={isOffline}
        presentation="overlay"
        onDeleted={() => props.onClose()}
        onClose={props.onClose}
      />
    </Suspense>
  );
}

function LazyTaskOverlayHost({
  props,
  LazyPane,
  options,
}: {
  readonly props: OverlayDetailRenderProps;
  readonly LazyPane: React.LazyExoticComponent<
    React.ComponentType<TaskDetailOverlayComponentProps>
  >;
  readonly options: LazyWave2OverlayRenderersOptions;
}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const timezone = useMemo(() => getDeviceTimezoneSafe(), []);

  const apiClient =
    options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    options.getIsOffline !== undefined
      ? options.getIsOffline()
      : options.isOffline !== undefined
        ? options.isOffline
        : coreRuntime?.reachability.status === 'offline';

  const [initialTarget] = useState(props.target);
  const [resolvedState, setResolvedState] = useState<{
    readonly phase: 'loading' | 'resolved' | 'offline-blocked' | 'terminal';
    readonly task: OverlayTaskResource | null;
  }>({
    phase: 'loading',
    task: null,
  });

  const onUpdateStatusRef = useRef(props.onUpdateStatus);
  useLayoutEffect(() => {
    onUpdateStatusRef.current = props.onUpdateStatus;
  }, [props.onUpdateStatus]);

  // Run on initial mount, and only re-run if previously offline-blocked and now back online.
  const shouldFetch =
    resolvedState.phase === 'loading' ||
    (resolvedState.phase === 'offline-blocked' && !isOffline);

  useEffect(() => {
    if (!shouldFetch) {
      return;
    }
    const controller = new AbortController();
    let active = true;

    void resolveTaskOverlayTarget({
      target: initialTarget,
      apiClient,
      queryClient,
      cacheStore,
      timezone,
      isOffline,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active || controller.signal.aborted) {
          return;
        }
        if (res.kind === 'live') {
          setResolvedState({ phase: 'resolved', task: res.task });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'cached-offline') {
          setResolvedState({ phase: 'resolved', task: res.task });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
            offlineCached: true,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'trashed') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'trashed',
            resolvedTarget: res.resolvedTarget,
            trashView: 'tasks',
            offlineCached: res.offlineCached,
            toastMessage: res.message,
            message: 'Open Tasks Trash to view or restore it.',
          });
          return;
        }
        if (res.kind === 'deleted') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'deleted',
            message: res.message,
          });
          return;
        }
        if (res.kind === 'error') {
          setResolvedState((prev) => ({ ...prev, phase: 'terminal' }));
          onUpdateStatusRef.current({
            status: 'error',
            message: res.message,
          });
          return;
        }
        setResolvedState((prev) => ({ ...prev, phase: 'offline-blocked' }));
        onUpdateStatusRef.current({
          status: 'offline',
          message: res.message,
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) {
          return;
        }
        setResolvedState((prev) => ({ ...prev, phase: 'offline-blocked' }));
        onUpdateStatusRef.current({
          status: 'offline',
          message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
        });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiClient, cacheStore, initialTarget, isOffline, queryClient, shouldFetch, timezone]);

  const cachedStages = useMemo(
    () =>
      queryClient?.getQueryData<readonly components['schemas']['ColumnResource'][]>(
        TASKS_QUERY_KEYS.stages(timezone),
      ) ?? [],
    [queryClient, timezone],
  );

  const handleOpenNestedTaskLink = useCallback(
    (link: {
      readonly kind: string;
      readonly target_id: string;
      readonly title?: string;
      readonly status?: string;
      readonly task_ref?: string;
    }) => {
      if (link.status === 'deleted') {
        return;
      }
      const id = link.kind === 'task' ? link.task_ref || link.target_id : link.target_id;
      props.onOpenNestedLink(
        `outpost-item://${encodeURIComponent(link.kind)}/${encodeURIComponent(id)}`,
        { label: link.title },
      );
    },
    [props],
  );

  const handleOpenNestedNoteWikilink = useCallback(
    (target: string, alias?: string) => {
      const clean = target.trim();
      if (!clean) {
        return;
      }
      props.onOpenNestedLink(createNoteWikilinkTarget(clean, alias));
    },
    [props],
  );

  const handlePressTag = useCallback(
    (tag: string) => {
      closeAllOverlayDetails();
      options.onPressTag?.(tag);
    },
    [options],
  );

  // TaskDetailPane already calls onClose when deleting a root task (and pops back to parent
  // when deleting a navigated subtask), so onTaskDeleted only cleans cache — never double-pops!
  const handleTaskDeleted = useCallback(
    (deleted: OverlayTaskResource) => {
      queryClient?.removeQueries({ queryKey: TASKS_QUERY_KEYS.detail(deleted.id) });
      if (deleted.ref) {
        queryClient?.removeQueries({ queryKey: TASKS_QUERY_KEYS.detail(deleted.ref) });
      }
    },
    [queryClient],
  );

  if (resolvedState.phase !== 'resolved') {
    return <OverlaySuspenseFallback />;
  }

  return (
    <Suspense fallback={<OverlaySuspenseFallback />}>
      <LazyPane
        task={resolvedState.task}
        taskIdOrRef={resolvedState.task ? undefined : props.target.id}
        stages={cachedStages}
        presentation="overlay"
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        onClose={props.onClose}
        onOpenLink={handleOpenNestedTaskLink}
        onOpenNoteLink={handleOpenNestedNoteWikilink}
        onPressTag={handlePressTag}
        onTaskDeleted={handleTaskDeleted}
      />
    </Suspense>
  );
}

// ---------------------------------------------------------------------------
// Lazy Wave 3 overlay renderer registration (Notes & Drive files/folders)
// Zero static imports of NoteOverlayPane, NoteEditorPane, DriveOverlayPreview, or markdown-editor!
// ---------------------------------------------------------------------------

export interface NoteOverlayComponentProps {
  readonly noteId: string;
  readonly initialTitle?: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly onOpenNote: (noteId: string) => void;
  readonly onPressTag?: (tag: string) => void;
  readonly onClose: () => void;
  /** Registers a guard the host awaits before dismissing (the Note saves first). */
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
}

export interface DriveOverlayComponentProps {
  readonly item: OverlayDriveItem;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly showHidden?: boolean;
  readonly onClose: () => void;
  readonly onOpenNestedItem: (item: OverlayDriveItem) => void;
  readonly onPressTag?: (tag: string) => void;
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
}

export interface LazyWave3OverlayRenderersOptions {
  /** Lazy dynamic loader for `NoteOverlayPane` (invoked only when a Note overlay opens). */
  readonly loadNoteOverlayPane: () => Promise<{
    readonly default: React.ComponentType<NoteOverlayComponentProps>;
  }>;
  /** Lazy dynamic loader for `DriveOverlayPreview` (invoked only when a Drive overlay opens). */
  readonly loadDriveOverlayPreview: () => Promise<{
    readonly default: React.ComponentType<DriveOverlayComponentProps>;
  }>;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly isOffline?: boolean;
  readonly getIsOffline?: () => boolean;
  readonly onPressTag?: (tag: string) => void;
}

function LazyNoteOverlayHost({
  props,
  LazyNotePane,
  LazyDrivePane,
  options,
}: {
  readonly props: OverlayDetailRenderProps;
  readonly LazyNotePane: React.LazyExoticComponent<React.ComponentType<NoteOverlayComponentProps>>;
  readonly LazyDrivePane: React.LazyExoticComponent<React.ComponentType<DriveOverlayComponentProps>>;
  readonly options: LazyWave3OverlayRenderersOptions;
}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);

  const apiClient =
    options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const notesStagingStore =
    options.notesStagingStore !== undefined
      ? options.notesStagingStore
      : (mobileRuntime?.notesStagingStore ?? null);
  const isOffline =
    options.getIsOffline !== undefined
      ? options.getIsOffline()
      : options.isOffline !== undefined
        ? options.isOffline
        : coreRuntime?.reachability.status === 'offline';

  const [initialTarget] = useState(props.target);
  const [resolvedState, setResolvedState] = useState<
    | { readonly phase: 'loading' | 'offline-blocked' | 'terminal' }
    | { readonly phase: 'note'; readonly noteId: string; readonly title: string }
    | { readonly phase: 'drive'; readonly item: OverlayDriveItem; readonly showHidden: boolean }
  >({ phase: 'loading' });

  const onUpdateStatusRef = useRef(props.onUpdateStatus);
  useLayoutEffect(() => {
    onUpdateStatusRef.current = props.onUpdateStatus;
  }, [props.onUpdateStatus]);

  const shouldFetch =
    resolvedState.phase === 'loading' ||
    (resolvedState.phase === 'offline-blocked' && !isOffline);

  useEffect(() => {
    if (!shouldFetch) {
      return;
    }
    const controller = new AbortController();
    let active = true;

    void resolveNoteOverlayTarget({
      target: initialTarget,
      apiClient,
      queryClient,
      cacheStore,
      notesStagingStore,
      isOffline,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active || controller.signal.aborted) {
          return;
        }
        if (res.kind === 'live') {
          setResolvedState({ phase: 'note', noteId: res.noteId, title: res.title });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'healed') {
          setResolvedState({ phase: 'note', noteId: res.noteId, title: res.title });
          onUpdateStatusRef.current({
            status: 'moved',
            resolvedTarget: res.resolvedTarget,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'resolved-as-drive') {
          setResolvedState({
            phase: 'drive',
            item: res.item,
            showHidden: res.hidden,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'moved-to-drive') {
          setResolvedState({
            phase: 'drive',
            item: res.item,
            showHidden: res.hidden,
          });
          onUpdateStatusRef.current({
            status: 'moved',
            movedToLabel: res.movedToLabel,
            resolvedTarget: res.resolvedTarget,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'cached-offline') {
          setResolvedState({ phase: 'note', noteId: res.noteId, title: res.title });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
            offlineCached: true,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'trashed') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'trashed',
            resolvedTarget: res.resolvedTarget,
            trashView: 'notes',
            toastMessage: res.message,
            message: 'Open Notes Trash to view or restore it.',
          });
          return;
        }
        if (res.kind === 'deleted') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'deleted',
            message: res.message,
          });
          return;
        }
        if (res.kind === 'error') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'error',
            message: res.message,
          });
          return;
        }
        setResolvedState({ phase: 'offline-blocked' });
        onUpdateStatusRef.current({
          status: 'offline',
          message: res.message,
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) {
          return;
        }
        setResolvedState({ phase: 'offline-blocked' });
        onUpdateStatusRef.current({
          status: 'offline',
          message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
        });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiClient, cacheStore, initialTarget, isOffline, notesStagingStore, queryClient, shouldFetch]);

  const handleOpenNestedNote = useCallback(
    (nestedNoteId: string) => {
      props.onOpenNestedLink(`outpost-item://note/${encodeURIComponent(nestedNoteId)}`);
    },
    [props],
  );

  const handleOpenNestedDriveItem = useCallback(
    (child: OverlayDriveItem) => {
      const isFolder = child.kind === 'folder';
      props.onOpenNestedLink({
        kind: 'drive-file',
        appId: 'drive',
        id: child.id,
        label: child.name,
        ...(child.parent_id ? { parentId: child.parent_id } : {}),
        isFolder,
        hidden: child.hidden,
        relPath: child.path,
        canonicalPath: isFolder
          ? `/drive/folders/${encodeURIComponent(child.id)}`
          : `/drive/files/${encodeURIComponent(child.id)}`,
      });
    },
    [props],
  );

  const handlePressTag = useCallback(
    (tag: string) => {
      closeAllOverlayDetails();
      options.onPressTag?.(tag);
    },
    [options],
  );

  if (resolvedState.phase === 'note') {
    return (
      <Suspense fallback={<OverlaySuspenseFallback />}>
        <LazyNotePane
          noteId={resolvedState.noteId}
          initialTitle={resolvedState.title}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          onOpenNote={handleOpenNestedNote}
          onPressTag={handlePressTag}
          onClose={props.onClose}
          onRegisterBeforeClose={props.onRegisterBeforeClose}
        />
      </Suspense>
    );
  }

  if (resolvedState.phase === 'drive') {
    return (
      <Suspense fallback={<OverlaySuspenseFallback />}>
        <LazyDrivePane
          item={resolvedState.item}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          showHidden={resolvedState.showHidden}
          onClose={props.onClose}
          onOpenNestedItem={handleOpenNestedDriveItem}
          onPressTag={handlePressTag}
          onRegisterBeforeClose={props.onRegisterBeforeClose}
        />
      </Suspense>
    );
  }

  return <OverlaySuspenseFallback />;
}

function LazyDriveOverlayHost({
  props,
  LazyDrivePane,
  LazyNotePane,
  options,
}: {
  readonly props: OverlayDetailRenderProps;
  readonly LazyDrivePane: React.LazyExoticComponent<React.ComponentType<DriveOverlayComponentProps>>;
  readonly LazyNotePane: React.LazyExoticComponent<React.ComponentType<NoteOverlayComponentProps>>;
  readonly options: LazyWave3OverlayRenderersOptions;
}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);

  const apiClient =
    options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    options.getIsOffline !== undefined
      ? options.getIsOffline()
      : options.isOffline !== undefined
        ? options.isOffline
        : coreRuntime?.reachability.status === 'offline';

  const [initialTarget] = useState(props.target);
  const [resolvedState, setResolvedState] = useState<
    | { readonly phase: 'loading' | 'offline-blocked' | 'terminal' }
    | { readonly phase: 'drive'; readonly item: OverlayDriveItem; readonly showHidden: boolean }
    | { readonly phase: 'note'; readonly noteId: string; readonly title: string }
  >({ phase: 'loading' });

  const onUpdateStatusRef = useRef(props.onUpdateStatus);
  useLayoutEffect(() => {
    onUpdateStatusRef.current = props.onUpdateStatus;
  }, [props.onUpdateStatus]);

  const shouldFetch =
    resolvedState.phase === 'loading' ||
    (resolvedState.phase === 'offline-blocked' && !isOffline);

  useEffect(() => {
    if (!shouldFetch) {
      return;
    }
    const controller = new AbortController();
    let active = true;

    void resolveDriveOverlayTarget({
      target: initialTarget,
      apiClient,
      queryClient,
      cacheStore,
      isOffline,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active || controller.signal.aborted) {
          return;
        }
        if (res.kind === 'live') {
          setResolvedState({
            phase: 'drive',
            item: res.item,
            showHidden: res.hidden,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'healed') {
          setResolvedState({
            phase: 'drive',
            item: res.item,
            showHidden: res.hidden,
          });
          onUpdateStatusRef.current({
            status: 'moved',
            movedToLabel: res.movedToLabel,
            resolvedTarget: res.resolvedTarget,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'resolved-as-note') {
          setResolvedState({
            phase: 'note',
            noteId: res.noteId,
            title: res.title,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
          });
          return;
        }
        if (res.kind === 'cached-offline') {
          setResolvedState({
            phase: 'drive',
            item: res.item,
            showHidden: res.item.hidden,
          });
          onUpdateStatusRef.current({
            status: 'ready',
            resolvedTarget: res.resolvedTarget,
            offlineCached: true,
            message: res.message,
          });
          return;
        }
        if (res.kind === 'trashed') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'trashed',
            resolvedTarget: res.resolvedTarget,
            trashView: 'drive',
            toastMessage: res.message,
            message: 'Open Drive Trash to view or restore it.',
          });
          return;
        }
        if (res.kind === 'deleted') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'deleted',
            message: res.message,
          });
          return;
        }
        if (res.kind === 'error') {
          setResolvedState({ phase: 'terminal' });
          onUpdateStatusRef.current({
            status: 'error',
            message: res.message,
          });
          return;
        }
        setResolvedState({ phase: 'offline-blocked' });
        onUpdateStatusRef.current({
          status: 'offline',
          message: res.message,
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) {
          return;
        }
        setResolvedState({ phase: 'offline-blocked' });
        onUpdateStatusRef.current({
          status: 'offline',
          message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
        });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiClient, cacheStore, initialTarget, isOffline, queryClient, shouldFetch]);

  const handleOpenNestedNote = useCallback(
    (nestedNoteId: string) => {
      props.onOpenNestedLink(`outpost-item://note/${encodeURIComponent(nestedNoteId)}`);
    },
    [props],
  );

  const handleOpenNestedDriveItem = useCallback(
    (child: OverlayDriveItem) => {
      const isFolder = child.kind === 'folder';
      props.onOpenNestedLink({
        kind: 'drive-file',
        appId: 'drive',
        id: child.id,
        label: child.name,
        ...(child.parent_id ? { parentId: child.parent_id } : {}),
        isFolder,
        hidden: child.hidden,
        relPath: child.path,
        canonicalPath: isFolder
          ? `/drive/folders/${encodeURIComponent(child.id)}`
          : `/drive/files/${encodeURIComponent(child.id)}`,
      });
    },
    [props],
  );

  const handlePressTag = useCallback(
    (tag: string) => {
      closeAllOverlayDetails();
      options.onPressTag?.(tag);
    },
    [options],
  );

  if (resolvedState.phase === 'drive') {
    return (
      <Suspense fallback={<OverlaySuspenseFallback />}>
        <LazyDrivePane
          item={resolvedState.item}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          showHidden={resolvedState.showHidden}
          onClose={props.onClose}
          onOpenNestedItem={handleOpenNestedDriveItem}
          onPressTag={handlePressTag}
          onRegisterBeforeClose={props.onRegisterBeforeClose}
        />
      </Suspense>
    );
  }

  if (resolvedState.phase === 'note') {
    return (
      <Suspense fallback={<OverlaySuspenseFallback />}>
        <LazyNotePane
          noteId={resolvedState.noteId}
          initialTitle={resolvedState.title}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          onOpenNote={handleOpenNestedNote}
          onPressTag={handlePressTag}
          onClose={props.onClose}
          onRegisterBeforeClose={props.onRegisterBeforeClose}
        />
      </Suspense>
    );
  }

  return <OverlaySuspenseFallback />;
}

/**
 * Eagerly registers lightweight lazy-loaded Note editor and Drive file/folder preview
 * overlay renderers at `AppShell` level WITHOUT invoking either dynamic loader (or loading
 * the Markdown editor/parser or Drive preview stack) during cold startup.
 */
export function registerLazyWave3OverlayRenderers(
  options: LazyWave3OverlayRenderersOptions,
): () => void {
  const LazyNotePane = React.lazy(options.loadNoteOverlayPane);
  const LazyDrivePane = React.lazy(options.loadDriveOverlayPreview);

  const unregisterNote = registerOverlayDetailRenderer('note', (props) => (
    <LazyNoteOverlayHost
      key={props.entry.entryId}
      props={props}
      LazyNotePane={LazyNotePane}
      LazyDrivePane={LazyDrivePane}
      options={options}
    />
  ));

  const unregisterDrive = registerOverlayDetailRenderer('drive-file', (props) => (
    <LazyDriveOverlayHost
      key={props.entry.entryId}
      props={props}
      LazyDrivePane={LazyDrivePane}
      LazyNotePane={LazyNotePane}
      options={options}
    />
  ));

  return () => {
    unregisterNote();
    unregisterDrive();
  };
}

/**
 * Eagerly registers lightweight lazy-loaded Calendar event and Task overlay renderers
 * at `AppShell` level WITHOUT invoking either dynamic loader (or loading the Markdown
 * editor/parser) during cold startup.
 */
export function registerLazyWave2OverlayRenderers(
  options: LazyWave2OverlayRenderersOptions,
): () => void {
  const LazyCalendarPane = React.lazy(options.loadCalendarEventDetailPane);
  const LazyTaskPane = React.lazy(options.loadTaskDetailPane);

  const unregisterCalendar = registerOverlayDetailRenderer('calendar-event', (props) => (
    <LazyCalendarEventOverlayHost
      key={props.entry.entryId}
      props={props}
      LazyPane={LazyCalendarPane}
      options={options}
    />
  ));

  const unregisterTask = registerOverlayDetailRenderer('task', (props) => (
    <LazyTaskOverlayHost
      key={props.entry.entryId}
      props={props}
      LazyPane={LazyTaskPane}
      options={options}
    />
  ));

  return () => {
    unregisterCalendar();
    unregisterTask();
  };
}

function OverlayStackLayer({
  entry,
  isTop,
  renderers,
  onOpenTrash,
  onPopOne,
  onRegisterBeforeClose,
}: {
  readonly entry: OverlayDetailEntry;
  readonly isTop: boolean;
  readonly renderers?: Partial<Record<BuiltLinkTargetKind, OverlayDetailRenderer>>;
  readonly onOpenTrash: (trashApp: OverlayTrashApp) => void;
  readonly onPopOne: () => void;
  readonly onRegisterBeforeClose: (
    entryId: string,
    guard: (() => boolean | Promise<boolean>) | null,
  ) => void;
}) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const lastShownToastRef = useRef<string | null>(null);
  const toastId = `overlay-detail-toast:${entry.entryId}`;

  useEffect(() => {
    if (!isTop) {
      return;
    }
    const nextMessage = entry.toastMessage?.trim();
    if (!nextMessage || lastShownToastRef.current === nextMessage) {
      return;
    }
    lastShownToastRef.current = nextMessage;
    showToast({
      id: toastId,
      message: nextMessage,
    });
  }, [entry.toastMessage, isTop, toastId]);

  useEffect(() => {
    return () => {
      if (lastShownToastRef.current !== null) {
        closeToast(toastId);
      }
    };
  }, [toastId]);

  const appDef = getShellRouteDefinition(entry.target.appId);
  const titleText = entry.target.label ?? appDef.label;

  const rendererKind = entry.rendererKind ?? entry.target.kind;
  const renderer =
    (isBuiltLinkTargetKind(rendererKind)
      ? renderers?.[rendererKind]
      : undefined) ?? getOverlayDetailRenderer(rendererKind);

  const isBlockingStatus =
    entry.status === 'deleted' ||
    entry.status === 'offline' ||
    entry.status === 'error' ||
    entry.status === 'loading' ||
    (entry.status === 'trashed' && Boolean(entry.trashView));

  const showOfflineCachedBanner =
    Boolean(entry.offlineCached) && entry.status === 'ready';

  return (
    <View
      testID={isTop ? 'overlay-detail-active-layer' : `overlay-detail-background-layer-${entry.entryId}`}
      style={[styles.bodyFill, !isTop && styles.hiddenStackLayer]}
      pointerEvents={isTop ? 'auto' : 'none'}
      accessibilityElementsHidden={!isTop}
      importantForAccessibility={isTop ? 'yes' : 'no-hide-descendants'}
    >
      {showOfflineCachedBanner ? (
        <View
          testID="overlay-detail-offline-cached-banner"
          style={[
            styles.movedBanner,
            {
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.xs,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            {entry.statusMessage ?? 'Showing cached copy offline'}
          </Text>
        </View>
      ) : null}

      {isBlockingStatus ? (
        <OverlayStatusNotice entry={entry} onOpenTrash={onOpenTrash} />
      ) : (
        <View style={styles.bodyFill}>
          <OverlayStatusNotice entry={entry} onOpenTrash={onOpenTrash} />
          {renderer ? (
            renderer({
              entry,
              target: entry.target,
              onUpdateStatus: (resolution) =>
                updateOverlayDetailStatus(entry.entryId, resolution),
              onOpenNestedLink: openInAppLink,
              onClose: onPopOne,
              onRegisterBeforeClose: (guard) => onRegisterBeforeClose(entry.entryId, guard),
            })
          ) : (
            <View
              testID="overlay-detail-default-body"
              style={[styles.defaultBody, { padding: spacing.lg, gap: spacing.xs }]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                {titleText}
              </Text>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {entry.target.canonicalPath}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

export interface OverlayDetailHostProps {
  /** Optional navigation handler invoked when `"Open in <App>"` is pressed. */
  readonly onNavigateToApp?: (appId: AppId) => void;
  /** Optional per-kind renderers overriding the global renderer registry (handy in tests). */
  readonly renderers?: Partial<Record<BuiltLinkTargetKind, OverlayDetailRenderer>>;
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
}

/**
 * Mounted once inside `AppShell` (or standalone in tests) to display links
 * opened via `openInAppLink(...)` on top of the active screen without unmounting
 * it or losing its scroll position:
 * - Phones (`<768pt` or short side `<600pt`): full-screen sheet (`Phone look`)
 *   respecting top, bottom, left, and right safe-area insets with Back + `"Open in <App>"`.
 * - Tablets (`>=768pt` & short side `>=600pt`): large centered Flat Architectural modal
 *   sheet with Close + `"Open in <App>"` in Light & Dark modes.
 * - Velocity-preserving critically damped spring open/close transitions and swipe-to-dismiss.
 * - Stacks nested links and unwinds one at a time back to the exact scroll spot.
 */
export function OverlayDetailHost({
  onNavigateToApp,
  renderers,
  reduceMotion,
}: OverlayDetailHostProps) {
  const stack = useOverlayDetailStack();
  // Subscribe to dynamic renderer registrations so mounted overlays re-render if a screen registers late.
  useOverlayRendererRegistryVersion();

  if (stack.length === 0) {
    return null;
  }

  return (
    <OverlayDetailHostActive
      stack={stack}
      onNavigateToApp={onNavigateToApp}
      renderers={renderers}
      reduceMotion={reduceMotion}
    />
  );
}

interface OverlayDetailHostActiveProps extends OverlayDetailHostProps {
  readonly stack: readonly OverlayDetailEntry[];
}

function OverlayDetailHostActive({
  stack,
  onNavigateToApp,
  renderers,
  reduceMotion,
}: OverlayDetailHostActiveProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;
  const [initialReduceMotionMode] = useState(reduceMotionMode);

  const handleRegisterBeforeClose = useCallback(
    (entryId: string, guard: (() => boolean | Promise<boolean>) | null) => {
      if (guard) {
        overlayBeforeCloseGuards.set(entryId, guard);
      } else {
        overlayBeforeCloseGuards.delete(entryId);
      }
    },
    [],
  );

  const topEntry = stack[stack.length - 1]!;
  const topEntryId = topEntry.entryId;
  const isTabletSheet = !layout.isPhone && layout.windowWidth >= 768;
  const dismissDistance = Math.max(layout.windowHeight, 600);

  const translateY = useSharedValue(dismissDistance);
  const mountedSV = useSharedValue(true);
  const dismissingSV = useSharedValue(false);
  const confirmingSV = useSharedValue(false);
  const dragActiveSV = useSharedValue(false);
  const dragInScrollSV = useSharedValue(false);
  const effectiveDySV = useSharedValue(0);
  const scrollBaselineSV = useSharedValue(0);
  const touchInScrollSV = useSharedValue(false);
  const scrollOffsetSV = useSharedValue(0);
  const activeScrollIdSV = useSharedValue(-1);

  const [scrollGestures, setScrollGestures] = useState<readonly NativeScrollGesture[]>([]);
  const registerScrollGesture = useCallback((gesture: NativeScrollGesture) => {
    setScrollGestures((prev) => (prev.includes(gesture) ? prev : [...prev, gesture]));
    return () => {
      setScrollGestures((prev) => prev.filter((g) => g !== gesture));
    };
  }, []);

  // Spring in on initial open (`0 -> 1`); cancel animations cleanly on unmount.
  useEffect(() => {
    writeSV(mountedSV, true);
    writeSV(
      translateY,
      withSpring(0, {
        ...SHEET_OPEN_SPRING_CONFIG,
        reduceMotion: initialReduceMotionMode,
      }),
    );
    return () => {
      writeSV(mountedSV, false);
      cancelAnimation(translateY);
    };
  }, [initialReduceMotionMode, mountedSV, translateY]);

  // Reset drag/close flags when top entry switches within an already-open stack (e.g. 1 -> 2 or 2 -> 1).
  const prevTopEntryIdRef = useRef(topEntryId);
  useEffect(() => {
    if (prevTopEntryIdRef.current === topEntryId) {
      return;
    }
    prevTopEntryIdRef.current = topEntryId;
    writeSV(dismissingSV, false);
    writeSV(confirmingSV, false);
    writeSV(dragActiveSV, false);
    writeSV(dragInScrollSV, false);
    writeSV(effectiveDySV, 0);
    writeSV(scrollBaselineSV, 0);
    writeSV(touchInScrollSV, false);
    writeSV(scrollOffsetSV, 0);
    cancelAnimation(translateY);
    writeSV(translateY, 0);
  }, [
    confirmingSV,
    dismissingSV,
    dragActiveSV,
    dragInScrollSV,
    effectiveDySV,
    scrollBaselineSV,
    scrollOffsetSV,
    topEntryId,
    touchInScrollSV,
    translateY,
  ]);

  const runTopBeforeClose = useCallback(async (): Promise<boolean> => {
    const currentTop = getOverlayDetailStack()[getOverlayDetailStack().length - 1];
    if (!currentTop) {
      return true;
    }
    const guard = overlayBeforeCloseGuards.get(currentTop.entryId);
    if (!guard) {
      return true;
    }
    try {
      const allowed = await guard();
      return allowed !== false;
    } catch {
      return false;
    }
  }, []);

  const settleToRest = useCallback(
    (velocityY = 0) => {
      writeSV(
        translateY,
        withSpring(0, {
          ...SHEET_SETTLE_SPRING_CONFIG,
          velocity: clampSheetSettleVelocity(velocityY),
          reduceMotion: reduceMotionMode,
        }),
      );
    },
    [reduceMotionMode, translateY],
  );

  const commitPop = useCallback(
    (expectedEntryId: string) => {
      if (!mountedSV.value) {
        return;
      }
      writeSV(dismissingSV, false);
      const currentStack = getOverlayDetailStack();
      const currentTop = currentStack[currentStack.length - 1];
      if (!currentTop || currentTop.entryId !== expectedEntryId) {
        writeSV(translateY, 0);
        return;
      }
      popOverlayDetail();
    },
    [dismissingSV, mountedSV, translateY],
  );

  const animateOutThenPop = useCallback(
    (entryId: string, velocityY: number) => {
      if (dismissingSV.value) {
        return;
      }
      writeSV(dismissingSV, true);
      const closeVelocity = computeSheetCloseVelocity(velocityY);
      writeSV(
        translateY,
        withSpring(
          dismissDistance,
          {
            ...SHEET_CLOSE_SPRING_CONFIG,
            velocity: closeVelocity,
            reduceMotion: reduceMotionMode,
          },
          (finished) => {
            'worklet';
            if (finished) {
              scheduleOnRN(commitPop, entryId);
            } else {
              writeSV(dismissingSV, false);
            }
          },
        ),
      );
    },
    [commitPop, dismissDistance, dismissingSV, reduceMotionMode, translateY],
  );

  const requestDismiss = useCallback(
    (velocityY: number, animateWhenStacked: boolean) => {
      if (dismissingSV.value || confirmingSV.value) {
        return;
      }
      const currentStack = getOverlayDetailStack();
      const currentTop = currentStack[currentStack.length - 1];
      if (!currentTop) {
        return;
      }
      const shouldAnimateOut = animateWhenStacked || currentStack.length === 1;
      const guard = overlayBeforeCloseGuards.get(currentTop.entryId);

      const finish = () => {
        if (!mountedSV.value) {
          return;
        }
        if (shouldAnimateOut) {
          animateOutThenPop(currentTop.entryId, velocityY);
        } else {
          commitPop(currentTop.entryId);
        }
      };

      if (!guard) {
        finish();
        return;
      }

      if (animateWhenStacked) {
        // Spring back cleanly while the unsaved-changes/flush guard runs.
        settleToRest(0);
      }
      writeSV(confirmingSV, true);
      void runTopBeforeClose().then((allowed) => {
        writeSV(confirmingSV, false);
        if (!mountedSV.value) {
          return;
        }
        if (allowed) {
          finish();
        } else {
          settleToRest(0);
        }
      });
    },
    [
      animateOutThenPop,
      commitPop,
      confirmingSV,
      dismissingSV,
      mountedSV,
      runTopBeforeClose,
      settleToRest,
    ],
  );

  const handlePopOne = useCallback(() => {
    requestDismiss(0, false);
  }, [requestDismiss]);

  const handleGestureDismiss = useCallback(
    (velocityY: number) => {
      requestDismiss(velocityY, true);
    },
    [requestDismiss],
  );

  const overlaySwipeGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .withTestId(isTabletSheet ? 'overlay-detail-tablet-swipe-pan' : 'overlay-detail-phone-swipe-pan')
      .activeOffsetY(12)
      .failOffsetX([-24, 24]);

    if (scrollGestures.length > 0) {
      pan.simultaneousWithExternalGesture(...scrollGestures);
    }

    pan
      .onBegin(() => {
        'worklet';
        writeSV(effectiveDySV, 0);
        writeSV(scrollBaselineSV, 0);
        writeSV(dragActiveSV, false);
      })
      .onStart(() => {
        'worklet';
        if (dismissingSV.value || confirmingSV.value) {
          return;
        }
        writeSV(dragActiveSV, true);
        writeSV(dragInScrollSV, touchInScrollSV.value);
        cancelAnimation(translateY);
      })
      .onUpdate((event) => {
        'worklet';
        if (dismissingSV.value || confirmingSV.value) {
          return;
        }
        if (!dragActiveSV.value) {
          writeSV(dragActiveSV, true);
          writeSV(dragInScrollSV, touchInScrollSV.value);
          cancelAnimation(translateY);
        }
        let dy = Math.max(0, event.translationY);
        if (dragInScrollSV.value) {
          // Inside a coordinated ScrollView / FlatList: keep overlay anchored while content
          // is scrolled past the top, then transition smoothly into pull-down once scrollY <= 0.
          if (scrollOffsetSV.value > 0.5 && effectiveDySV.value <= 0.5) {
            writeSV(scrollBaselineSV, event.translationY);
            writeSV(effectiveDySV, 0);
            return;
          }
          dy = Math.max(0, event.translationY - scrollBaselineSV.value);
        }
        writeSV(effectiveDySV, dy);
        writeSV(translateY, dy);
      })
      .onEnd((event, success) => {
        'worklet';
        if (dismissingSV.value || confirmingSV.value || !dragActiveSV.value) {
          return;
        }
        writeSV(dragActiveSV, false);
        const dy = effectiveDySV.value;
        const velocityY = dragInScrollSV.value && dy === 0 ? 0 : event.velocityY;
        if (!success || !shouldDismissOverlayOnRelease(dy, velocityY)) {
          writeSV(
            translateY,
            withSpring(0, {
              ...SHEET_SETTLE_SPRING_CONFIG,
              velocity: clampSheetSettleVelocity(velocityY),
              reduceMotion: reduceMotionMode,
            }),
          );
          return;
        }
        scheduleOnRN(handleGestureDismiss, velocityY);
      })
      .onFinalize(() => {
        'worklet';
        writeSV(touchInScrollSV, false);
        writeSV(dragInScrollSV, false);
        if (!dragActiveSV.value) {
          return;
        }
        writeSV(dragActiveSV, false);
        if (!dismissingSV.value) {
          writeSV(
            translateY,
            withSpring(0, {
              ...SHEET_SETTLE_SPRING_CONFIG,
              reduceMotion: reduceMotionMode,
            }),
          );
        }
      });

    return pan;
  }, [
    confirmingSV,
    dismissingSV,
    dragActiveSV,
    dragInScrollSV,
    effectiveDySV,
    handleGestureDismiss,
    isTabletSheet,
    reduceMotionMode,
    scrollBaselineSV,
    scrollGestures,
    scrollOffsetSV,
    touchInScrollSV,
    translateY,
  ]);

  const scrollContextValue = useMemo<SwipeDismissScrollContextValue>(
    () => ({
      registerScrollGesture,
      touchInScrollSV,
      scrollOffsetSV,
      activeScrollIdSV,
      testID: 'overlay-detail',
    }),
    [activeScrollIdSV, registerScrollGesture, scrollOffsetSV, touchInScrollSV],
  );

  const overlayAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const travel = Math.max(1, dismissDistance);
    const progress = Math.min(1, Math.max(0, translateY.value / travel));
    return { opacity: 1 - progress };
  });

  const handleOpenInApp = useCallback(() => {
    if (!topEntry || topEntry.status === 'deleted') {
      return;
    }
    const promote = () => {
      const target: WorkspaceLinkTarget =
        topEntry.status === 'trashed' && topEntry.trashView
          ? { ...topEntry.target, appId: topEntry.trashView, view: 'trash' }
          : topEntry.target;
      closeAllOverlayDetails();
      onNavigateToApp?.(target.appId);
      emitOverlayOpenInApp(target);
    };
    const guard = overlayBeforeCloseGuards.get(topEntry.entryId);
    if (!guard) {
      promote();
      return;
    }
    void runTopBeforeClose().then((allowed) => {
      if (allowed) {
        promote();
      }
    });
  }, [topEntry, onNavigateToApp, runTopBeforeClose]);

  const handleOpenTrash = useCallback(
    (trashApp: OverlayTrashApp) => {
      if (!topEntry) {
        return;
      }
      const target: WorkspaceLinkTarget = {
        ...topEntry.target,
        appId: trashApp,
        view: 'trash',
      };
      closeAllOverlayDetails();
      onNavigateToApp?.(trashApp);
      emitOverlayOpenInApp(target);
    },
    [topEntry, onNavigateToApp],
  );

  const [tabletBottomGap, setTabletBottomGap] = useState(0);
  const tabletRootHeightRef = useRef(0);
  const tabletSheetBottomRef = useRef(0);

  const recomputeTabletBottomGap = useCallback(() => {
    const rootH = tabletRootHeightRef.current;
    const sheetBottom = tabletSheetBottomRef.current;
    if (rootH > 0 && sheetBottom > 0) {
      const next = Math.max(0, Math.round(rootH - sheetBottom));
      setTabletBottomGap((prev) => (prev === next ? prev : next));
    }
  }, []);

  // Android hardware Back unwinds one overlay detail at a time.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handlePopOne();
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [handlePopOne]);

  const appDef = getShellRouteDefinition(topEntry.target.appId);
  const titleText = topEntry.target.label ?? appDef.label;
  const openInAppLabel = `Open in ${appDef.label}`;

  // Render every entry in the overlay stack with lower entries hidden via `display: 'none'`
  // so popping back restores the lower overlay immediately without unmounting or re-fetching.
  const bodyContent = (
    <SwipeDismissScrollProvider value={scrollContextValue}>
      <View style={styles.bodyFill}>
        {stack.map((entry, idx) => (
          <OverlayStackLayer
            key={entry.entryId}
            entry={entry}
            isTop={idx === stack.length - 1}
            renderers={renderers}
            onOpenTrash={handleOpenTrash}
            onPopOne={handlePopOne}
            onRegisterBeforeClose={handleRegisterBeforeClose}
          />
        ))}
      </View>
    </SwipeDismissScrollProvider>
  );

  const headerBar = (
    <View
      testID="overlay-detail-header"
      style={[
        styles.header,
        {
          backgroundColor: colors.bgChrome,
          borderBottomColor: colors.borderHairline,
          paddingTop: isTabletSheet ? 0 : insets.top,
          paddingLeft: isTabletSheet ? spacing.sm : Math.max(spacing.sm, insets.left),
          paddingRight: isTabletSheet ? spacing.sm : Math.max(spacing.sm, insets.right),
        },
      ]}
    >
      <View style={styles.headerRow}>
        {isTabletSheet ? (
          <View style={styles.headerLeftCluster}>
            {stack.length > 1 ? (
              <Pressable
                testID="overlay-detail-back-button"
                onPress={handlePopOne}
                accessibilityRole="button"
                accessibilityLabel="Back"
                style={({ pressed }) => [
                  styles.headerButton,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <ArrowLeft size={18} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}
            <Pressable
              testID="overlay-detail-close-button"
              onPress={handlePopOne}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={({ pressed }) => [
                styles.headerButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <X size={18} color={colors.textPrimary} strokeWidth={1.9} />
            </Pressable>
          </View>
        ) : (
          <Pressable
            testID="overlay-detail-back-button"
            onPress={handlePopOne}
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={({ pressed }) => [
              styles.backButton,
              { borderRadius: radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <ArrowLeft size={18} color={colors.textPrimary} strokeWidth={1.9} />
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Back</Text>
          </Pressable>
        )}

        <Text
          testID="overlay-detail-title"
          numberOfLines={1}
          style={[
            typography.heading,
            styles.headerTitle,
            { color: colors.textPrimary },
          ]}
        >
          {titleText}
        </Text>

        {topEntry.status !== 'deleted' ? (
          <Pressable
            testID="overlay-detail-open-in-app"
            onPress={handleOpenInApp}
            accessibilityRole="button"
            accessibilityLabel={openInAppLabel}
            style={({ pressed }) => [
              styles.openInAppButton,
              {
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                borderColor: colors.borderHairline,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
            >
              {openInAppLabel}
            </Text>
            <ArrowUpRight size={14} color={colors.accentText} strokeWidth={2} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  if (isTabletSheet) {
    const tabletSurfaceStyle: ViewStyle = {
      backgroundColor: colors.bgCanvas,
      borderRadius: radii.none,
      borderWidth: 1,
      borderColor: colors.borderStrong,
    };

    return (
      <View
        testID="overlay-detail-host"
        accessibilityViewIsModal
        onLayout={(event) => {
          tabletRootHeightRef.current = event.nativeEvent.layout.height;
          recomputeTabletBottomGap();
        }}
        style={[
          styles.tabletOverlayRoot,
          {
            paddingTop: Math.max(24, insets.top),
            paddingBottom: Math.max(24, insets.bottom),
            paddingLeft: Math.max(24, insets.left),
            paddingRight: Math.max(24, insets.right),
          },
        ]}
      >
        <Animated.View
          pointerEvents="box-none"
          style={[
            styles.backdrop,
            { backgroundColor: colors.overlayScrim },
            backdropAnimatedStyle,
          ]}
        >
          <Pressable
            testID="overlay-detail-backdrop"
            onPress={handlePopOne}
            accessibilityRole="button"
            accessibilityLabel="Close sheet"
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
        <GestureDetector gesture={overlaySwipeGesture}>
          <Animated.View
            testID="overlay-detail-tablet-sheet"
            onLayout={(event) => {
              tabletSheetBottomRef.current =
                event.nativeEvent.layout.y + event.nativeEvent.layout.height;
              recomputeTabletBottomGap();
            }}
            style={[
              styles.tabletSheet,
              tabletSurfaceStyle,
              shadowTokenToStyle(shadows.shadowOverlay),
              overlayAnimatedStyle,
            ]}
          >
            <View
              style={[
                styles.tabletSheetInner,
                tabletSurfaceStyle.borderRadius
                  ? { borderRadius: tabletSurfaceStyle.borderRadius, overflow: 'hidden' }
                  : null,
              ]}
            >
              {headerBar}
              <BottomChromeInsetProvider
                height={tabletBottomGap > 0 ? tabletBottomGap : Math.max(24, insets.bottom)}
                consumesBottomSafeArea
              >
                <View
                  testID="overlay-detail-content"
                  style={[styles.contentArea, { backgroundColor: colors.bgCanvas }]}
                >
                  {bodyContent}
                </View>
              </BottomChromeInsetProvider>
            </View>
          </Animated.View>
        </GestureDetector>
      </View>
    );
  }

  return (
    <Animated.View
      testID="overlay-detail-host"
      accessibilityViewIsModal
      style={[
        styles.phoneOverlayRoot,
        overlayAnimatedStyle,
        {
          backgroundColor: colors.bgCanvas,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <GestureDetector gesture={overlaySwipeGesture}>
        <View testID="overlay-detail-phone-screen" style={styles.phoneScreen}>
          <View testID="overlay-detail-phone-swipe-handle">{headerBar}</View>
          <BottomChromeInsetProvider
            height={insets.bottom}
            consumesBottomSafeArea={insets.bottom > 0}
            isOverlayLayer
          >
            <View
              testID="overlay-detail-content"
              style={[
                styles.contentArea,
                {
                  paddingLeft: insets.left,
                  paddingRight: insets.right,
                },
              ]}
            >
              {bodyContent}
            </View>
          </BottomChromeInsetProvider>
        </View>
      </GestureDetector>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  phoneOverlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
  },
  phoneScreen: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'column',
  },
  tabletOverlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  tabletSheet: {
    width: '86%',
    maxWidth: 720,
    height: '84%',
    maxHeight: 820,
    minHeight: 420,
    zIndex: 41,
  },
  tabletSheetInner: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'column',
  },
  header: {
    borderBottomWidth: 1,
  },
  headerRow: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerLeftCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  headerButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  headerTitle: {
    flex: 1,
    minWidth: 0,
  },
  openInAppButton: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  contentArea: {
    flex: 1,
    minHeight: 0,
  },
  bodyFill: {
    flex: 1,
    minHeight: 0,
  },
  hiddenStackLayer: {
    display: 'none',
  },
  defaultBody: {
    flex: 1,
  },
  movedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
  },
  statusStateBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusIconWrap: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusMessageText: {
    textAlign: 'center',
    maxWidth: 320,
  },
  trashActionButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  chipBase: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderWidth: 1,
    gap: 6,
    maxWidth: '100%',
  },
  chipLabel: {
    flexShrink: 1,
  },
  deletedChip: {
    opacity: 0.7,
    alignSelf: 'center',
  },
  deletedChipLabel: {
    textDecorationLine: 'line-through',
  },
});
