import {
  AlertTriangle,
  ArrowLeft,
  Calendar as CalendarIcon,
  ExternalLink,
  Repeat,
  RotateCcw,
  Trash2,
  WifiOff,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type RefreshControlProps,
} from 'react-native';

import {
  formatWallDate,
  formatWallTime,
  instantToWallClock,
  projectToViewerWallClock,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

import {
  DEFAULT_CALENDAR_COLOR,
  buildCalendarSyncSettingsUrl,
  type CalendarSyncBannerInfo,
  type CalendarTrashItemResource,
} from './calendar-projection';

/* -------------------------------------------------------------------------- */
/* Non-blocking Sync Conflict banner linking to HTTPS-validated web Settings  */
/* -------------------------------------------------------------------------- */

export interface CalendarSyncConflictBannerProps {
  readonly banner: CalendarSyncBannerInfo;
  readonly instanceUrl: string | null | undefined;
  readonly onOpenWebSettings: (url: string) => void | Promise<void>;
  readonly testID?: string;
}

/**
 * Non-blocking banner surfaced above the Calendar work surface whenever a
 * `Sync Connection` has unresolved `Sync Conflict`s or requires attention.
 * Never blocks Calendar browsing; opens the HTTPS-validated web Settings page.
 */
export function CalendarSyncConflictBanner({
  banner,
  instanceUrl,
  onOpenWebSettings,
  testID = 'calendar-sync-conflict-banner',
}: CalendarSyncConflictBannerProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];

  const targetUrl = useMemo(
    () => buildCalendarSyncSettingsUrl(instanceUrl, banner.connectionId),
    [banner.connectionId, instanceUrl],
  );

  return (
    <View
      testID={testID}
      accessibilityRole="alert"
      style={[
        styles.syncBanner,
        {
          backgroundColor: colors.waitingSurface,
          borderBottomColor: colors.statusWarn,
          paddingHorizontal: metrics.contentPaddingHorizontal,
        },
      ]}
    >
      <AlertTriangle size={16} color={colors.statusWarn} strokeWidth={2} />
      <View style={styles.syncBannerText}>
        <Text
          numberOfLines={1}
          style={[typography.caption, styles.syncBannerHeadline, { color: colors.textPrimary }]}
        >
          {banner.headline}
        </Text>
        <Text
          numberOfLines={2}
          style={[typography.caption, { color: colors.textSecondary }]}
        >
          {banner.detail}
        </Text>
      </View>
      {targetUrl ? (
        <Pressable
          testID="calendar-sync-conflict-open-web"
          onPress={() => void onOpenWebSettings(targetUrl)}
          accessibilityRole="link"
          accessibilityLabel="Open web Settings to review Sync Conflicts"
          style={({ pressed }) => [
            styles.syncBannerBtn,
            {
              borderRadius: radii.sm,
              borderColor: colors.statusWarn,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Text style={[typography.caption, styles.syncBannerBtnLabel, { color: colors.textPrimary }]}>
            Open web Settings
          </Text>
          <ExternalLink size={12} color={colors.textPrimary} strokeWidth={2} />
        </Pressable>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Calendar Trash view                                                        */
/* -------------------------------------------------------------------------- */

export interface CalendarTrashViewProps {
  readonly items: readonly CalendarTrashItemResource[];
  readonly retentionDays: number;
  readonly timezone: string;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly isLoading: boolean;
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly refreshControl?: React.ReactElement;
  readonly onBack: () => void;
  readonly onRetry?: () => void;
  readonly onLoadMore?: () => void;
  readonly onRestore: (item: CalendarTrashItemResource) => void | Promise<void>;
  readonly onPermanentDelete: (item: CalendarTrashItemResource) => void | Promise<void>;
  readonly onEmptyTrash: () => void | Promise<void>;
  readonly testID?: string;
}

type ConfirmAction =
  | { readonly kind: 'item'; readonly item: CalendarTrashItemResource }
  | { readonly kind: 'all' };

function safeSwatch(color?: string | null): string {
  const trimmed = color?.trim() ?? '';
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_CALENDAR_COLOR;
}

function formatDeletedLabel(
  iso: string,
  timezone: string,
  dateTimePrefs: Partial<CalendarDateTimePreferences>,
): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso.slice(0, 10);
  }
  const day = instantToWallClock(parsed, timezone).slice(0, 10);
  return formatWallDate(day, dateTimePrefs, 'medium');
}

function formatTrashWhen(
  item: CalendarTrashItemResource,
  timezone: string,
  dateTimePrefs: Partial<CalendarDateTimePreferences>,
): string {
  const rawStart = item.starts_at?.trim() ?? '';
  if (!rawStart) {
    return '';
  }
  if (item.all_day || /^\d{4}-\d{2}-\d{2}$/.test(rawStart)) {
    return `${formatWallDate(rawStart.slice(0, 10), dateTimePrefs, 'medium')} · All day`;
  }
  const startWall = projectToViewerWallClock(rawStart, timezone);
  const datePart = formatWallDate(startWall.slice(0, 10), dateTimePrefs, 'medium');
  const startTime = formatWallTime(startWall, dateTimePrefs);
  if (item.ends_at?.trim()) {
    const endWall = projectToViewerWallClock(item.ends_at, timezone);
    const endTime = formatWallTime(endWall, dateTimePrefs);
    return `${datePart} · ${startTime} – ${endTime}`;
  }
  return `${datePart} · ${startTime}`;
}

/**
 * Calendar Trash view (#1118):
 * - Virtualized `FlatList` of soft-deleted Calendar events with retention-days notice
 * - Restore (`POST /api/v1/calendar/trash/{id}/restore`), permanent delete with confirmation
 *   (`DELETE /api/v1/calendar/trash/{id}`), and Empty Trash with confirmation
 *   (`POST /api/v1/calendar/trash/empty`)
 * - Honors all 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and `Phone look` in Light & Dark
 */
export function CalendarTrashView({
  items,
  retentionDays,
  timezone,
  dateTimePrefs,
  isLoading,
  hasMore = false,
  isLoadingMore = false,
  isOffline = false,
  busy = false,
  errorMessage = null,
  refreshControl,
  onBack,
  onRetry,
  onLoadMore,
  onRestore,
  onPermanentDelete,
  onEmptyTrash,
  testID = 'calendar-trash-view',
}: CalendarTrashViewProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCardSurface = metrics.itemUsesCard;
  const actionsDisabled = isOffline || busy;

  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  const handleAcceptConfirm = useCallback(async () => {
    if (!confirmAction) {
      return;
    }
    const action = confirmAction;
    setConfirmAction(null);
    if (action.kind === 'item') {
      await onPermanentDelete(action.item);
    } else {
      await onEmptyTrash();
    }
  }, [confirmAction, onEmptyTrash, onPermanentDelete]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<CalendarTrashItemResource>) => {
      const title = item.summary?.trim() || '(No title)';
      const when = formatTrashWhen(item, timezone, dateTimePrefs);
      const deleted = formatDeletedLabel(item.deleted_at, timezone, dateTimePrefs);
      const swatch = safeSwatch(item.calendar_color);

      return (
        <View
          testID={`calendar-trash-row-${item.id}`}
          style={[
            styles.row,
            isCardSurface
              ? {
                  marginHorizontal: spacing.md,
                  marginVertical: spacing.xs,
                  borderRadius: metrics.itemRadius,
                  borderWidth: 1,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgElevated,
                  padding: spacing.md,
                }
              : {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                  paddingHorizontal: metrics.contentPaddingHorizontal,
                  paddingVertical: spacing.md,
                },
          ]}
        >
          <View style={styles.rowMain}>
            <View style={styles.rowTitleLine}>
              <View style={[styles.swatch, { backgroundColor: swatch }]} />
              <Text
                numberOfLines={2}
                style={[typography.body, styles.rowTitle, { color: colors.textPrimary }]}
              >
                {title}
              </Text>
              {item.recurring ? (
                <View
                  style={[
                    styles.recurringBadge,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                    },
                  ]}
                >
                  <Repeat size={11} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[styles.badgeText, { color: colors.textSecondary }]}>
                    Recurring
                  </Text>
                </View>
              ) : null}
            </View>

            {when ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>{when}</Text>
            ) : null}

            <View style={styles.metaLine}>
              {item.calendar_name ? (
                <View style={styles.metaChip}>
                  <CalendarIcon size={11} color={colors.textMuted} strokeWidth={1.9} />
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    {item.calendar_name}
                  </Text>
                </View>
              ) : null}
              {item.location ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  · {item.location}
                </Text>
              ) : null}
              {deleted ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  · Deleted {deleted}
                </Text>
              ) : null}
            </View>
          </View>

          <View style={styles.rowActions}>
            <Pressable
              testID={`calendar-trash-restore-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => void onRestore(item)}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${title}`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Restore
              </Text>
            </Pressable>

            <Pressable
              testID={`calendar-trash-delete-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => setConfirmAction({ kind: 'item', item })}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${title} permanently`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Delete permanently
              </Text>
            </Pressable>
          </View>
        </View>
      );
    },
    [
      actionsDisabled,
      colors.accentText,
      colors.bgCanvas,
      colors.bgElevated,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.statusErr,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      isCardSurface,
      metrics.contentPaddingHorizontal,
      metrics.itemRadius,
      onRestore,
      radii.sm,
      radii.xs,
      spacing.md,
      spacing.xs,
      timezone,
      typography.body,
      typography.caption,
    ],
  );

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        { backgroundColor: isCardSurface ? colors.bgSubtle : colors.bgCanvas },
      ]}
    >
      {/* Header bar with Back to Calendar + Empty Trash */}
      <View
        style={[
          styles.headerBar,
          {
            backgroundColor: colors.bgCanvas,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Pressable
          testID="calendar-trash-back"
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back to Calendar"
          style={({ pressed }) => [
            styles.actionBtn,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <ArrowLeft size={14} color={colors.textPrimary} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
            Back to Calendar
          </Text>
        </Pressable>

        {items.length > 0 ? (
          <Pressable
            testID="calendar-trash-empty-button"
            disabled={actionsDisabled}
            onPress={() => setConfirmAction({ kind: 'all' })}
            accessibilityRole="button"
            accessibilityLabel="Empty Calendar Trash"
            accessibilityState={{ disabled: actionsDisabled }}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderRadius: radii.sm,
                borderColor: colors.statusErr,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: actionsDisabled ? 0.45 : 1,
              },
            ]}
          >
            <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
              Empty Trash
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Retention notice */}
      <View
        style={[
          styles.retentionBar,
          {
            backgroundColor: colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Trash2 size={14} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
          {`Items in Trash are permanently deleted after ${retentionDays} days.`}
        </Text>
      </View>

      {isOffline ? (
        <View
          testID="calendar-trash-offline"
          style={[
            styles.retentionBar,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            Connect to restore or permanently delete trashed events.
          </Text>
        </View>
      ) : null}

      {errorMessage ? (
        <View
          testID="calendar-trash-error"
          accessibilityRole="alert"
          style={[
            styles.retentionBar,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
            {errorMessage}
          </Text>
          {onRetry ? (
            <Pressable
              testID="calendar-trash-retry"
              onPress={onRetry}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                { borderRadius: radii.sm, borderColor: colors.borderStrong },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                Try again
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Inline destructive confirmation card */}
      {confirmAction ? (
        <View
          testID={
            confirmAction.kind === 'all'
              ? 'calendar-trash-empty-confirm'
              : 'calendar-trash-delete-confirm'
          }
          accessibilityRole="alert"
          style={[
            styles.confirmCard,
            {
              marginHorizontal: metrics.contentPaddingHorizontal,
              marginTop: spacing.sm,
              borderRadius: radii.md,
              borderColor: colors.statusErr,
              backgroundColor: colors.bgElevated,
              padding: spacing.md,
            },
          ]}
        >
          <Text style={[typography.secondary, { color: colors.textPrimary, fontWeight: '600' }]}>
            {confirmAction.kind === 'all' ? 'Empty Calendar Trash?' : 'Delete permanently?'}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {confirmAction.kind === 'all'
              ? 'Every event in Calendar Trash will be permanently deleted. This cannot be undone.'
              : `"${confirmAction.item.summary?.trim() || '(No title)'}" will be removed permanently. This cannot be undone.`}
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              testID="calendar-trash-confirm-cancel"
              onPress={() => setConfirmAction(null)}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
            </Pressable>
            <Pressable
              testID="calendar-trash-confirm-accept"
              onPress={() => void handleAcceptConfirm()}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.statusErr,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                {confirmAction.kind === 'all' ? 'Empty Trash' : 'Delete permanently'}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Body */}
      {isLoading && items.length === 0 ? (
        <View style={styles.centeredState}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            Loading Trash…
          </Text>
        </View>
      ) : items.length === 0 ? (
        <View testID="calendar-trash-empty" style={styles.centeredState}>
          <Trash2 size={28} color={colors.textMuted} strokeWidth={1.6} />
          <Text style={[typography.body, { color: colors.textPrimary, fontWeight: '600' }]}>
            Trash is empty.
          </Text>
          <Text style={[typography.caption, styles.emptySubtext, { color: colors.textSecondary }]}>
            {`Deleted events stay here for ${retentionDays} days before being permanently removed.`}
          </Text>
        </View>
      ) : (
        <FlatList
          testID="calendar-trash-list"
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
          onEndReached={() => {
            if (hasMore && !isLoadingMore) {
              onLoadMore?.();
            }
          }}
          onEndReachedThreshold={0.4}
          ListFooterComponent={
            isLoadingMore ? (
              <View testID="calendar-trash-loading-more" style={styles.footerWrap}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Loading more trashed events…
                </Text>
              </View>
            ) : hasMore && onLoadMore ? (
              <View style={styles.footerWrap}>
                <Pressable
                  testID="calendar-trash-load-more"
                  onPress={onLoadMore}
                  accessibilityRole="button"
                  accessibilityLabel="Load more trashed events"
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    Load more
                  </Text>
                </Pressable>
              </View>
            ) : undefined
          }
          removeClippedSubviews={false}
          contentContainerStyle={styles.listContent}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  syncBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  syncBannerText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  syncBannerHeadline: {
    fontWeight: '600',
  },
  syncBannerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  syncBannerBtnLabel: {
    fontWeight: '600',
  },
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  retentionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  confirmCard: {
    borderWidth: 1,
    gap: 8,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  centeredState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 24,
  },
  emptySubtext: {
    textAlign: 'center',
  },
  listContent: {
    paddingVertical: 6,
    paddingBottom: 24,
  },
  row: {
    gap: 10,
  },
  rowMain: {
    gap: 4,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  swatch: {
    width: 10,
    height: 10,
    borderRadius: 3,
  },
  rowTitle: {
    fontWeight: '600',
    flexShrink: 1,
  },
  recurringBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metaChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  footerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
  },
});
