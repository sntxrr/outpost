import React, { createContext, useContext, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';

import { applyWorkspaceWidth, computeLayout, type ResponsiveLayout } from './layout';

/** Width left for the active App beside a docked tablet `Workbench` (`null` = whole window). */
const WorkspaceWidthContext = createContext<number | null>(null);

export interface WorkspaceWidthProviderProps {
  readonly width: number | null;
  readonly children: React.ReactNode;
}

/**
 * Tells every `useResponsiveLayout()` below it how much width the App really has, so
 * two-pane Apps beside a docked `Workbench` reflow instead of cramping.
 */
export function WorkspaceWidthProvider({ width, children }: WorkspaceWidthProviderProps) {
  return React.createElement(WorkspaceWidthContext.Provider, { value: width }, children);
}

/**
 * Reads the current window dimensions and derives the ADR-0035 responsive layout.
 * Uses `Math.min(width, height)` as `shortSide` so rotated phones under 600pt
 * always remain in phone layout. Inside a `WorkspaceWidthProvider` (beside a docked
 * `Workbench`), pane decisions follow the narrower workspace.
 */
export function useResponsiveLayout(): ResponsiveLayout {
  const { width, height } = useWindowDimensions();
  const workspaceWidth = useContext(WorkspaceWidthContext);
  const shortSide = Math.min(width, height);

  return useMemo(
    () =>
      applyWorkspaceWidth(
        computeLayout({
          windowWidth: width,
          windowHeight: height,
          shortSide,
        }),
        workspaceWidth,
      ),
    [width, height, shortSide, workspaceWidth],
  );
}
