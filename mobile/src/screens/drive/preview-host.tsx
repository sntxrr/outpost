import type { OutpostApiClient } from '@outpost/api-client';
import { FileText, Info, X } from 'lucide-react-native';
import React, { useSyncExternalStore } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { MODAL_SUPPORTED_ORIENTATIONS } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { describeDriveItem, formatDriveDate, type DriveItem } from './drive-logic';
import { DriveNativePreview } from './previews/DriveNativePreview';

/**
 * The seam between the Drive browser and native file previews.
 *
 * The browser only ever calls `<DrivePreviewHost request={…} />` when a file is opened.
 * Every file gets a native full-screen preview from `previews/` (image pager, PDF, audio,
 * video, text/code/CSV, the OS preview for Office and unknown formats, and the `.md`
 * editor), each with Share / Export. Renderers added with `registerDrivePreviewRenderer`
 * are asked first (the first non-null result wins), so another feature can take over a
 * file type without editing browser code.
 */

export interface DrivePreviewRequest {
  /** The file the User opened. */
  readonly item: DriveItem;
  /** Files beside it in the current view, in on-screen order (for swipe-between pagers). */
  readonly siblings: readonly DriveItem[];
}

export interface DrivePreviewItemActions {
  readonly onRename?: (item: DriveItem) => void;
  readonly onMove?: (item: DriveItem) => void;
  readonly onCopy?: (item: DriveItem) => void;
  readonly onToggleStar?: (item: DriveItem) => void | Promise<void>;
  readonly onToggleAvailableOffline?: (item: DriveItem) => void | Promise<void>;
  readonly onShareLink?: (item: DriveItem) => void;
  readonly onAddToTasks?: (item: DriveItem) => void;
  readonly onTrash?: (item: DriveItem) => void | boolean | Promise<void | boolean>;
  /** Whether Outpost Share Links are enabled for this workspace. */
  readonly sharingAvailable?: boolean;
  /** Whether Trash can be queued while offline (when `queueEngine` & capability are present). */
  readonly canTrashOffline?: boolean;
  /** Whether Rename can be queued while offline. */
  readonly canRenameOffline?: boolean;
  /** Whether Move can be queued while offline. */
  readonly canMoveOffline?: boolean;
  /** Optional hint shown on disabled structural offline actions (e.g. `"Needs Outpost server 1.1.0 or later"`). */
  readonly structuralOfflineHint?: string | null;
  /**
   * Optional inline confirmation overlay (e.g. `ConfirmSheet` with `useModal={false}`)
   * mounted inside `PreviewFrame`'s full-screen `<Modal>` so confirmations never
   * conflict as sibling native `<Modal>`s on iOS.
   */
  readonly confirmOverlay?: React.ReactNode;
  /** Called on Android Back when `confirmOverlay` should close instead of the preview. */
  readonly onCancelConfirmOverlay?: () => boolean;
}

export interface DrivePreviewRenderProps {
  readonly request: DrivePreviewRequest;
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  /** `true` when the file is marked `Available Offline` on this device. */
  readonly isAvailableOffline: boolean;
  /** Close the preview. */
  readonly onClose: () => void;
  /** Open the Details sheet/panel for an item (e.g. from a preview toolbar). */
  readonly onOpenDetails: (item: DriveItem) => void;
  /** Move to another file in `siblings` (image pager). */
  readonly onNavigate: (item: DriveItem) => void;
  /** Full Drive item actions surfaced in `PreviewFrame`'s toolbar (`Share Link`) and `⋯` menu. */
  readonly itemActions?: DrivePreviewItemActions;
  /**
   * When `true`, renders inline inside a parent container (such as `OverlayDetailHost`)
   * without wrapping in a separate full-screen `<Modal>` or drawing a duplicate Close button.
   */
  readonly embedded?: boolean;
  /**
   * Optional close guard registration used when `embedded` is `true`, so Back / swipe-dismiss
   * runs save & conflict checks before popping the overlay.
   */
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
}

export type DrivePreviewRenderer = (props: DrivePreviewRenderProps) => React.ReactNode | null;

interface Registration {
  readonly id: number;
  readonly priority: number;
  readonly renderer: DrivePreviewRenderer;
}

