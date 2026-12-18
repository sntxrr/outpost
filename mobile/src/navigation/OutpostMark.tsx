import React from 'react';
import Svg, { Path, Rect } from 'react-native-svg';

import { useTheme } from '../theme';

export interface OutpostMarkProps {
  /** Rendered height in logical pt. Width scales proportionally (21:30). */
  readonly size?: number;
  readonly color?: string;
  readonly accentColor?: string;
  readonly testID?: string;
}

/**
 * Outpost's fire-lookout tower mark (matching `web/src/shell/outpost-mark.tsx`).
 * The tower silhouette follows `textPrimary` while the lookout hut beacon tracks `accent`.
 */
export function OutpostMark({
  size = 24,
  color,
  accentColor,
  testID = 'outpost-mark',
}: OutpostMarkProps) {
  const { theme } = useTheme();
  const ink = color ?? theme.colors.textPrimary;
  const beacon = accentColor ?? theme.colors.accent;
  const width = Math.round((size * 21) / 30);

  return (
    <Svg
      width={width}
      height={size}
      viewBox="5.5 1 21 30"
      fill="none"
      accessible={false}
      testID={testID}
    >
      <Rect x={15.15} y={1.5} width={1.7} height={1.9} fill={ink} />
      <Path d="M16 2.9L7.2 6.8V8.2H24.8V6.8L16 2.9Z" fill={ink} />
      <Rect x={9} y={8} width={2} height={5.4} fill={ink} />
      <Rect x={21} y={8} width={2} height={5.4} fill={ink} />
      <Rect x={13.9} y={9.6} width={4.2} height={3.9} rx={0.3} fill={beacon} />
      <Rect x={7} y={13.3} width={18} height={2.6} fill={ink} />
      <Path d="M10.2 15.9H12.4L8.7 30.5H6.4L10.2 15.9Z" fill={ink} />
      <Path d="M19.6 15.9H21.8L25.6 30.5H23.3L19.6 15.9Z" fill={ink} />
      <Path
        d="M11.2 16.5L22.4 22.8M20.8 16.5L9.6 22.8M9.6 22.8L24 29.2M22.4 22.8L8 29.2"
        stroke={ink}
        strokeWidth={1}
        strokeLinecap="butt"
      />
    </Svg>
  );
}
