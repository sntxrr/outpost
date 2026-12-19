import { resolveScrubTarget } from './useNavScrub';

describe('resolveScrubTarget', () => {
  const horizontalBounds = { x: 0, y: 780, width: 360, height: 60 };
  const verticalBounds = { x: 44, y: 12, width: 52, height: 300 };

  it('maps horizontal bottom-bar coordinates to the six App indices and clamps edges', () => {
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 10, pageY: 800, axis: 'horizontal', itemCount: 6 }),
    ).toBe(0);
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 70, pageY: 800, axis: 'horizontal', itemCount: 6 }),
    ).toBe(1);
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 200, pageY: 810, axis: 'horizontal', itemCount: 6 }),
    ).toBe(3);
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 359, pageY: 810, axis: 'horizontal', itemCount: 6 }),
    ).toBe(5);
    // Clamps gracefully when finger slips slightly past left/right screen edge
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: -8, pageY: 810, axis: 'horizontal', itemCount: 6 }),
    ).toBe(0);
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 390, pageY: 810, axis: 'horizontal', itemCount: 6 }),
    ).toBe(5);
  });

  it('cancels horizontal scrub when dragging too far above the bottom tab bar', () => {
    // 50pt above bar -> still active
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 150, pageY: 730, axis: 'horizontal', itemCount: 6 }),
    ).toBe(2);
    // 80pt above bar (> 72pt cancel threshold) -> cancels
    expect(
      resolveScrubTarget({ bounds: horizontalBounds, pageX: 150, pageY: 700, axis: 'horizontal', itemCount: 6 }),
    ).toBeNull();
  });

  it('maps vertical sideways-strip / rail coordinates and cancels when dragging far right', () => {
    expect(
      resolveScrubTarget({ bounds: verticalBounds, pageX: 70, pageY: 20, axis: 'vertical', itemCount: 6 }),
    ).toBe(0);
    expect(
      resolveScrubTarget({ bounds: verticalBounds, pageX: 70, pageY: 165, axis: 'vertical', itemCount: 6 }),
    ).toBe(3);
    expect(
      resolveScrubTarget({ bounds: verticalBounds, pageX: 70, pageY: 308, axis: 'vertical', itemCount: 6 }),
    ).toBe(5);
    // 90pt to the right of the strip (> 72pt) -> cancels
    expect(
      resolveScrubTarget({ bounds: verticalBounds, pageX: 186, pageY: 165, axis: 'vertical', itemCount: 6 }),
    ).toBeNull();
  });
});