let registrations: readonly Registration[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

let activePreviewModalCount = 0;
const previewModalListeners = new Set<() => void>();

function emitPreviewModalChange(): void {
  for (const listener of [...previewModalListeners]) {
    listener();
  }
}

/** Tracks when a non-embedded full-screen `PreviewFrame` `<Modal>` is mounted. */
export function registerActivePreviewModal(): () => void {
  activePreviewModalCount += 1;
  emitPreviewModalChange();
  return () => {
    activePreviewModalCount = Math.max(0, activePreviewModalCount - 1);
    emitPreviewModalChange();
  };
}

function subscribePreviewModal(listener: () => void): () => void {
  previewModalListeners.add(listener);
  return () => {
    previewModalListeners.delete(listener);
  };
}

function getHasActivePreviewModal(): boolean {
  return activePreviewModalCount > 0;
}

export function useHasActivePreviewModal(): boolean {
  return useSyncExternalStore(
    subscribePreviewModal,
    getHasActivePreviewModal,
    getHasActivePreviewModal,
  );
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Adds a preview renderer. Higher `priority` is asked first (default 0). Returns an
 * unregister function.
 */
export function registerDrivePreviewRenderer(
  renderer: DrivePreviewRenderer,
  options: { readonly priority?: number } = {},
): () => void {
  const id = nextId;
  nextId += 1;
  registrations = [...registrations, { id, priority: options.priority ?? 0, renderer }].sort(
    (a, b) => b.priority - a.priority || a.id - b.id,
  );
  emit();
  return () => {
    registrations = registrations.filter((entry) => entry.id !== id);
    emit();
  };
}

/** Test helper: drops every renderer. */
export function resetDrivePreviewRenderers(): void {
  registrations = [];
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getRegistrations(): readonly Registration[] {
  return registrations;
}

export interface DrivePreviewHostProps extends Omit<DrivePreviewRenderProps, 'request'> {
  /** `null` keeps the host closed. */
  readonly request: DrivePreviewRequest | null;
  readonly testID?: string;
}

/** Renders the open preview through the first registered renderer that handles it. */
export function DrivePreviewHost({ request, testID = 'drive-preview-host', ...rest }: DrivePreviewHostProps) {
  const entries = useSyncExternalStore(subscribe, getRegistrations, getRegistrations);
  if (!request) {
    return null;
  }
  const props: DrivePreviewRenderProps = { ...rest, request };
  for (const entry of entries) {
    const rendered = entry.renderer(props);
    if (rendered !== null && rendered !== undefined && rendered !== false) {
      return <>{rendered}</>;
    }
  }
  return <DriveNativePreview {...props} />;
}

/** A plain details card, for renderers that want a calm placeholder. */
export function DrivePreviewFallback({
  request,
  onClose,
  onOpenDetails,
  testID = 'drive-preview-host',
}: DrivePreviewRenderProps & { readonly testID?: string }) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const { item } = request;
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <SafeAreaView testID={testID} style={[styles.root, { backgroundColor: colors.bgCanvas }]}>
        <View style={[styles.toolbar, { borderBottomColor: colors.borderHairline, paddingHorizontal: spacing.sm }]}>
          <Pressable
            testID={`${testID}-close`}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close preview"
            style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
          >
            <X size={20} color={colors.textPrimary} />
          </Pressable>
          <Text numberOfLines={1} style={[typography.bodySemibold, styles.title, { color: colors.textPrimary }]}>
            {item.name}
          </Text>
          <Pressable
            testID={`${testID}-details`}
            onPress={() => onOpenDetails(item)}
            accessibilityRole="button"
            accessibilityLabel="Details"
            style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
          >
            <Info size={20} color={colors.textPrimary} />
          </Pressable>
        </View>
        <View style={[styles.body, { padding: spacing.xl, gap: spacing.md }]}>
          <FileText size={56} color={colors.textMuted} strokeWidth={1.4} />
          <Text style={[typography.heading, styles.center, { color: colors.textPrimary }]}>{item.name}</Text>
          <Text style={[typography.secondary, styles.center, { color: colors.textSecondary }]}>
            {describeDriveItem(item)}
          </Text>
          {item.modified_at ? (
            <Text style={[typography.caption, styles.center, { color: colors.textMuted }]}>
              {`Modified ${formatDriveDate(item.modified_at)}`}
            </Text>
          ) : null}
          <Text style={[typography.caption, styles.center, { color: colors.textMuted }]}>
            A preview for this kind of file isn’t available on this device yet.
          </Text>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  toolbar: {
    minHeight: 52,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    flex: 1,
    minWidth: 0,
    textAlign: 'center',
  },
  body: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  center: {
    textAlign: 'center',
  },
});
