import {
  ArrowDownToLine,
  Copy,
  Ellipsis,
  FolderInput,
  Info,
  Link2,
  ListPlus,
  Pencil,
  Share2,
  Star,
  StarOff,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { type AnimatedStyle } from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets, type Edge } from 'react-native-safe-area-context';

import { BottomChromeInsetProvider } from '@/layout';
import { useShareLinksAvailable } from '@/shares';
import {
  ActionSheet,
  MODAL_SUPPORTED_ORIENTATIONS,
  ToastHost,
  shadowTokenToStyle,
  type ActionSheetAction,
} from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { DriveShareProgressSheet, type DriveFileShareProgressState } from '../drive-file-share';
import { NEEDS_CONNECTION, canAddToTasks, type DriveItem } from '../drive-logic';
import { registerActivePreviewModal, type DrivePreviewItemActions } from '../preview-host';

const LIVE_SHARE_TARGET = {} as const;
const NOOP = () => undefined;

export interface PreviewFrameProps {
  readonly item: DriveItem;
  /** Shown under the name, e.g. `3 of 12` in the image pager. */
  readonly subtitle?: string | null;
  /** `media` draws a black stage behind photos and video; `canvas` follows the theme. */
  readonly tone?: 'canvas' | 'media';
  readonly onClose: () => void;
  readonly onOpenDetails: (item: DriveItem) => void;
  readonly onShare: () => void;
  readonly shareBusy?: boolean;
  /** Live on-demand download progress for native `Share file…` (shows cancelable sheet). */
  readonly shareProgress?: DriveFileShareProgressState | null;
  readonly onCancelShare?: () => void;
  readonly isOffline?: boolean;
  readonly isAvailableOffline?: boolean;
  /** Full Drive item actions surfaced in toolbar (`Share Link`) and `⋯` `ActionSheet`. */
  readonly itemActions?: DrivePreviewItemActions;
  /** A short message under the toolbar (share failures, offline notes). */
  readonly notice?: string | null;
  /** Extra toolbar buttons, drawn before Share (e.g. the `.md` Styled/Raw switch). */
  readonly toolbarActions?: React.ReactNode;
  /** Hides the toolbar (tap-to-hide chrome in the image pager). */
  readonly chromeHidden?: boolean;
  /**
   * Draws the toolbar over the body instead of above it, so hiding it never moves the
   * content (the image pager).
   */
  readonly overlayChrome?: boolean;
  /**
   * Renders a separate animated backdrop layer behind a transparent `overFullScreen` modal
   * so interactive swipe-to-dismiss gestures (`ImagePagerPreview`) can fade the backdrop
   * smoothly over the screen underneath.
   */
  readonly transparentBackdrop?: boolean;
  /** Optional Reanimated style applied to the animated backdrop layer when `transparentBackdrop` is enabled. */
  readonly backdropAnimatedStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  /** Optional Reanimated style applied to the toolbar & notice chrome (e.g. fade during swipe-down dismiss). */
  readonly chromeAnimatedStyle?: StyleProp<AnimatedStyle<ViewStyle>>;
  /**
   * Frames a `canvas` body as the Work Surface on tablets (inset card, hybrid card, flat
   * edge to edge). `false` when the body draws its own frame (the Markdown editor).
   */
  readonly frameBody?: boolean;
  /**
   * Set `true` when the preview body owns its own bottom safe-area padding (such as
   * `MarkdownFilePreview`'s `MarkdownFormattingBar`), so `PreviewFrame` omits the bottom
   * edge on its `SafeAreaView` and publishes `{ height: 0, consumesBottomSafeArea: false }`
   * with `isOverlayLayer`. Prevents a closed-keyboard bottom gap below the formatting bar.
   */
  readonly childOwnsBottomSafeArea?: boolean;
  /** Called once the Modal has finished presenting (before then, native sheets can't stack on it). */
  readonly onShown?: () => void;
  /**
   * Renders inline inside a parent overlay container (`OverlayDetailHost`) instead of
   * mounting a separate native full-screen `<Modal>`.
   */
  readonly embedded?: boolean;
  readonly children: React.ReactNode;
  readonly testID?: string;
}

