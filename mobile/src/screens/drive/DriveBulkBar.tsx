import {
  ArrowDownToLine,
  Copy,
  FolderInput,
  Info,
  Link2,
  ListPlus,
  Pencil,
  Share2,
  Star,
  StarOff,
  Tag,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo } from 'react';

import { BulkActionBar, type BulkActionItem } from '@/surfaces';

import {
  NEEDS_CONNECTION,
  canAddToTasks,
  pluralize,
  type DriveBulkPlan,
  type DriveItem,
} from './drive-logic';

export interface DriveBulkBarProps {
  readonly selectedItems: readonly DriveItem[];
  readonly plan: DriveBulkPlan;
  readonly totalCount: number;
  readonly isOffline: boolean;
  readonly sharingAvailable: boolean;
  readonly busy?: boolean;
  readonly onClear: () => void;
  readonly onSelectAll: () => void;
  readonly onMove: () => void;
  readonly onCopy: () => void;
  readonly onToggleStar: () => void;
  readonly onTag: () => void;
  readonly onToggleAvailableOffline: () => void;
  readonly onRename: (item: DriveItem) => void;
  readonly onShareFile: (item: DriveItem) => void;
  readonly onShareLink: (item: DriveItem) => void;
  readonly onDetails: (item: DriveItem) => void;
  readonly onAddToTasks: (item: DriveItem) => void;
  readonly onTrash: () => void;
}

/**
 * Multi-select action tray built on shared `BulkActionBar` (ADR-0038 §3):
 * - Primary bar slots: Move, Star/Unstar, Move to Trash + `⋯` overflow.
 * - Single selection (`scope: 'single'`) mirrors Drive's item `⋯` menu parity:
 *   Details, Share file… (files), Share Link (when enabled), Add to Tasks (files),
 *   Rename, Copy, Tag, and bidirectional Available Offline toggle.
 * - Batch selection (`scope: 'batch' | 'both'`) narrows cleanly to multi-item actions
 *   with bidirectional `Make available offline` / `Remove from Offline` and `Select all`.
 */
export function DriveBulkBar({
  selectedItems,
  plan,
  totalCount,
  isOffline,
  sharingAvailable,
  busy = false,
  onClear,
  onSelectAll,
  onMove,
  onCopy,
  onToggleStar,
  onTag,
  onToggleAvailableOffline,
  onRename,
  onShareFile,
  onShareLink,
  onDetails,
  onAddToTasks,
  onTrash,
}: DriveBulkBarProps) {
  const single = selectedItems.length === 1 ? selectedItems[0]! : null;
  const offlineDetail = isOffline ? NEEDS_CONNECTION : undefined;

  const actions = useMemo<BulkActionItem[]>(() => {
    const list: BulkActionItem[] = [
      {
        id: 'move',
        scope: 'both',
        placement: 'primary',
        label: 'Move',
        icon: FolderInput,
        disabled: !plan.canMove,
        detail: !plan.canMove ? offlineDetail : undefined,
        testID: 'drive-bulk-move',
        onPress: onMove,
      },
      {
        id: 'star',
        scope: 'both',
        placement: 'primary',
        label: plan.starTarget ? 'Star' : 'Unstar',
        icon: plan.starTarget ? Star : StarOff,
        disabled: !plan.canStar,
        detail: !plan.canStar ? offlineDetail : undefined,
        testID: 'drive-bulk-star',
        onPress: onToggleStar,
      },
      {
        id: 'trash',
        scope: 'both',
        placement: 'primary',
        label: 'Move to Trash',
        icon: Trash2,
        tone: 'danger',
        destructive: true,
        disabled: !plan.canTrash,
        detail: !plan.canTrash ? offlineDetail : undefined,
        testID: 'drive-bulk-trash',
        onPress: onTrash,
      },
      // --- Overflow (single-select parity + batch operations) ---
      {
        id: 'details',
        scope: 'single',
        placement: 'overflow',
        label: 'Details',
        icon: Info,
        visible: single !== null,
        testID: 'drive-bulk-details',
        onPress: () => {
          if (single) onDetails(single);
        },
      },
      {
        id: 'share-file',
        scope: 'single',
        placement: 'overflow',
        label: 'Share file…',
        icon: Share2,
        visible: plan.canShareFile && single !== null,
        testID: 'drive-bulk-share-file',
        onPress: () => {
          if (single) onShareFile(single);
        },
      },
      {
        id: 'share-link',
        scope: 'single',
        placement: 'overflow',
        label: 'Share Link',
        icon: Link2,
        visible: sharingAvailable && single !== null,
        disabled: isOffline,
        detail: offlineDetail,
        testID: 'drive-bulk-share-link',
        onPress: () => {
          if (single) onShareLink(single);
        },
      },
      {
        id: 'add-to-tasks',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Tasks',
        icon: ListPlus,
        visible: single !== null && canAddToTasks(single),
        testID: 'drive-bulk-add-to-tasks',
        onPress: () => {
          if (single) onAddToTasks(single);
        },
      },
      {
        id: 'rename',
        scope: 'single',
        placement: 'overflow',
        label: 'Rename',
        icon: Pencil,
        visible: single !== null,
        disabled: !plan.canRename,
        detail: !plan.canRename ? offlineDetail : undefined,
        testID: 'drive-bulk-rename',
        onPress: () => {
          if (single) onRename(single);
        },
      },
      {
        id: 'copy',
        scope: 'both',
        placement: 'overflow',
        label: 'Copy',
        icon: Copy,
        disabled: !plan.canCopy,
        detail: !plan.canCopy ? offlineDetail : undefined,
        testID: 'drive-bulk-copy',
        onPress: onCopy,
      },
      {
        id: 'tag',
        scope: 'both',
        placement: 'overflow',
        label: 'Tag',
        icon: Tag,
        disabled: !plan.canTag,
        detail: !plan.canTag ? (isOffline ? NEEDS_CONNECTION : 'Max 100 items') : undefined,
        testID: 'drive-bulk-tag',
        onPress: onTag,
      },
      {
        id: 'offline',
        scope: 'both',
        placement: 'overflow',
        label: plan.offlineTarget ? 'Make available offline' : 'Remove from Offline',
        icon: ArrowDownToLine,
        disabled: selectedItems.length === 0,
        testID: 'drive-bulk-offline',
        onPress: onToggleAvailableOffline,
      },
    ];
    return list;
  }, [
    isOffline,
    offlineDetail,
    onAddToTasks,
    onCopy,
    onDetails,
    onMove,
    onRename,
    onShareFile,
    onShareLink,
    onTag,
    onToggleAvailableOffline,
    onToggleStar,
    onTrash,
    plan,
    selectedItems.length,
    sharingAvailable,
    single,
  ]);

  return (
    <BulkActionBar
      testID="drive-bulk-bar"
      selectedCount={plan.count}
      totalCount={totalCount}
      actions={actions}
      onClear={onClear}
      onSelectAll={onSelectAll}
      busy={busy}
      itemLabel={{ singular: 'item', plural: 'items' }}
      subtitle={plan.disabledReason}
      overflowTitle={
        single ? single.name : pluralize(plan.count, 'item selected', 'items selected')
      }
    />
  );
}
