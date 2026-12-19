import { ArrowUpCircle, RefreshCw, ServerOff } from 'lucide-react-native';
import React from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { OutpostMark } from '@/navigation';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

const IOS_STORE_URL = 'https://apps.apple.com/';
const ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost';

export interface ServerTooOldScreenProps {
  readonly instanceUrl: string;
  readonly serverVersion?: string;
  readonly requiredServerVersion: string;
  readonly message?: string;
  readonly onRetry?: () => void;
  readonly onChangeInstance?: () => void;
}

/**
 * Full-screen Flat Architectural block shown before sign-in when an Instance's
 * mobile protocol revision is below what this app supports (ADR-0037).
 * Names the required minimum Outpost server version so the User knows what to
 * ask their Admin for.
 */
export function ServerTooOldScreen({
  instanceUrl,
  serverVersion,
  requiredServerVersion,
  message,
  onRetry,
  onChangeInstance,
}: ServerTooOldScreenProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const detailText =
    message ??
    `This Instance needs Outpost ${requiredServerVersion} or later before you can sign in from this app. Ask your Instance Admin to upgrade Outpost, then try again.`;

  return (
    <ScrollView
      testID="auth-server-too-old-screen"
      style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
      contentContainerStyle={{
        paddingTop: insets.top + spacing.xxl,
        paddingBottom: insets.bottom + spacing.xxxl,
      }}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.column}>
        <View style={[styles.headerBlock, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
          <View style={styles.brandRow}>
            <OutpostMark size={26} />
            <ServerOff size={20} color={colors.statusWarn} strokeWidth={1.85} />
          </View>
          <Text style={[typography.display, { color: colors.textPrimary }]}>
            Instance update required
          </Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{detailText}</Text>
        </View>

        <HairlineDivider style={{ marginVertical: spacing.lg }} />

        <View style={[styles.metaTable, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
          <View style={styles.metaRow}>
            <Text style={[typography.caption, { color: colors.textMuted }]}>Instance</Text>
            <Text
              numberOfLines={1}
              style={[typography.mono, { color: colors.textPrimary, flexShrink: 1 }]}
            >
              {instanceUrl}
            </Text>
          </View>
          {serverVersion ? (
            <View style={styles.metaRow}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Current version
              </Text>
              <Text style={[typography.mono, { color: colors.textSecondary }]}>
                {`Outpost ${serverVersion}`}
              </Text>
            </View>
          ) : null}
          <View style={styles.metaRow}>
            <Text style={[typography.caption, { color: colors.textMuted }]}>Required version</Text>
            <Text style={[typography.mono, { color: colors.accentText }]}>
              {`Outpost ${requiredServerVersion} or later`}
            </Text>
          </View>
        </View>

        <HairlineDivider style={{ marginVertical: spacing.lg }} />

        <View style={[styles.actions, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
          {onRetry ? (
            <Pressable
              testID="auth-retry-compatibility-button"
              onPress={onRetry}
              accessibilityRole="button"
              accessibilityLabel="Check Instance again"
              style={({ pressed }) => [
                styles.primaryButton,
                {
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                },
              ]}
            >
              <RefreshCw size={16} color={colors.accentFg} strokeWidth={2} />
              <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                Check again
              </Text>
            </Pressable>
          ) : null}

          {onChangeInstance ? (
            <Pressable
              testID="auth-change-instance-button"
              onPress={onChangeInstance}
              accessibilityRole="button"
              accessibilityLabel="Use a different Instance address"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Use a different Instance
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </ScrollView>
  );
}

export interface AppTooOldScreenProps {
  readonly instanceUrl?: string;
  readonly serverVersion?: string;
  readonly minMobileProtocolRevision?: number;
  readonly message?: string;
  readonly onOpenStore?: () => void;
  readonly onRetry?: () => void;
  readonly onChangeInstance?: () => void;
}

/**
 * Full-screen Flat Architectural update screen shown when the Instance requires
 * a newer version of the Outpost mobile app (`app_too_old`, ADR-0037).
 *
 * Explicitly preserves local credentials, databases, and Pending Changes without
 * revoking or wiping so updating from the store keeps everything intact.
 */
export function AppTooOldScreen({
  instanceUrl,
  serverVersion,
  message,
  onOpenStore,
  onRetry,
  onChangeInstance,
}: AppTooOldScreenProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const storeName = Platform.OS === 'android' ? 'Google Play' : 'the App Store';

  const handleOpenStore = () => {
    if (onOpenStore) {
      onOpenStore();
      return;
    }
    const target = Platform.OS === 'android' ? ANDROID_STORE_URL : IOS_STORE_URL;
    void Linking.openURL(target).catch(() => undefined);
  };

  return (
    <ScrollView
      testID="auth-app-too-old-screen"
      style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
      contentContainerStyle={{
        paddingTop: insets.top + spacing.xxl,
        paddingBottom: insets.bottom + spacing.xxxl,
      }}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.column}>
        <View style={[styles.headerBlock, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
          <View style={styles.brandRow}>
            <OutpostMark size={26} />
            <ArrowUpCircle size={20} color={colors.accentText} strokeWidth={1.85} />
          </View>
          <Text style={[typography.display, { color: colors.textPrimary }]}>
            Update Outpost to continue
          </Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>
            {message ??
              `This version of the Outpost app is too old for your Instance. Update from ${storeName} to keep using Outpost.`}
          </Text>
        </View>

        <HairlineDivider style={{ marginVertical: spacing.lg }} />

        <View
          style={[
            styles.preserveNotice,
            {
              backgroundColor: colors.bgSubtle,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
              gap: spacing.xs,
            },
          ]}
        >
          <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
            Your local data stays safe
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            Your sign-in and any changes waiting to send remain untouched on this device. Once you
            update Outpost, everything will pick up right where you left off.
          </Text>
        </View>

        {instanceUrl || serverVersion ? (
          <>
            <HairlineDivider />
            <View
              style={[
                styles.metaTable,
                { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.sm },
              ]}
            >
              {instanceUrl ? (
                <View style={styles.metaRow}>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Instance</Text>
                  <Text
                    numberOfLines={1}
                    style={[typography.mono, { color: colors.textPrimary, flexShrink: 1 }]}
                  >
                    {instanceUrl}
                  </Text>
                </View>
              ) : null}
              {serverVersion ? (
                <View style={styles.metaRow}>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    Instance version
                  </Text>
                  <Text style={[typography.mono, { color: colors.textSecondary }]}>
                    {`Outpost ${serverVersion}`}
                  </Text>
                </View>
              ) : null}
            </View>
          </>
        ) : null}

        <HairlineDivider style={{ marginBottom: spacing.lg }} />

        <View style={[styles.actions, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
          <Pressable
            testID="auth-open-store-button"
            onPress={handleOpenStore}
            accessibilityRole="button"
            accessibilityLabel={`Update from ${storeName}`}
            style={({ pressed }) => [
              styles.primaryButton,
              {
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <ArrowUpCircle size={16} color={colors.accentFg} strokeWidth={2} />
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
              {`Update from ${storeName}`}
            </Text>
          </Pressable>

          {onRetry ? (
            <Pressable
              testID="auth-retry-compatibility-button"
              onPress={onRetry}
              accessibilityRole="button"
              accessibilityLabel="Check again"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Check again
              </Text>
            </Pressable>
          ) : null}

          {onChangeInstance ? (
            <Pressable
              testID="auth-change-instance-button"
              onPress={onChangeInstance}
              accessibilityRole="button"
              accessibilityLabel="Use a different Instance address"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                Use a different Instance
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  column: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
  },
  headerBlock: {
    width: '100%',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  metaTable: {
    width: '100%',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  preserveNotice: {
    width: '100%',
  },
  actions: {
    width: '100%',
  },
  primaryButton: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  secondaryButton: {
    minHeight: 46,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
});
