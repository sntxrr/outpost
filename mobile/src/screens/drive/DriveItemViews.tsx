import {
  ArrowDownToLine,
  Check,
  Ellipsis,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Star,
  Trash2,
} from 'lucide-react-native';
import React, { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { SwipeableRow, type SwipeableRowAction } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { describeDriveItem, driveItemExtension, type DriveItem } from './drive-logic';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp', 'svg', 'tif', 'tiff']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg', 'opus']);
const ARCHIVE_EXT = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar']);
const SHEET_EXT = new Set(['csv', 'tsv', 'xls', 'xlsx', 'numbers', 'ods']);
const CODE_EXT = new Set(['js', 'ts', 'tsx', 'jsx', 'json', 'go', 'py', 'rb', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'css', 'html', 'yml', 'yaml', 'toml', 'sh', 'sql']);
const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'pages', 'rtf', 'odt', 'key', 'ppt', 'pptx']);

export type DriveItemIconKind = 'folder' | 'image' | 'video' | 'audio' | 'archive' | 'sheet' | 'code' | 'text' | 'file';

/** What kind of icon a Drive item gets, from its kind and extension. */
export function driveItemIconKind(item: Pick<DriveItem, 'kind' | 'name'>): DriveItemIconKind {
  if (item.kind === 'folder') {
    return 'folder';
  }
  const ext = driveItemExtension(item);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (ARCHIVE_EXT.has(ext)) return 'archive';
  if (SHEET_EXT.has(ext)) return 'sheet';
  if (CODE_EXT.has(ext)) return 'code';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'file';
}

/** Lucide icon for a Drive item (folders tinted with the accent). */
export function DriveItemIcon({
  item,
  size,
  strokeWidth,
}: {
  readonly item: Pick<DriveItem, 'kind' | 'name'>;
  readonly size: number;
  readonly strokeWidth?: number;
}) {
  const { theme } = useTheme();
  const color = item.kind === 'folder' ? theme.colors.accentText : theme.colors.textSecondary;
  const props = { size, color, strokeWidth };
  switch (driveItemIconKind(item)) {
    case 'folder':
      return <Folder {...props} />;
    case 'image':
      return <FileImage {...props} />;
    case 'video':
      return <FileVideo {...props} />;
    case 'audio':
      return <FileAudio {...props} />;
    case 'archive':
      return <FileArchive {...props} />;
    case 'sheet':
      return <FileSpreadsheet {...props} />;
    case 'code':
      return <FileCode {...props} />;
    case 'text':
      return <FileText {...props} />;
    default:
      return <File {...props} />;
  }
}

export interface DriveItemViewProps {
  readonly item: DriveItem;
  readonly isAvailableOffline: boolean;
  readonly selectionMode: boolean;
  readonly selected: boolean;
  /** Highlighted by a route `select` param or as the Details target on tablets. */
  readonly highlighted?: boolean;
  readonly onPress: (item: DriveItem) => void;
  readonly onLongPress: (item: DriveItem) => void;
  readonly onOpenMenu: (item: DriveItem) => void;
}

/** Screen readers hear the badges too: starred and Available Offline are part of the row's label. */
function driveItemAccessibilityLabel(item: DriveItem, isAvailableOffline: boolean, detail?: string): string {
  const parts = [item.name, item.kind === 'folder' ? 'folder' : 'file'];
  if (item.starred) parts.push('starred');
  if (isAvailableOffline) parts.push('available offline');
  if (detail) parts.push(detail);
  return parts.join(', ');
}

function Badges({ item, isAvailableOffline }: { readonly item: DriveItem; readonly isAvailableOffline: boolean }) {
  const { theme } = useTheme();
  const { colors } = theme;
  return (
    <View style={styles.badges}>
      {item.starred ? (
        <View testID={`drive-item-${item.id}-starred`}>
          <Star size={13} color={colors.statusWarn} fill={colors.statusWarn} />
        </View>
      ) : null}
      {isAvailableOffline ? (
        <View testID={`drive-item-${item.id}-offline`}>
          <ArrowDownToLine size={13} color={colors.accentText} strokeWidth={2.2} />
        </View>
      ) : null}
    </View>
  );
}

