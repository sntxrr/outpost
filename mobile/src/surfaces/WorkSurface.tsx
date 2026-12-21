import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { BottomChromeInsetOffset } from '../layout';
import { useTheme } from '../theme';
import { shadowTokenToStyle } from './shadows';

export interface WorkSurfaceProps {
  readonly children: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  /** Adds responsive horizontal padding (16pt on tablet, 12pt on phone). */
  readonly padded?: boolean;
  /** Renders a frameless chrome wrapper (used when inner panes supply their own cards). */
  readonly frameless?: boolean;
  readonly testID?: string;
}

/**
 * Primary App canvas container rendering each Surface style distinctly:
 * - `inset` (Inset & Cards): 12pt outer margin on bgChrome, 10pt radius, sheet shadow + ring
 * - `hybrid` (Inset & Flat): 12pt outer margin on bgChrome, 10pt radius, sheet shadow + ring
 * - `flat` (Flat Architectural): 0pt margin, 0pt radius, no shadow, hairline chrome edges
 * - `phone` (Single Phone Look): 0pt margin, 0pt radius, no shadow, tight 12pt padding
 */
export function WorkSurface({
  children,
  style,
  padded = false,
  frameless = false,
  testID = 'work-surface',
}: WorkSurfaceProps) {
  const { theme } = useTheme();
  const { colors, shadows, surfaceMetrics } = theme;

  if (frameless) {
    return (
      <View
        testID={testID}
        style={[
          styles.base,
          { backgroundColor: colors.bgChrome },
          padded && { paddingHorizontal: surfaceMetrics.contentPaddingHorizontal },
          style,
        ]}
      >
        {children}
      </View>
    );
  }

  const sheetShadow = surfaceMetrics.workSurfaceUsesShadow
    ? shadowTokenToStyle(shadows.shadowSheet)
    : undefined;
  const hasRadius = surfaceMetrics.workSurfaceRadius > 0;

  // Keep shadow on the outer View (overflow: 'visible') and clip children inside
  // an inner View so iOS CALayer.masksToBounds never clips sheet drop shadows.
  return (
    <View
      testID={testID}
      style={[
        styles.base,
        {
          backgroundColor: colors.bgCanvas,
          margin: surfaceMetrics.workSurfaceMargin,
          borderRadius: surfaceMetrics.workSurfaceRadius,
        },
        sheetShadow,
      ]}
    >
      <View
        style={[
          styles.inner,
          hasRadius && {
            borderRadius: surfaceMetrics.workSurfaceRadius,
            overflow: 'hidden',
          },
          padded && { paddingHorizontal: surfaceMetrics.contentPaddingHorizontal },
          style,
        ]}
      >
        <BottomChromeInsetOffset amount={surfaceMetrics.workSurfaceMargin}>
          {children}
        </BottomChromeInsetOffset>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  inner: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
});