const MEDIA_FG = '#ffffff';
const MEDIA_BG = '#000000';
const OVERLAY_BG = 'rgba(0,0,0,0.55)';
const TOOLBAR_HEIGHT = 52;

/**
 * Full-screen frame every Drive preview shares: Close, the file name, Share file…,
 * Share Link (when enabled), Details, and a full `⋯` `ActionSheet` mirroring Drive's
 * item actions. Previews own only their body.
 */
export function PreviewFrame({
  item,
  subtitle,
  tone = 'canvas',
  onClose,
  onOpenDetails,
  onShare,
  shareBusy = false,
  shareProgress = null,
  onCancelShare,
  isOffline = false,
  isAvailableOffline = false,
  itemActions,
  notice,
  chromeHidden = false,
  overlayChrome = false,
  transparentBackdrop = false,
  backdropAnimatedStyle,
  chromeAnimatedStyle,
  frameBody = true,
  childOwnsBottomSafeArea = false,
  onShown,
  embedded = false,
  toolbarActions,
  children,
  testID = 'drive-preview',
}: PreviewFrameProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;
  const media = tone === 'media';
  const [moreOpen, setMoreOpen] = useState(false);
  const workspaceShareLinksEnabled = useShareLinksAvailable(LIVE_SHARE_TARGET);
  const sharingAvailable =
    itemActions?.sharingAvailable !== undefined
      ? itemActions.sharingAvailable
      : workspaceShareLinksEnabled;
  const offlineDetail = isOffline ? NEEDS_CONNECTION : null;

  // Canvas previews follow the Surface style on tablets: inset and hybrid float the body
  // as a card on the chrome, flat runs it edge to edge under a hairline. Phones get margin 0.
  const framed = !media && frameBody && !embedded;
  const floating = framed && surfaceMetrics.workSurfaceMargin > 0;
  const chromeOnCanvas = !media && !floating && (frameBody || surfaceMetrics.workSurfaceMargin === 0);
  const insets = useSafeAreaInsets();
  const rootBg = media ? MEDIA_BG : chromeOnCanvas ? colors.bgCanvas : colors.bgChrome;
  const fg = media ? MEDIA_FG : colors.textPrimary;
  const muted = media ? 'rgba(255,255,255,0.72)' : colors.textSecondary;
  const pressedBg = media ? 'rgba(255,255,255,0.16)' : colors.bgHover;

  // Embedded previews are already presented inside OverlayDetailHost, so fire onShown on mount.
  // Non-embedded previews own a full-screen native `<Modal>`: register so sibling ConfirmSheets
  // mount inside this modal instead of conflicting as a sibling `<Modal>` on iOS.
  useEffect(() => {
    if (embedded) {
      onShown?.();
      return undefined;
    }
    return registerActivePreviewModal();
  }, [embedded, onShown]);

  const moreActions = useMemo<ActionSheetAction[]>(() => {
    if (!itemActions) {
      return [];
    }
    const actions: ActionSheetAction[] = [];
    if (itemActions.onRename) {
      const onRename = itemActions.onRename;
      const renameDisabled = isOffline && !itemActions.canRenameOffline;
      actions.push({
        id: 'rename',
        label: 'Rename',
        icon: Pencil,
        disabled: renameDisabled,
        detail: renameDisabled ? (itemActions.structuralOfflineHint ?? offlineDetail) : null,
        onPress: () => onRename(item),
      });
    }
    if (itemActions.onMove) {
      const onMove = itemActions.onMove;
      const moveDisabled = isOffline && !itemActions.canMoveOffline;
      actions.push({
        id: 'move',
        label: 'Move',
        icon: FolderInput,
        disabled: moveDisabled,
        detail: moveDisabled ? (itemActions.structuralOfflineHint ?? offlineDetail) : null,
        onPress: () => onMove(item),
      });
    }
    if (itemActions.onCopy) {
      const onCopy = itemActions.onCopy;
      actions.push({
        id: 'copy',
        label: 'Copy',
        icon: Copy,
        disabled: isOffline,
        detail: offlineDetail,
        onPress: () => onCopy(item),
      });
    }
    if (itemActions.onToggleStar) {
      const onToggleStar = itemActions.onToggleStar;
      actions.push({
        id: 'star',
        label: item.starred ? 'Unstar' : 'Star',
        icon: item.starred ? StarOff : Star,
        disabled: isOffline,
        detail: offlineDetail,
        onPress: () => void onToggleStar(item),
      });
    }
    if (itemActions.onToggleAvailableOffline) {
      const onToggleOffline = itemActions.onToggleAvailableOffline;
      actions.push({
        id: 'offline',
        label: isAvailableOffline ? 'Remove from Offline' : 'Make available offline',
        icon: ArrowDownToLine,
        onPress: () => void onToggleOffline(item),
      });
    }
    actions.push({
      id: 'share-file',
      label: 'Share file…',
      icon: Share2,
      disabled: shareBusy,
      onPress: () => onShare(),
    });
    if (sharingAvailable && itemActions.onShareLink) {
      const onShareLink = itemActions.onShareLink;
      actions.push({
        id: 'share-link',
        label: 'Share Link',
        icon: Link2,
        disabled: isOffline,
        detail: offlineDetail,
        onPress: () => onShareLink(item),
      });
    }
    if (canAddToTasks(item) && itemActions.onAddToTasks) {
      const onAddToTasks = itemActions.onAddToTasks;
      actions.push({
        id: 'add-to-tasks',
        label: 'Add to Tasks',
        icon: ListPlus,
        onPress: () => onAddToTasks(item),
      });
    }
    if (itemActions.onTrash) {
      const onTrash = itemActions.onTrash;
      const trashDisabled = isOffline && !itemActions.canTrashOffline;
      actions.push({
        id: 'trash',
        label: 'Move to Trash',
        icon: Trash2,
        tone: 'danger',
        destructive: true,
        disabled: trashDisabled,
        detail: trashDisabled ? (itemActions.structuralOfflineHint ?? offlineDetail) : null,
        onPress: () => void onTrash(item),
      });
    }
    return actions;
  }, [
    isAvailableOffline,
    isOffline,
    item,
    itemActions,
    offlineDetail,
    onShare,
    shareBusy,
    sharingAvailable,
  ]);

  const iconButton = (
    id: string,
    label: string,
    icon: React.ReactNode,
    onPress: () => void,
    options?: { readonly busy?: boolean; readonly disabled?: boolean },
  ) => {
    const isBusy = Boolean(options?.busy);
    const isDisabled = isBusy || Boolean(options?.disabled);
    return (
      <Pressable
        testID={`${testID}-${id}`}
        onPress={onPress}
        disabled={isDisabled}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy: isBusy, disabled: isDisabled }}
        hitSlop={4}
        style={({ pressed }) => [
          styles.iconButton,
          { borderRadius: radii.sm, opacity: isDisabled && !isBusy ? 0.45 : 1 },
          pressed && !isDisabled && { backgroundColor: pressedBg },
        ]}
      >
        {isBusy ? <ActivityIndicator size="small" color={fg} /> : icon}
      </Pressable>
    );
  };

  const showShareLinkToolbar = sharingAvailable && typeof itemActions?.onShareLink === 'function';

  const frameContent = (
    <>
      {chromeHidden ? null : (
        <Animated.View
          style={[
            styles.toolbar,
            {
              borderBottomWidth: media || floating ? 0 : StyleSheet.hairlineWidth,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.sm,
            },
            overlayChrome && [
              styles.overlay,
              { paddingTop: embedded ? 0 : insets.top, backgroundColor: OVERLAY_BG },
            ],
            chromeAnimatedStyle,
          ]}
        >
          {embedded ? null : iconButton('close', 'Close preview', <X size={22} color={fg} />, onClose)}
          <View style={embedded ? styles.embeddedTitleBlock : styles.titleBlock}>
            {embedded ? null : (
              <Text numberOfLines={1} style={[typography.bodySemibold, styles.center, { color: fg }]}>
                {item.name}
              </Text>
            )}
            {subtitle ? (
              <Text
                testID={`${testID}-subtitle`}
                numberOfLines={1}
                style={[typography.caption, !embedded && styles.center, { color: muted }]}
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          {toolbarActions}
          {iconButton('share', 'Share file…', <Share2 size={20} color={fg} />, onShare, { busy: shareBusy })}
          {showShareLinkToolbar
            ? iconButton(
                'share-link',
                'Share Link',
                <Link2 size={20} color={fg} />,
                () => itemActions?.onShareLink?.(item),
                { disabled: isOffline },
              )
            : null}
          {iconButton('details', 'Details', <Info size={20} color={fg} />, () => onOpenDetails(item))}
          {moreActions.length > 0
            ? iconButton('more', 'More actions', <Ellipsis size={20} color={fg} />, () => setMoreOpen(true))
            : null}
        </Animated.View>
      )}
      {notice && !chromeHidden ? (
        <Animated.View
          style={[
            overlayChrome && [
              styles.overlayNotice,
              { top: (embedded ? 0 : insets.top) + TOOLBAR_HEIGHT, backgroundColor: OVERLAY_BG },
            ],
            chromeAnimatedStyle,
          ]}
        >
          <Text
            testID={`${testID}-notice`}
            accessibilityLiveRegion="polite"
            style={[
              typography.caption,
              styles.notice,
              { color: media ? MEDIA_FG : colors.textSecondary, paddingHorizontal: spacing.lg, paddingVertical: spacing.xs },
            ]}
          >
            {notice}
          </Text>
        </Animated.View>
      ) : null}
      {framed ? (
        <View
          testID={`${testID}-surface-${surfaceMetrics.kind}`}
          style={[
            styles.body,
            {
              backgroundColor: colors.bgCanvas,
              margin: surfaceMetrics.workSurfaceMargin,
              marginTop: floating ? 0 : undefined,
              borderRadius: surfaceMetrics.workSurfaceRadius,
              borderWidth: floating ? surfaceMetrics.workSurfaceBorderWidth : 0,
              borderColor: colors.borderHairline,
            },
            floating && surfaceMetrics.workSurfaceUsesShadow ? shadowTokenToStyle(shadows.shadowSheet) : null,
          ]}
        >
          <View style={[styles.body, floating && { borderRadius: surfaceMetrics.workSurfaceRadius, overflow: 'hidden' }]}>
            {children}
          </View>
        </View>
      ) : (
        <View style={styles.body}>{children}</View>
      )}
    </>
  );

  const sheets = (
    <>
      {moreActions.length > 0 ? (
        <ActionSheet
          visible={moreOpen}
          title={item.name}
          subtitle={item.path || null}
          actions={moreActions}
          onDismiss={() => setMoreOpen(false)}
          useModal={embedded}
          testID={`${testID}-more-sheet`}
        />
      ) : null}
      <DriveShareProgressSheet
        state={shareProgress}
        onCancel={onCancelShare ?? NOOP}
      />
      {itemActions?.confirmOverlay ?? null}
    </>
  );

  if (embedded) {
    return (
      <View testID={testID} style={[styles.root, { backgroundColor: rootBg }]}>
        {frameContent}
        {sheets}
      </View>
    );
  }

  const safeAreaEdges: readonly Edge[] | undefined = overlayChrome
    ? ['left', 'right']
    : media || childOwnsBottomSafeArea
      ? ['top', 'left', 'right']
      : undefined;
  const frameOwnsBottomSafeArea = !overlayChrome && !media && !childOwnsBottomSafeArea;
  const modalBottomChromeHeight = frameOwnsBottomSafeArea ? insets.bottom : 0;
  const modalConsumesBottomSafeArea = frameOwnsBottomSafeArea && insets.bottom > 0;

  return (
    <Modal
      testID={`${testID}-modal`}
      visible
      transparent={transparentBackdrop}
      animationType={transparentBackdrop ? 'fade' : 'slide'}
      presentationStyle={transparentBackdrop ? 'overFullScreen' : 'fullScreen'}
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={() => {
        if (itemActions?.onCancelConfirmOverlay?.()) {
          return;
        }
        onClose();
      }}
      onShow={onShown}
    >
      {/* A Modal is its own native root: gestures inside it need their own handler root.
          Keyboard tracking is inherited from the root KeyboardProvider via ModalAttachedWatcher
          (nesting a second KeyboardProvider would overwrite the modal dismiss listener on Android). */}
      <GestureHandlerRootView style={styles.root}>
        <BottomChromeInsetProvider
          height={modalBottomChromeHeight}
          consumesBottomSafeArea={modalConsumesBottomSafeArea}
          isOverlayLayer
        >
          {transparentBackdrop ? (
            <Animated.View
              testID={`${testID}-backdrop`}
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { backgroundColor: rootBg }, backdropAnimatedStyle]}
            />
          ) : null}
          <SafeAreaView
            testID={testID}
            edges={safeAreaEdges}
            style={[styles.root, { backgroundColor: transparentBackdrop ? 'transparent' : rootBg }]}
          >
            {frameContent}
          </SafeAreaView>
          {sheets}
          <ToastHost modalOverlay />
        </BottomChromeInsetProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

/** Centered message for loading, offline and error states inside a preview body. */
export function PreviewMessage({
  icon,
  title,
  detail,
  busy = false,
  tone = 'canvas',
  actions,
  testID,
}: {
  readonly icon?: React.ReactNode;
  readonly title: string;
  readonly detail?: string | null;
  readonly busy?: boolean;
  readonly tone?: 'canvas' | 'media';
  readonly actions?: React.ReactNode;
  readonly testID?: string;
}) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const media = tone === 'media';
  return (
    <View testID={testID} style={[styles.message, { padding: spacing.xl, gap: spacing.md }]}>
      {busy ? <ActivityIndicator color={media ? MEDIA_FG : colors.textMuted} /> : icon}
      <Text style={[typography.heading, styles.center, { color: media ? MEDIA_FG : colors.textPrimary }]}>{title}</Text>
      {detail ? (
        <Text style={[typography.secondary, styles.center, { color: media ? 'rgba(255,255,255,0.72)' : colors.textSecondary }]}>
          {detail}
        </Text>
      ) : null}
      {actions ? <View style={[styles.actions, { gap: spacing.sm }]}>{actions}</View> : null}
    </View>
  );
}

