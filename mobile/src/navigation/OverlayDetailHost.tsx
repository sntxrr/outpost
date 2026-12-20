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
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '../core';
import { useResponsiveLayout } from '../layout';
import { CALENDAR_QUERY_KEYS } from '../screens/calendar/query-keys';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { CacheStore } from '../storage';
import { shadowTokenToStyle } from '../surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { getShellRouteDefinition, type AppId } from './apps';
import {
  OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
  closeAllOverlayDetails,
  emitOverlayOpenInApp,
  getOverlayDetailRenderer,
  isBuiltLinkTargetKind,
  openInAppLink,
  popOverlayDetail,
  registerOverlayDetailRenderer,
  resolveCalendarEventOverlayTarget,
  resolveTaskOverlayTarget,
  updateOverlayDetailStatus,
  useOverlayDetailStack,
  useOverlayRendererRegistryVersion,
  type BuiltLinkTargetKind,
  type OverlayCalendarEventDocument,
  type OverlayDetailEntry,
  type OverlayDetailRenderProps,
  type OverlayDetailRenderer,
  type OverlayTaskResource,
  type WorkspaceLinkTarget,
} from './link-router';

export interface UnbuiltAppLinkChipProps {
  /** Unbuilt Wave 3 App targeted by the link (`notes`, `drive`). */
  readonly appId: AppId;
  /** Human-readable item label (e.g. note title, file name). */
  readonly label: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Shared read-only chip helper for links targeting unbuilt Wave 3 Apps
 * (Notes, Drive files).
 *
 * Renders as a plain non-interactive chip (`View`, no `onPress`) so links to
 * future-wave Apps display cleanly without broken taps.
 */
export function UnbuiltAppLinkChip({
  appId,
  label,
  style,
  testID,
}: UnbuiltAppLinkChipProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const appDef = getShellRouteDefinition(appId);
  const Icon = appDef.icon;

  return (
    <View
      testID={testID ?? `unbuilt-app-link-chip-${appId}`}
      accessible
      accessibilityRole="text"
      accessibilityLabel={`${label} (${appDef.label})`}
      style={[
        styles.unbuiltChip,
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
        style={[typography.caption, styles.unbuiltChipLabel, { color: colors.textSecondary }]}
      >
        {label}
      </Text>
    </View>
  );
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
        styles.unbuiltChip,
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
          styles.unbuiltChipLabel,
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
      return 'file';
  }
}

function OverlayStatusNotice({
  entry,
  onOpenTrash,
}: {
  readonly entry: OverlayDetailEntry;
  readonly onOpenTrash?: (trashApp: 'calendar' | 'tasks') => void;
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
      if (link.kind === 'note' || link.kind === 'file') {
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
        onPressTag={handlePressTag}
        onTaskDeleted={handleTaskDeleted}
      />
    </Suspense>
  );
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

const OVERLAY_TOAST_AUTO_DISMISS_MS = 4_000;

function OverlayStackLayer({
  entry,
  isTop,
  renderers,
  onOpenTrash,
  onPopOne,
}: {
  readonly entry: OverlayDetailEntry;
  readonly isTop: boolean;
  readonly renderers?: Partial<Record<BuiltLinkTargetKind, OverlayDetailRenderer>>;
  readonly onOpenTrash: (trashApp: 'calendar' | 'tasks') => void;
  readonly onPopOne: () => void;
}) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const [dismissedToastText, setDismissedToastText] = useState<string | null>(null);

  const activeToast =
    entry.toastMessage && entry.toastMessage !== dismissedToastText
      ? entry.toastMessage
      : null;

  useEffect(() => {
    if (!activeToast) {
      return;
    }
    const timer = setTimeout(() => {
      setDismissedToastText(activeToast);
    }, OVERLAY_TOAST_AUTO_DISMISS_MS);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    return () => {
      clearTimeout(timer);
    };
  }, [activeToast]);

  const appDef = getShellRouteDefinition(entry.target.appId);
  const titleText = entry.target.label ?? appDef.label;

  const renderer =
    (isBuiltLinkTargetKind(entry.target.kind)
      ? renderers?.[entry.target.kind]
      : undefined) ?? getOverlayDetailRenderer(entry.target.kind);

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
      {activeToast ? (
        <View
          testID="overlay-detail-toast"
          style={[
            styles.toastBanner,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          {entry.status === 'trashed' ? (
            <Trash2 size={14} color={colors.textSecondary} strokeWidth={1.85} />
          ) : (
            <AlertCircle size={14} color={colors.textSecondary} strokeWidth={1.85} />
          )}
          <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
            {activeToast}
          </Text>
        </View>
      ) : null}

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
}

/**
 * Mounted once inside `AppShell` (or standalone in tests) to display links
 * opened via `openInAppLink(...)` on top of the active screen without unmounting
 * it or losing its scroll position:
 * - Phones (`<768pt` or short side `<600pt`): full-screen sheet (`Phone look`)
 *   respecting top, bottom, left, and right safe-area insets with Back + `"Open in <App>"`.
 * - Tablets (`>=768pt` & short side `>=600pt`): large centered modal sheet with Close +
 *   `"Open in <App>"`, honoring all 3 Surface styles (`inset`, `hybrid`, `flat`) in Light & Dark modes.
 * - Stacks nested links and unwinds one at a time back to the exact scroll spot.
 */
export function OverlayDetailHost({
  onNavigateToApp,
  renderers,
}: OverlayDetailHostProps) {
  const stack = useOverlayDetailStack();
  // Subscribe to dynamic renderer registrations so mounted overlays re-render if a screen registers late.
  useOverlayRendererRegistryVersion();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;

  const handlePopOne = useCallback(() => {
    popOverlayDetail();
  }, []);

  const topEntry = stack[stack.length - 1] ?? null;

  const handleOpenInApp = useCallback(() => {
    if (!topEntry || topEntry.status === 'deleted') {
      return;
    }
    const target: WorkspaceLinkTarget =
      topEntry.status === 'trashed' && topEntry.trashView
        ? { ...topEntry.target, appId: topEntry.trashView, view: 'trash' }
        : topEntry.target;
    closeAllOverlayDetails();
    onNavigateToApp?.(target.appId);
    emitOverlayOpenInApp(target);
  }, [topEntry, onNavigateToApp]);

  const handleOpenTrash = useCallback(
    (trashApp: 'calendar' | 'tasks') => {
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

  // Android hardware Back unwinds one overlay detail at a time.
  useEffect(() => {
    if (stack.length === 0) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      popOverlayDetail();
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [stack.length]);

  if (!topEntry) {
    return null;
  }

  const isTabletSheet = !layout.isPhone && layout.windowWidth >= 768;
  const appDef = getShellRouteDefinition(topEntry.target.appId);
  const titleText = topEntry.target.label ?? appDef.label;
  const openInAppLabel = `Open in ${appDef.label}`;

  // Render every entry in the overlay stack with lower entries hidden via `display: 'none'`
  // so popping back restores the lower overlay immediately without unmounting or re-fetching.
  const bodyContent = (
    <View style={styles.bodyFill}>
      {stack.map((entry, idx) => (
        <OverlayStackLayer
          key={entry.entryId}
          entry={entry}
          isTop={idx === stack.length - 1}
          renderers={renderers}
          onOpenTrash={handleOpenTrash}
          onPopOne={handlePopOne}
        />
      ))}
    </View>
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
    const tabletSurfaceStyle: ViewStyle =
      surface === 'inset'
        ? {
            backgroundColor: colors.bgElevated,
            borderRadius: radii.lg,
            borderWidth: 1,
            borderColor: colors.borderHairline,
          }
        : surface === 'hybrid'
          ? {
              backgroundColor: colors.bgCanvas,
              borderRadius: radii.sheet,
              borderWidth: 1,
              borderColor: colors.borderHairline,
            }
          : {
              backgroundColor: colors.bgCanvas,
              borderRadius: radii.none,
              borderWidth: 1,
              borderColor: colors.borderStrong,
            };

    return (
      <View
        testID="overlay-detail-host"
        accessibilityViewIsModal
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
        <Pressable
          testID="overlay-detail-backdrop"
          onPress={handlePopOne}
          accessibilityRole="button"
          accessibilityLabel="Close sheet"
          style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          testID="overlay-detail-tablet-sheet"
          style={[
            styles.tabletSheet,
            tabletSurfaceStyle,
            shadowTokenToStyle(shadows.shadowOverlay),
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
            <View
              testID="overlay-detail-content"
              style={[styles.contentArea, { backgroundColor: colors.bgCanvas }]}
            >
              {bodyContent}
            </View>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View
      testID="overlay-detail-host"
      accessibilityViewIsModal
      style={[
        styles.phoneOverlayRoot,
        {
          backgroundColor: colors.bgCanvas,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <View testID="overlay-detail-phone-screen" style={styles.phoneScreen}>
        {headerBar}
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
      </View>
    </View>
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
  toastBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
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
  unbuiltChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderWidth: 1,
    gap: 6,
    maxWidth: '100%',
  },
  unbuiltChipLabel: {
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
