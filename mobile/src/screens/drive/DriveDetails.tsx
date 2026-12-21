import type { OutpostApiClient } from '@outpost/api-client';
import { ArrowDownToLine, Link2, ListPlus, Pencil, Share2, X } from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  flattenShareLinkPages,
  isActiveShareLink,
  shareLinkDisplayName,
  useShareLinksAvailable,
  useShareLinksQuery,
} from '@/shares';

import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces';
import { TagPillList } from '@/tags';
import { chromeMetrics, useTheme } from '@/theme';

import { LinkedTasksSection } from '../tasks/LinkedTasksSection';

import { DriveItemIcon } from './DriveItemViews';
import {
  canAddToTasks,
  formatDriveDate,
  formatDriveSize,
  NEEDS_CONNECTION,
  pluralize,
  type DriveItem,
} from './drive-logic';

/** A live (not trashed) Drive item, for the Share Links feature check. */
const LIVE_SHARE_TARGET = {} as const;

export interface DriveDetailsContentProps {
  readonly item: DriveItem;
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly isAvailableOffline: boolean;
  readonly onEditTags: (item: DriveItem) => void;
  readonly onShare: (item: DriveItem) => void;
  /** Opens native OS share sheet (`expo-sharing`) for files. */
  readonly onShareFile?: (item: DriveItem) => void;
  readonly shareFileBusy?: boolean;
  readonly onAddToTasks: (item: DriveItem) => void;
  readonly onToggleAvailableOffline: (item: DriveItem) => void;
  readonly onTagPress?: (tag: string) => void;
  readonly testID?: string;
}

function SectionHeading({ title, action }: { readonly title: string; readonly action?: React.ReactNode }) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  return (
    <View style={styles.sectionHeading}>
      <Text style={[typography.micro, styles.headingText, { color: colors.textMuted }]}>{title}</Text>
      {action}
    </View>
  );
}

function SmallButton({
  label,
  icon,
  onPress,
  disabled,
  testID,
}: {
  readonly label: string;
  readonly icon: (color: string) => React.ReactNode;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly testID: string;
}) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const tint = disabled ? colors.textMuted : colors.accentText;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [
        styles.smallButton,
        { borderRadius: radii.sm },
        pressed && !disabled && { backgroundColor: colors.bgHover },
      ]}
    >
      {icon(tint)}
      <Text style={[typography.caption, { color: tint, fontWeight: '600' }]}>{label}</Text>
    </Pressable>
  );
}

