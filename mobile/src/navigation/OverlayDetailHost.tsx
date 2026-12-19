import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect } from 'react';
import {
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '../layout';
import { shadowTokenToStyle } from '../surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { getShellRouteDefinition, type AppId } from './apps';
import {
  closeAllOverlayDetails,
  emitOverlayOpenInApp,
  getOverlayDetailRenderer,
  openInAppLink,
  popOverlayDetail,
  updateOverlayDetailStatus,
  useOverlayDetailStack,
  useOverlayRendererRegistryVersion,
  type BuiltLinkTargetKind,
  type OverlayDetailEntry,
  type OverlayDetailRenderer,
  type WorkspaceLinkTarget,
} from './link-router';

export interface UnbuiltAppLinkChipProps {
  /** Unbuilt Wave 2/3 App targeted by the link (`tasks`, `calendar`, `notes`, `drive`). */
  readonly appId: AppId;
  /** Human-readable item label (e.g. task title, event name, note title, file name). */
  readonly label: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Shared read-only chip helper for links targeting unbuilt Wave 2/3 Apps
 * (Tasks, Calendar events, Notes, Drive files).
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

function OverlayStatusNotice({ entry }: { readonly entry: OverlayDetailEntry }) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const noun = getTargetNoun(entry.target);

  if (entry.status === 'ready') {
    return null;
  }

  if (entry.status === 'loading') {
    return (
      <View
        testID="overlay-detail-status-loading"
        style={[styles.statusStateBox, { padding: spacing.xl }]}
      >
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
      ? `Unavailable offline — connect to load this ${noun}.`
      : entry.status === 'trashed'
        ? `This ${noun} is in Trash.`
        : `This ${noun} is no longer available.`;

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
      <Text
        style={[
          typography.body,
          styles.statusMessageText,
          { color: colors.textSecondary },
        ]}
      >
        {entry.statusMessage ?? fallbackText}
      </Text>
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
 * - Phones (`<768pt`): full-screen sheet with Back + `"Open in <App>"`.
 * - Tablets (`>=768pt`): large centered modal sheet with Close + `"Open in <App>"`,
 *   honoring all 3 Surface styles (`inset`, `hybrid`, `flat`) in Light & Dark modes.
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
    if (!topEntry) {
      return;
    }
    const target = topEntry.target;
    closeAllOverlayDetails();
    onNavigateToApp?.(target.appId);
    emitOverlayOpenInApp(target);
  }, [topEntry, onNavigateToApp]);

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

  const renderer =
    (topEntry.target.kind === 'email-thread' ||
    topEntry.target.kind === 'email-message' ||
    topEntry.target.kind === 'contact'
      ? renderers?.[topEntry.target.kind]
      : undefined) ?? getOverlayDetailRenderer(topEntry.target.kind);

  const isBlockingStatus =
    topEntry.status === 'deleted' ||
    topEntry.status === 'offline' ||
    topEntry.status === 'loading';

  const bodyContent = isBlockingStatus ? (
    <OverlayStatusNotice entry={topEntry} />
  ) : (
    <View style={styles.bodyFill}>
      <OverlayStatusNotice entry={topEntry} />
      {renderer ? (
        renderer({
          entry: topEntry,
          target: topEntry.target,
          onUpdateStatus: (resolution) =>
            updateOverlayDetailStatus(topEntry.entryId, resolution),
          onOpenNestedLink: openInAppLink,
          onClose: handlePopOne,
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
            {topEntry.target.canonicalPath}
          </Text>
        </View>
      )}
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
          paddingHorizontal: spacing.sm,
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
        style={styles.tabletOverlayRoot}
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
            <View style={[styles.contentArea, { backgroundColor: colors.bgCanvas }]}>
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
        <View style={styles.contentArea}>{bodyContent}</View>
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
    padding: 24,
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
});
