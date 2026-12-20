import { Platform } from 'react-native';

/**
 * Shared phone bottom-bar vertical metrics so `BottomTabBar` and
 * `EmailThreadView`'s phone action bar render at the exact same height
 * across iOS and Android without overlapping Android's system navigation bar.
 */
export const PHONE_BOTTOM_BAR_BORDER_TOP = 1;
export const PHONE_BOTTOM_BAR_PADDING_TOP = 6;
export const PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT = 50;

/**
 * Computes bottom padding for upright-phone bottom bars:
 * - Android (edge-to-edge): `bottomSafeAreaInset` is the exact height of the
 *   opaque 3-button system navigation bar (e.g. 48dp) or gesture pill — never
 *   subtract from it, or the system bar overlaps tab labels.
 * - iOS: the home indicator floats inside a 34pt safe area, so
 *   `Math.max(inset - 6, 16)` clears both the home bar and rounded corners.
 */
export function computePhoneBottomBarPaddingBottom(
  bottomSafeAreaInset: number,
  platformOs: string = Platform.OS,
): number {
  if (platformOs === 'android') {
    return bottomSafeAreaInset > 0 ? bottomSafeAreaInset + 6 : 8;
  }
  return bottomSafeAreaInset > 0 ? Math.max(bottomSafeAreaInset - 6, 16) : 8;
}

export function computePhoneBottomBarHeight(
  bottomSafeAreaInset: number,
  platformOs: string = Platform.OS,
): number {
  return (
    PHONE_BOTTOM_BAR_BORDER_TOP +
    PHONE_BOTTOM_BAR_PADDING_TOP +
    PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT +
    computePhoneBottomBarPaddingBottom(bottomSafeAreaInset, platformOs)
  );
}