function SelectionCheck({ selected }: { readonly selected: boolean }) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  return (
    <View
      style={[
        styles.check,
        {
          borderRadius: radii.xs,
          borderColor: selected ? colors.accent : colors.borderStrong,
          backgroundColor: selected ? colors.accent : 'transparent',
        },
      ]}
    >
      {selected ? <Check size={13} color={colors.accentFg} strokeWidth={3} /> : null}
    </View>
  );
}

export interface DriveListRowProps extends DriveItemViewProps {
  /** Swipe right: toggle `Available Offline`. Return `false` to restore when removing in Offline scope. */
  readonly onToggleAvailableOffline?: (item: DriveItem) => void | boolean | Promise<void | boolean>;
  /** Swipe left: Move to Trash (`undefined` hides the action, e.g. in Trash-less views). Return `false` to restore collapsed row. */
  readonly onTrash?: (item: DriveItem) => void | boolean | Promise<void | boolean>;
  readonly trashDisabled?: boolean;
  /** `true` in the Offline view so unmarking removes the row smoothly. */
  readonly removeOnUnmarkOffline?: boolean;
  /** Identity/version key passed to `SwipeableRow.resetKey` so Undo/restore resets collapse cleanly. */
  readonly resetKey?: string | number;
}

/** One Drive row with fluid swipes (right = Available Offline, left = removing Move to Trash). */
export const DriveListRow = memo(function DriveListRow({
  item,
  isAvailableOffline,
  selectionMode,
  selected,
  highlighted = false,
  onPress,
  onLongPress,
  onOpenMenu,
  onToggleAvailableOffline,
  onTrash,
  trashDisabled = false,
  removeOnUnmarkOffline = false,
  resetKey,
}: DriveListRowProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography, radii } = theme;

  const rightActions: SwipeableRowAction[] = onToggleAvailableOffline
    ? [
        {
          key: 'offline',
          label: isAvailableOffline ? 'Remove offline' : 'Make offline',
          shortLabel: isAvailableOffline ? 'Online only' : 'Offline',
          tone: 'accent',
          kind: removeOnUnmarkOffline && isAvailableOffline ? 'removing' : 'in-place',
          icon: (color) => <ArrowDownToLine size={18} color={color} />,
          accessibilityLabel: isAvailableOffline ? `Remove ${item.name} from Offline` : `Make ${item.name} available offline`,
          testID: `drive-row-${item.id}-swipe-offline`,
          onPress: () => onToggleAvailableOffline(item),
        },
      ]
    : [];
  const leftActions: SwipeableRowAction[] = onTrash
    ? [
        {
          key: 'trash',
          label: 'Move to Trash',
          shortLabel: 'Trash',
          tone: 'danger',
          kind: 'removing',
          disabled: trashDisabled,
          icon: (color) => <Trash2 size={18} color={color} />,
          accessibilityLabel: `Move ${item.name} to Trash`,
          testID: `drive-row-${item.id}-swipe-trash`,
          onPress: () => onTrash(item),
        },
      ]
    : [];

  return (
    <SwipeableRow
      testID={`drive-row-${item.id}`}
      panTestID={`drive-row-${item.id}-pan`}
      enabled={!selectionMode}
      resetKey={resetKey ?? item.id}
      rightActions={rightActions}
      leftActions={leftActions}
      foregroundStyle={{ backgroundColor: colors.bgCanvas }}
    >
      <Pressable
        testID={`drive-row-${item.id}-press`}
        onPress={() => onPress(item)}
        onLongPress={() => onLongPress(item)}
        accessibilityRole="button"
        accessibilityLabel={driveItemAccessibilityLabel(item, isAvailableOffline, describeDriveItem(item))}
        accessibilityState={{ selected }}
        style={({ pressed }) => [
          styles.row,
          {
            paddingHorizontal: spacing.md,
            backgroundColor: selected || highlighted ? colors.selectionBg : pressed ? colors.bgHover : colors.bgCanvas,
            borderBottomColor: colors.borderHairline,
          },
        ]}
      >
        {selectionMode ? <SelectionCheck selected={selected} /> : null}
        <View style={[styles.iconTile, { borderRadius: radii.sm, backgroundColor: colors.bgSubtle }]}>
          <DriveItemIcon item={item} size={20} strokeWidth={1.8} />
        </View>
        <View style={styles.rowText}>
          <Text numberOfLines={1} style={[typography.bodyMedium, { color: item.hidden ? colors.textMuted : colors.textPrimary }]}>
            {item.name}
          </Text>
          <View style={styles.metaLine}>
            <Text numberOfLines={1} style={[typography.caption, styles.flexShrink, { color: colors.textMuted }]}>
              {describeDriveItem(item)}
            </Text>
            <Badges item={item} isAvailableOffline={isAvailableOffline} />
          </View>
        </View>
        {!selectionMode ? (
          <Pressable
            testID={`drive-row-${item.id}-menu`}
            onPress={() => onOpenMenu(item)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`More actions for ${item.name}`}
            style={({ pressed }) => [styles.menuButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
          >
            <Ellipsis size={18} color={colors.textSecondary} />
          </Pressable>
        ) : null}
      </Pressable>
    </SwipeableRow>
  );
});

/** One Drive grid tile. */
export const DriveGridCell = memo(function DriveGridCell({
  item,
  isAvailableOffline,
  selectionMode,
  selected,
  highlighted = false,
  onPress,
  onLongPress,
  onOpenMenu,
  width,
}: DriveItemViewProps & { readonly width: number }) {
  const { theme } = useTheme();
  const { colors, spacing, typography, radii } = theme;
  return (
    <Pressable
      testID={`drive-cell-${item.id}`}
      onPress={() => onPress(item)}
      onLongPress={() => onLongPress(item)}
      accessibilityRole="button"
      accessibilityLabel={driveItemAccessibilityLabel(item, isAvailableOffline)}
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.cell,
        {
          width,
          padding: spacing.sm,
          borderRadius: radii.md,
          backgroundColor: selected || highlighted ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
        },
      ]}
    >
      <View style={[styles.cellTile, { borderRadius: radii.md, backgroundColor: colors.bgSubtle }]}>
        <DriveItemIcon item={item} size={34} strokeWidth={1.5} />
        {selectionMode ? (
          <View style={styles.cellCheck}>
            <SelectionCheck selected={selected} />
          </View>
        ) : (
          <Pressable
            testID={`drive-cell-${item.id}-menu`}
            onPress={() => onOpenMenu(item)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`More actions for ${item.name}`}
            style={[styles.cellMenu, { borderRadius: radii.sm, backgroundColor: colors.bgCanvas }]}
          >
            <Ellipsis size={16} color={colors.textSecondary} />
          </Pressable>
        )}
      </View>
      <Text numberOfLines={2} style={[typography.caption, styles.cellName, { color: item.hidden ? colors.textMuted : colors.textPrimary }]}>
        {item.name}
      </Text>
      <View style={styles.cellMeta}>
        <Text numberOfLines={1} style={[typography.micro, styles.flexShrink, { color: colors.textMuted }]}>
          {describeDriveItem(item)}
        </Text>
        <Badges item={item} isAvailableOffline={isAvailableOffline} />
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconTile: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  flexShrink: {
    flexShrink: 1,
  },
  badges: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  menuButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  check: {
    width: 20,
    height: 20,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cell: {
    gap: 6,
  },
  cellTile: {
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cellCheck: {
    position: 'absolute',
    top: 6,
    left: 6,
  },
  cellMenu: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cellName: {
    minHeight: 32,
  },
  cellMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
});
