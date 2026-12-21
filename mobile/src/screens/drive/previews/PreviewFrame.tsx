import { Info, Share2, X } from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { MODAL_SUPPORTED_ORIENTATIONS } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import type { DriveItem } from '../drive-logic';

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
  /** A short message under the toolbar (share failures, offline notes). */
  readonly notice?: string | null;
  /** Extra toolbar buttons, drawn before Share (e.g. the `.md` Styled/Raw switch). */
  readonly toolbarActions?: React.ReactNode;
  /** Hides the toolbar (tap-to-hide chrome in the image pager). */
  readonly chromeHidden?: boolean;
  readonly children: React.ReactNode;
  readonly testID?: string;
}

const MEDIA_FG = '#ffffff';
const MEDIA_BG = '#000000';

/**
 * Full-screen frame every Drive preview shares: Close, the file name, Share / Export and
 * Details. Previews own only their body.
 */
export function PreviewFrame({
  item,
  subtitle,
  tone = 'canvas',
  onClose,
  onOpenDetails,
  onShare,
  shareBusy = false,
  notice,
  chromeHidden = false,
  toolbarActions,
  children,
  testID = 'drive-preview',
}: PreviewFrameProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const media = tone === 'media';
  const fg = media ? MEDIA_FG : colors.textPrimary;
  const muted = media ? 'rgba(255,255,255,0.72)' : colors.textSecondary;
  const pressedBg = media ? 'rgba(255,255,255,0.16)' : colors.bgHover;

  const iconButton = (
    id: string,
    label: string,
    icon: React.ReactNode,
    onPress: () => void,
    busy = false,
  ) => (
    <Pressable
      testID={`${testID}-${id}`}
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: busy }}
      hitSlop={4}
      style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: pressedBg }]}
    >
      {busy ? <ActivityIndicator size="small" color={fg} /> : icon}
    </Pressable>
  );

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      statusBarTranslucent={media}
      onRequestClose={onClose}
    >
      <SafeAreaView
        testID={testID}
        edges={media ? ['top', 'left', 'right'] : undefined}
        style={[styles.root, { backgroundColor: media ? MEDIA_BG : colors.bgCanvas }]}
      >
        {chromeHidden ? null : (
          <View
            style={[
              styles.toolbar,
              {
                borderBottomColor: media ? 'transparent' : colors.borderHairline,
                paddingHorizontal: spacing.sm,
              },
            ]}
          >
            {iconButton('close', 'Close preview', <X size={22} color={fg} />, onClose)}
            <View style={styles.titleBlock}>
              <Text numberOfLines={1} style={[typography.bodySemibold, styles.center, { color: fg }]}>
                {item.name}
              </Text>
              {subtitle ? (
                <Text testID={`${testID}-subtitle`} numberOfLines={1} style={[typography.caption, styles.center, { color: muted }]}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
            {toolbarActions}
            {iconButton('share', 'Share or export', <Share2 size={20} color={fg} />, onShare, shareBusy)}
            {iconButton('details', 'Details', <Info size={20} color={fg} />, () => onOpenDetails(item))}
          </View>
        )}
        {notice && !chromeHidden ? (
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
        ) : null}
        <View style={styles.body}>{children}</View>
      </SafeAreaView>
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
    minHeight: 52,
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
  center: {
    textAlign: 'center',
  },
  notice: {
    textAlign: 'center',
  },
  body: {
    flex: 1,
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
