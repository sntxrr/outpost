import { Layers } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useTheme } from '../src/theme';

export default function HomeScreen() {
  const { theme } = useTheme();
  const { colors, shadows, surfaceMetrics, typography, spacing } = theme;

  const sheetBorder = surfaceMetrics.workSurfaceUsesShadow
    ? {
        borderColor: shadows.shadowSheet.borderColor,
        borderWidth: shadows.shadowSheet.borderWidth,
      }
    : undefined;

  return (
    <SafeAreaView
      testID="outpost-mobile-root"
      style={[styles.chrome, { backgroundColor: colors.bgChrome }]}
    >
      <View
        style={[
          styles.surface,
          {
            backgroundColor: colors.bgCanvas,
            margin: surfaceMetrics.workSurfaceMargin,
            borderRadius: surfaceMetrics.workSurfaceRadius,
            padding: spacing.xl,
          },
          sheetBorder,
        ]}
      >
        <View
          style={[
            styles.iconBadge,
            {
              backgroundColor: colors.accentSoft,
              borderColor: colors.selectionBorder,
            },
          ]}
        >
          <Layers size={22} color={colors.accent} accessibilityLabel="Outpost" />
        </View>
        <Text style={[typography.display, { color: colors.textPrimary }]}>Outpost</Text>
        <Text style={[typography.body, styles.subtitle, { color: colors.textSecondary }]}>
          Mobile foundation scaffold ready.
        </Text>
        <Text
          testID="outpost-theme-summary"
          style={[typography.monoSmall, styles.meta, { color: colors.textMuted }]}
        >
          {`${theme.paletteName} · ${theme.colorMode} · ${theme.effectiveSurface}`}
        </Text>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  chrome: {
    flex: 1,
  },
  surface: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  iconBadge: {
    width: 48,
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  subtitle: {
    textAlign: 'center',
  },
  meta: {
    marginTop: 8,
  },
});
