import { ChevronLeft } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { BottomChromeInsetOffset, useResponsiveLayout } from '../layout';
import { useTheme } from '../theme';
import { HairlineDivider } from './HairlineDivider';
import { shadowTokenToStyle } from './shadows';
import { WorkSurface } from './WorkSurface';

export interface TwoPaneLayoutProps {
  readonly listPane: React.ReactNode;
  readonly detailPane: React.ReactNode;
  /** Whether an item is currently selected. */
  readonly hasSelection?: boolean;
  /** In 1-pane mode, controls whether the detail pane is open instead of the list pane. */
  readonly isDetailOpen?: boolean;
  /** Invoked when pressing the back button in 1-pane detail mode. */
  readonly onBack?: () => void;
  /** Label next to the back chevron in 1-pane detail mode. */
  readonly backLabel?: string;
  /** Optional empty state rendered in the detail pane on 2-pane tablets when nothing is selected. */
  readonly emptyDetail?: React.ReactNode;
  /** Fixed width for the list pane in 2-pane mode (defaults to 320pt, min 300pt). */
  readonly listPaneWidth?: number;
  readonly testID?: string;
}

/**
 * Responsive master/detail container for tablets (`>= 800pt`, two panes) and
 * single-pane windows (phones and compact tablets):
 * - `inset` (2-pane): two separate elevated rounded sheets separated by a 12pt chrome gap
 * - `hybrid` (2-pane): one floating rounded work sheet divided internally by a 1px vertical hairline
 * - `flat` (2-pane): full-bleed 0pt margin panes separated by a sharp 1px vertical hairline
 * - 1-pane (`phone` or `< 800pt`): shows either the list pane or the detail pane with a back bar
 */
export function TwoPaneLayout({
  listPane,
  detailPane,
  hasSelection = true,
  isDetailOpen = false,
  onBack,
  backLabel = 'Back',
  emptyDetail,
  listPaneWidth,
  testID = 'two-pane-layout',
}: TwoPaneLayoutProps) {
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, shadows, spacing, surfaceMetrics, chromeMetrics, typography } = theme;

  if (layout.paneCount === 2) {
    const resolvedListWidth = Math.max(
      chromeMetrics.listPaneMinWidth,
      listPaneWidth ?? Math.min(360, Math.round(layout.windowWidth * 0.36)),
    );
    const activeDetail = hasSelection ? detailPane : (emptyDetail ?? detailPane);

    // Inset & Cards: two distinct elevated sheets sitting on bgChrome.
    if (effectiveSurface === 'inset') {
      const sheetShadow = shadowTokenToStyle(shadows.shadowSheet);
      return (
        <View
          testID={testID}
          style={[
            styles.insetRow,
            {
              backgroundColor: colors.bgChrome,
              padding: surfaceMetrics.workSurfaceMargin,
              gap: spacing.md,
            },
          ]}
        >
          <View
            testID={`${testID}-list-pane`}
            style={[
              styles.paneBase,
              {
                width: resolvedListWidth,
                flex: 0,
                backgroundColor: colors.bgCanvas,
                borderRadius: surfaceMetrics.workSurfaceRadius,
              },
              sheetShadow,
            ]}
          >
            <View
              style={[
                styles.paneBase,
                { borderRadius: surfaceMetrics.workSurfaceRadius, overflow: 'hidden' },
              ]}
            >
              {listPane}
            </View>
          </View>
          <View
            testID={`${testID}-detail-pane`}
            style={[
              styles.paneBase,
              {
                flex: 1,
                backgroundColor: colors.bgCanvas,
                borderRadius: surfaceMetrics.workSurfaceRadius,
              },
              sheetShadow,
            ]}
          >
            <View
              style={[
                styles.paneBase,
                { borderRadius: surfaceMetrics.workSurfaceRadius, overflow: 'hidden' },
              ]}
            >
              <BottomChromeInsetOffset amount={surfaceMetrics.workSurfaceMargin}>
                {activeDetail}
              </BottomChromeInsetOffset>
            </View>
          </View>
        </View>
      );
    }

    // Inset & Flat (`hybrid`): one floating rounded sheet with a crisp 1px internal divider.
    if (effectiveSurface === 'hybrid') {
      return (
        <WorkSurface testID={testID} style={styles.splitRow}>
          <View
            testID={`${testID}-list-pane`}
            style={[styles.paneBase, { width: resolvedListWidth, flex: 0 }]}
          >
            {listPane}
          </View>
          <HairlineDivider orientation="vertical" testID={`${testID}-divider`} />
          <View testID={`${testID}-detail-pane`} style={[styles.paneBase, { flex: 1 }]}>
            {activeDetail}
          </View>
        </WorkSurface>
      );
    }

    // Flat Architectural (`flat`): full-bleed panes separated by 1px architectural hairlines.
    return (
      <WorkSurface testID={testID} style={styles.splitRow}>
        <View
          testID={`${testID}-list-pane`}
          style={[
            styles.paneBase,
            {
              width: resolvedListWidth,
              flex: 0,
              backgroundColor: colors.bgSidebar,
            },
          ]}
        >
          {listPane}
        </View>
        <HairlineDivider orientation="vertical" testID={`${testID}-divider`} />
        <View
          testID={`${testID}-detail-pane`}
          style={[styles.paneBase, { flex: 1, backgroundColor: colors.bgCanvas }]}
        >
          {activeDetail}
        </View>
      </WorkSurface>
    );
  }

  // Single-pane presentation (phone or tablet < 800pt).
  if (isDetailOpen && hasSelection) {
    return (
      <WorkSurface testID={testID}>
        {onBack ? (
          <View
            style={[
              styles.backBar,
              {
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Pressable
              testID={`${testID}-back-button`}
              onPress={onBack}
              accessibilityRole="button"
              accessibilityLabel={backLabel}
              style={({ pressed }) => [
                styles.backButton,
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <ChevronLeft size={18} color={colors.accentText} />
              <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                {backLabel}
              </Text>
            </Pressable>
          </View>
        ) : null}
        <View testID={`${testID}-detail-pane`} style={styles.paneBase}>
          {detailPane}
        </View>
      </WorkSurface>
    );
  }

  return (
    <WorkSurface testID={testID}>
      <View testID={`${testID}-list-pane`} style={styles.paneBase}>
        {listPane}
      </View>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  insetRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  splitRow: {
    flexDirection: 'row',
  },
  paneBase: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  backBar: {
    minHeight: 44,
    borderBottomWidth: 1,
    justifyContent: 'center',
  },
  backButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    minHeight: 36,
  },
});
