import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../theme';

export interface HairlineDividerProps {
  readonly orientation?: 'horizontal' | 'vertical';
  readonly insetStart?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Crisp 1px divider using the active palette's `borderHairline` token.
 */
export function HairlineDivider({
  orientation = 'horizontal',
  insetStart = 0,
  style,
  testID,
}: HairlineDividerProps) {
  const { theme } = useTheme();
  const thickness = theme.chromeMetrics.hairlineWidth;

  if (orientation === 'vertical') {
    return (
      <View
        testID={testID}
        style={[
          {
            width: thickness,
            backgroundColor: theme.colors.borderHairline,
            alignSelf: 'stretch',
          },
          style,
        ]}
      />
    );
  }

  return (
    <View
      testID={testID}
      style={[
        {
          height: thickness,
          backgroundColor: theme.colors.borderHairline,
          marginLeft: insetStart,
        },
        style,
      ]}
    />
  );
}
