import { Info } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import {
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilityName,
  type CapabilitySource,
} from '../auth/capabilities';
import { useTheme } from '../theme';
import { useOptionalCoreRuntime } from './root-providers';

export type CapabilityGateNoticeVariant = 'row' | 'inline' | 'banner';

export interface CapabilityGateNoticeProps {
  /** Named server capability required for the gated control (ADR-0037). */
  readonly capability: CapabilityName;
  /**
   * Optional explicit server capability list. When omitted, reads capabilities
   * from the signed-in `CoreRuntime` session (or treats as missing if unavailable).
   */
  readonly capabilities?: CapabilitySource;
  /** Optional control/feature heading displayed alongside the required-version line. */
  readonly featureLabel?: string;
  /** Optional supplementary explanation shown beneath the `"Needs Outpost server X or later"` line. */
  readonly description?: string;
  /** Optional override for the human-readable server version `X` in the notice copy. */
  readonly minServerVersion?: string | null;
  /** Visual framing preset (`row` default for settings/drawer controls, `inline` for compact slots, `banner` for full-width strips). */
  readonly variant?: CapabilityGateNoticeVariant;
  /** Control rendered normally when the required capability is advertised by the Instance. */
  readonly children?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Reusable ADR-0037 capability-gate control boundary.
 *
 * - When the Instance advertises `capability`: renders `children` (or `null` when omitted).
 * - When `capability` is absent: replaces the control with an accessible
 *   `"Needs Outpost server X or later"` notice so features are never silently
 *   hidden and taps never fail with `422`.
 */
export function CapabilityGateNotice({
  capability,
  capabilities,
  featureLabel,
  description,
  minServerVersion,
  variant = 'row',
  children,
  style,
  testID,
}: CapabilityGateNoticeProps) {
  const runtime = useOptionalCoreRuntime();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const sessionCapabilities =
    runtime?.authSession.state.status === 'signed_in'
      ? runtime.authSession.state.capabilities
      : undefined;
  const effectiveCapabilities = capabilities !== undefined ? capabilities : sessionCapabilities;

  if (hasCapability(effectiveCapabilities, capability)) {
    return children !== undefined ? <>{children}</> : null;
  }

  const message = formatCapabilityGateMessage(capability, minServerVersion);
  const resolvedTestID = testID ?? `capability-gate-notice-${capability}`;
  const accessibilityLabel = featureLabel ? `${featureLabel}: ${message}` : message;

  return (
    <View
      testID={resolvedTestID}
      accessible
      accessibilityRole="text"
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.base,
        variant === 'inline'
          ? {
              paddingVertical: spacing.xs,
              paddingHorizontal: spacing.sm,
              borderRadius: radii.sm,
              backgroundColor: colors.bgSubtle,
              borderWidth: 1,
              borderColor: colors.borderHairline,
            }
          : variant === 'banner'
            ? {
                paddingVertical: spacing.md,
                paddingHorizontal: spacing.lg,
                backgroundColor: colors.bgSubtle,
                borderBottomWidth: 1,
                borderBottomColor: colors.borderHairline,
              }
            : {
                paddingVertical: spacing.sm + 2,
                paddingHorizontal: spacing.md,
                borderRadius: radii.sm,
                backgroundColor: colors.bgSubtle,
                borderWidth: 1,
                borderColor: colors.borderHairline,
              },
        style,
      ]}
    >
      <Info
        size={variant === 'inline' ? 14 : 16}
        color={colors.textMuted}
        strokeWidth={1.85}
        style={styles.icon}
      />
      <View style={styles.copy}>
        {featureLabel ? (
          <Text
            style={[
              variant === 'inline' ? typography.caption : typography.bodyMedium,
              { color: colors.textSecondary },
            ]}
          >
            {featureLabel}
          </Text>
        ) : null}
        <Text
          testID={`${resolvedTestID}-message`}
          style={[
            variant === 'inline' ? typography.caption : typography.secondary,
            { color: colors.textMuted },
          ]}
        >
          {message}
        </Text>
        {description ? (
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            {description}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  icon: {
    marginTop: 2,
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
});
