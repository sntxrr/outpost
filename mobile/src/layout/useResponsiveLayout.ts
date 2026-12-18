import { useMemo } from 'react';
import { useWindowDimensions } from 'react-native';

import { computeLayout, type ResponsiveLayout } from './layout';

/**
 * Reads the current window dimensions and derives the ADR-0035 responsive layout.
 * Uses `Math.min(width, height)` as `shortSide` so rotated phones under 600pt
 * always remain in phone layout.
 */
export function useResponsiveLayout(): ResponsiveLayout {
  const { width, height } = useWindowDimensions();
  const shortSide = Math.min(width, height);

  return useMemo(
    () =>
      computeLayout({
        windowWidth: width,
        windowHeight: height,
        shortSide,
      }),
    [width, height, shortSide],
  );
}
