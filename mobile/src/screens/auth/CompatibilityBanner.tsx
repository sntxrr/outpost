import { AlertTriangle, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  DEFAULT_MIN_REQUIRED_SERVER_VERSION,
  resolveCompatibilityNotice,
  type CompatibilityNotice,
  type ProtocolCompatibilityResult,
} from '@/auth';
import { useOptionalCoreRuntime, type AuthSessionState } from '@/core';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

export interface CompatibilityBannerProps {
  /** Direct pre-resolved notice, or evaluate from `compatibility` + `isSignedIn`/`isAdmin`. */
  readonly notice?: CompatibilityNotice | null;
  readonly compatibility?: ProtocolCompatibilityResult;
  readonly isSignedIn?: boolean;
  readonly isAdmin?: boolean;
  readonly onDismiss?: () => void;
  readonly onAction?: () => void;
  readonly actionLabel?: string;
}

/**
 * Edge-to-edge Flat Architectural notice banner for non-blocking protocol warnings:
 * - User "Update Outpost soon" banner one release before the app stops working.
 * - Post-sign-in Admin (`is_admin === true`) "Instance needs updating soon" notice.
 */
export function CompatibilityBanner({
  notice: explicitNotice,
  compatibility,
  isSignedIn = false,
  isAdmin,
  onDismiss,
  onAction,
  actionLabel,
}: CompatibilityBannerProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const resolvedNotice =
    explicitNotice !== undefined
      ? explicitNotice
      : compatibility
        ? resolveCompatibilityNotice({ compatibility, isSignedIn, isAdmin })
        : null;

  if (!resolvedNotice) {
    return null;
  }

  return (
    <View
      testID={`auth-compatibility-banner-${resolvedNotice.kind}`}
      accessibilityRole="alert"
      style={[
        styles.container,
        {
          backgroundColor: colors.bgSubtle,
        },
      ]}
    >
      <View
        style={[
          styles.accentBar,
          {
            backgroundColor: colors.statusWarn,
          },
        ]}
      />
      <View
        style={[
          styles.inner,
          {
            paddingHorizontal: spacing.lg,
            paddingVertical: spacing.md,
            gap: spacing.sm,
          },
        ]}
      >
        <AlertTriangle
          size={17}
          color={colors.statusWarn}
          strokeWidth={2}
          style={styles.icon}
        />
        <View style={styles.copy}>
          <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
            {resolvedNotice.title}
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            {resolvedNotice.message}
          </Text>
          {onAction && actionLabel ? (
            <Pressable
              testID={`auth-compatibility-banner-action-${resolvedNotice.kind}`}
              onPress={onAction}
              accessibilityRole="button"
              accessibilityLabel={actionLabel}
              style={styles.actionButton}
            >
              <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                {actionLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {onDismiss ? (
          <Pressable
            testID={`auth-compatibility-banner-dismiss-${resolvedNotice.kind}`}
            onPress={onDismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
            hitSlop={8}
            style={styles.dismissButton}
          >
            <X size={16} color={colors.textMuted} strokeWidth={1.85} />
          </Pressable>
        ) : null}
      </View>
      <HairlineDivider />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  accentBar: {
    height: 2,
    width: '100%',
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  icon: {
    marginTop: 2,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  actionButton: {
    marginTop: 6,
    minHeight: 32,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  dismissButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

export interface SignedInCompatibilityBannerProps {
  /** Optional explicit session state (defaults to `useOptionalCoreRuntime()?.authSession.state`). */
  readonly sessionState?: AuthSessionState;
  readonly minRequiredServerVersion?: string;
  readonly onDismiss?: () => void;
  readonly onAction?: () => void;
  readonly actionLabel?: string;
}

/**
 * Resolves the active signed-in compatibility notice (if any) from `AuthSessionState`.
 * Shared by `SignedInCompatibilityBanner` and `TabsLayout` so `AppShell` only mounts
 * its top banner slot when a warning banner will actually render.
 */
export function resolveSignedInCompatibilityNotice(
  sessionState: AuthSessionState | null | undefined,
  minRequiredServerVersion = DEFAULT_MIN_REQUIRED_SERVER_VERSION,
): CompatibilityNotice | null {
  if (!sessionState || sessionState.status !== 'signed_in') {
    return null;
  }

  const compatibility: ProtocolCompatibilityResult = {
    status: sessionState.protocolStatus,
    blocked: false,
    preservesLocalData: false,
    shouldWarnAppUpdateSoon: sessionState.protocolStatus === 'warn_app_update_soon',
    shouldWarnServerUpdateSoon: sessionState.protocolStatus === 'warn_server_update_soon',
    minRequiredServerVersion,
    minMobileProtocolRevision: 0,
  };

  return resolveCompatibilityNotice({
    compatibility,
    isSignedIn: true,
    isAdmin: sessionState.isAdmin,
  });
}

/**
 * Signed-in shell banner adapter for `#1047`: reads the signed-in `AuthSessionState`
 * (`protocolStatus` and post-sign-in `isAdmin`) and renders the User "Update Outpost soon"
 * banner or Admin-only "Instance needs updating soon" notice.
 */
export function SignedInCompatibilityBanner({
  sessionState,
  minRequiredServerVersion = DEFAULT_MIN_REQUIRED_SERVER_VERSION,
  onDismiss,
  onAction,
  actionLabel,
}: SignedInCompatibilityBannerProps) {
  const runtime = useOptionalCoreRuntime();
  const state = sessionState ?? runtime?.authSession.state;
  const notice = resolveSignedInCompatibilityNotice(state, minRequiredServerVersion);

  if (!notice) {
    return null;
  }

  return (
    <CompatibilityBanner
      notice={notice}
      onDismiss={onDismiss}
      onAction={onAction}
      actionLabel={actionLabel}
    />
  );
}