/** A full-width pill button used by preview cards ("Open", "Open in another app"). */
export function PreviewButton({
  label,
  onPress,
  primary = false,
  busy = false,
  testID,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly primary?: boolean;
  readonly busy?: boolean;
  readonly testID?: string;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: busy }}
      style={({ pressed }) => [
        styles.button,
        {
          borderRadius: radii.md,
          paddingHorizontal: spacing.lg,
          backgroundColor: primary ? (pressed ? colors.accentHover : colors.accent) : pressed ? colors.bgHover : colors.bgSubtle,
          borderColor: primary ? 'transparent' : colors.borderHairline,
        },
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={primary ? colors.accentFg : colors.textPrimary} />
      ) : (
        <Text style={[typography.bodyMedium, { color: primary ? colors.accentFg : colors.textPrimary }]}>{label}</Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  toolbar: {
    minHeight: TOOLBAR_HEIGHT,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
  },
  embeddedTitleBlock: {
    flex: 1,
    minWidth: 0,
    alignItems: 'flex-start',
    paddingLeft: 4,
  },
  center: {
    textAlign: 'center',
  },
  notice: {
    textAlign: 'center',
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
  },
  overlayNotice: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 2,
  },
  message: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actions: {
    alignSelf: 'stretch',
    maxWidth: 360,
    width: '100%',
  },
  button: {
    minHeight: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
});