function MetaRow({
  label,
  value,
  testID,
}: {
  readonly label: string;
  readonly value: string;
  readonly testID?: string;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  if (!value) {
    return null;
  }
  return (
    <View style={styles.metaRow}>
      <Text style={[typography.caption, styles.metaLabel, { color: colors.textMuted }]}>{label}</Text>
      <Text testID={testID} selectable style={[typography.secondary, styles.flex, { color: colors.textPrimary }]}>
        {value}
      </Text>
    </View>
  );
}

/** Metadata, `#tag`s, active Share Links and Linked Tasks for one Drive item. */
export function DriveDetailsContent({
  item,
  apiClient,
  isOffline,
  isAvailableOffline,
  onEditTags,
  onShare,
  onShareFile,
  shareFileBusy = false,
  onAddToTasks,
  onToggleAvailableOffline,
  onTagPress,
  testID = 'drive-details',
}: DriveDetailsContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  // Hidden when the Admin turns Share Links off (`features.share_links`).
  const sharingAvailable = useShareLinksAvailable(LIVE_SHARE_TARGET);
  const sharesQuery = useShareLinksQuery({
    itemId: item.id,
    apiClient,
    enabled: !isOffline && sharingAvailable,
  });
  const activeLinks = flattenShareLinkPages(sharesQuery.data).filter(isActiveShareLink);
  const explicitTags = item.explicit_tags ?? item.tags ?? [];
  const contentTags = (item.content_tags ?? []).filter((tag) => !explicitTags.includes(tag));
  const isFile = canAddToTasks(item);

  return (
    <View testID={testID} style={{ gap: spacing.lg }}>
      <View style={styles.titleRow}>
        <View style={[styles.iconTile, { borderRadius: radii.md, backgroundColor: colors.bgSubtle }]}>
          <DriveItemIcon item={item} size={26} strokeWidth={1.6} />
        </View>
        <View style={styles.flex}>
          <Text testID={`${testID}-name`} style={[typography.heading, { color: colors.textPrimary }]}>
            {item.name}
          </Text>
          <Text numberOfLines={2} style={[typography.caption, { color: colors.textMuted }]}>
            {item.path}
          </Text>
        </View>
      </View>

      <View style={{ gap: spacing.xs }}>
        <MetaRow label="Kind" value={item.kind === 'folder' ? 'Folder' : 'File'} />
        {item.kind === 'folder' ? (
          <MetaRow
            label="Contains"
            value={typeof item.item_count === 'number' ? pluralize(item.item_count, 'item', 'items') : ''}
          />
        ) : (
          <MetaRow label="Size" value={formatDriveSize(item.size_bytes)} testID={`${testID}-size`} />
        )}
        <MetaRow label="Modified" value={formatDriveDate(item.modified_at)} />
        <MetaRow label="Starred" value={item.starred ? 'Yes' : ''} />
        <MetaRow label="Hidden" value={item.hidden ? 'Shown only with hidden files' : ''} />
      </View>

      <View style={{ gap: spacing.xs }}>
        <Pressable
          testID={`${testID}-offline`}
          onPress={() => onToggleAvailableOffline(item)}
          accessibilityRole="switch"
          accessibilityState={{ checked: isAvailableOffline }}
          accessibilityLabel="Available Offline"
          style={({ pressed }) => [
            styles.offlineRow,
            {
              borderRadius: radii.sm,
              borderColor: isAvailableOffline ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: isAvailableOffline ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <ArrowDownToLine size={16} color={isAvailableOffline ? colors.accentText : colors.textSecondary} />
          <Text style={[typography.body, styles.flex, { color: colors.textPrimary }]}>Available Offline</Text>
          <Text
            style={[
              typography.caption,
              {
                color: isAvailableOffline ? colors.accentText : colors.textMuted,
              },
            ]}
          >
            {isAvailableOffline ? 'On' : 'Off'}
          </Text>
        </Pressable>

        {isFile && onShareFile ? (
          <Pressable
            testID={`${testID}-share-file`}
            onPress={() => onShareFile(item)}
            disabled={shareFileBusy}
            accessibilityRole="button"
            accessibilityLabel="Share file…"
            accessibilityState={{ busy: shareFileBusy, disabled: shareFileBusy }}
            style={({ pressed }) => [
              styles.offlineRow,
              {
                borderRadius: radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed && !shareFileBusy ? colors.bgHover : 'transparent',
                opacity: shareFileBusy ? 0.6 : 1,
              },
            ]}
          >
            {shareFileBusy ? (
              <ActivityIndicator size="small" color={colors.accentText} />
            ) : (
              <Share2 size={16} color={colors.textSecondary} />
            )}
            <Text style={[typography.body, styles.flex, { color: colors.textPrimary }]}>Share file…</Text>
          </Pressable>
        ) : null}
      </View>

      <View testID={`${testID}-tags`}>
        <SectionHeading
          title="Tags"
          action={
            <SmallButton
              testID={`${testID}-edit-tags`}
              label="Edit"
              disabled={isOffline}
              icon={(color) => <Pencil size={13} color={color} />}
              onPress={() => onEditTags(item)}
            />
          }
        />
        {explicitTags.length > 0 || contentTags.length > 0 ? (
          <View style={{ gap: spacing.xs }}>
            {explicitTags.length > 0 ? (
              <TagPillList
                tags={explicitTags}
                interactive={Boolean(onTagPress)}
                onTagPress={onTagPress}
                pillTestIDPrefix={`${testID}-tag-`}
              />
            ) : null}
            {contentTags.length > 0 ? (
              <>
                <Text style={[typography.caption, { color: colors.textMuted }]}>From the file’s text</Text>
                <TagPillList tags={contentTags} interactive={Boolean(onTagPress)} onTagPress={onTagPress} />
              </>
            ) : null}
          </View>
        ) : (
          <Text style={[typography.caption, { color: colors.textMuted }]}>No tags.</Text>
        )}
        {isOffline ? <Text style={[typography.caption, { color: colors.textMuted }]}>{NEEDS_CONNECTION}</Text> : null}
      </View>

      {sharingAvailable ? (
        <View testID={`${testID}-shares`}>
          <SectionHeading
            title="Share Links"
            action={
              <SmallButton
                testID={`${testID}-share`}
                label={activeLinks.length > 0 ? 'Manage' : 'Share Link'}
                disabled={isOffline}
                icon={(color) => <Link2 size={13} color={color} />}
                onPress={() => onShare(item)}
              />
            }
          />
          {isOffline ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>{NEEDS_CONNECTION}</Text>
          ) : sharesQuery.isLoading ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>Loading…</Text>
          ) : activeLinks.length === 0 ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>Not shared.</Text>
          ) : (
            activeLinks.map((link) => (
              <View key={link.id} testID={`${testID}-share-${link.id}`} style={styles.shareRow}>
                <Link2 size={14} color={colors.accentText} />
                <View style={styles.flex}>
                  <Text numberOfLines={1} style={[typography.secondary, { color: colors.textPrimary }]}>
                    {shareLinkDisplayName(link)}
                  </Text>
                  <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
                    {[
                      link.password_protected ? 'Password' : null,
                      link.expires_at ? `Expires ${formatDriveDate(link.expires_at)}` : 'No expiry',
                      pluralize(link.view_count, 'view', 'views'),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
              </View>
            ))
          )}
        </View>
      ) : null}

      {isFile ? (
        <LinkedTasksSection
          kind="file"
          targetId={item.id}
          hideWhenEmpty={false}
          heading="Linked tasks"
          emptyText="No linked tasks."
          apiClient={apiClient}
          isOffline={isOffline}
          testID={`${testID}-linked-tasks`}
          headerAction={
            <SmallButton
              testID={`${testID}-add-to-tasks`}
              label="Add to Tasks"
              icon={(color) => <ListPlus size={13} color={color} />}
              onPress={() => onAddToTasks(item)}
            />
          }
        />
      ) : null}
    </View>
  );
}

/** Phone and narrow tablet: Details in a swipe-down sheet. */
export function DriveDetailsSheet({
  visible,
  onDismiss,
  ...content
}: Omit<DriveDetailsContentProps, 'item'> & {
  readonly item: DriveItem | null;
  readonly visible: boolean;
  readonly onDismiss: () => void;
}) {
  const { theme } = useTheme();
  const { spacing } = theme;
  return (
    <SwipeDismissSheet
      visible={visible && content.item !== null}
      onDismiss={onDismiss}
      testID="drive-details-sheet"
      detents={[460, 'max']}
      tabletMaxWidth={520}
    >
      <SwipeDismissSheetScrollView
        contentContainerStyle={{
          padding: spacing.lg,
          paddingBottom: spacing.xl,
        }}
      >
        {content.item ? <DriveDetailsContent {...content} item={content.item} /> : null}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

/** Wide tablets: Details as a right-hand panel. */
export function DriveDetailsPanel({
  item,
  onClose,
  emptyMessage = 'Select a file or folder to see its details.',
  ...content
}: Omit<DriveDetailsContentProps, 'item'> & {
  readonly item: DriveItem | null;
  readonly onClose: () => void;
  readonly emptyMessage?: string;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  return (
    <View testID="drive-details-panel" style={styles.flex}>
      <View
        style={[
          styles.panelHeader,
          {
            paddingHorizontal: spacing.md,
            borderBottomColor: colors.borderHairline,
          },
        ]}
      >
        <Text style={[typography.bodySemibold, styles.flex, { color: colors.textPrimary }]}>Details</Text>
        <Pressable
          testID="drive-details-panel-close"
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Hide details"
          style={({ pressed }) => [
            styles.iconButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <X size={18} color={colors.textSecondary} />
        </Pressable>
      </View>
      {item ? (
        <ScrollView
          contentContainerStyle={{
            padding: spacing.lg,
            paddingBottom: spacing.xl,
          }}
        >
          <DriveDetailsContent {...content} item={item} />
        </ScrollView>
      ) : (
        <View style={[styles.emptyPanel, { padding: spacing.lg }]}>
          <Text style={[typography.secondary, styles.center, { color: colors.textMuted }]}>{emptyMessage}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  center: {
    textAlign: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  iconTile: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 12,
  },
  metaLabel: {
    width: 76,
  },
  sectionHeading: {
    minHeight: 32,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  headingText: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  smallButton: {
    minHeight: 32,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  offlineRow: {
    minHeight: chromeMetrics.touchTargetMin,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  shareRow: {
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  panelHeader: {
    minHeight: 48,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyPanel: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
