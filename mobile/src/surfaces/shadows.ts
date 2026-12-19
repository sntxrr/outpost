import type { ShadowToken } from '@outpost/design-tokens';
import type { ViewStyle } from 'react-native';

/**
 * Converts a design-tokens ShadowToken into React Native shadow + hairline ring styles.
 */
export function shadowTokenToStyle(token: ShadowToken): ViewStyle {
  return {
    shadowColor: token.shadowColor,
    shadowOffset: { width: token.offsetX, height: token.offsetY },
    shadowOpacity: token.shadowOpacity,
    shadowRadius: token.shadowRadius,
    elevation: token.elevation,
    borderColor: token.borderColor,
    borderWidth: token.borderWidth,
  };
}
