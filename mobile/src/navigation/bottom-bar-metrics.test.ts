import {
  computePhoneBottomBarHeight,
  computePhoneBottomBarPaddingBottom,
} from './bottom-bar-metrics';

describe('bottom-bar-metrics', () => {
  it('never subtracts from Android system navigation bar insets', () => {
    // 3-button Android nav bar (48dp) gets full inset + 6dp breathing room.
    expect(computePhoneBottomBarPaddingBottom(48, 'android')).toBe(54);
    expect(computePhoneBottomBarHeight(48, 'android')).toBe(111);

    // Gesture Android nav pill (24dp) gets full inset + 6dp breathing room.
    expect(computePhoneBottomBarPaddingBottom(24, 'android')).toBe(30);

    // Zero-inset Android device falls back to 8dp padding.
    expect(computePhoneBottomBarPaddingBottom(0, 'android')).toBe(8);
    expect(computePhoneBottomBarHeight(0, 'android')).toBe(65);
  });

  it('uses compact safe-area clearance on iOS matching EmailThreadView', () => {
    // iPhone with home indicator (34pt) -> 28pt bottom padding, 85pt total height.
    expect(computePhoneBottomBarPaddingBottom(34, 'ios')).toBe(28);
    expect(computePhoneBottomBarHeight(34, 'ios')).toBe(85);

    // Smaller positive inset still enforces >=16pt corner clearance.
    expect(computePhoneBottomBarPaddingBottom(20, 'ios')).toBe(16);

    // Home-button iPhone (0pt inset) -> 8pt bottom padding, 65pt total height.
    expect(computePhoneBottomBarPaddingBottom(0, 'ios')).toBe(8);
    expect(computePhoneBottomBarHeight(0, 'ios')).toBe(65);
  });
});
