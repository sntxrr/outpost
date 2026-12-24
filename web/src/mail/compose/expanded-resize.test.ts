import { describe, expect, it } from 'vitest';
import {
  clampExpandedHeight,
  defaultExpandedHeight,
  expandedHeightBounds,
  expandedResizeKeyAction,
  symmetricExpandedHeight,
} from './expanded-resize';

describe('expanded-resize math and keyboard helpers', () => {
  it('computes symmetric height change from top and bottom handles', () => {
    // Bottom handle: dragging down (+deltaY) grows symmetrically by 2 * deltaY.
    expect(symmetricExpandedHeight('bottom', 600, 50)).toBe(700);
    expect(symmetricExpandedHeight('bottom', 600, -40)).toBe(520);

    // Top handle: dragging up (-deltaY) grows symmetrically by 2 * |deltaY|.
    expect(symmetricExpandedHeight('top', 600, -50)).toBe(700);
    expect(symmetricExpandedHeight('top', 600, 40)).toBe(520);
  });

  it('clamps expanded height between minimum (22rem) and 100dvh - 4rem', () => {
    // Viewport 900px, 16px root font: min = 352px, max = 900 - 64 = 836px.
    expect(expandedHeightBounds(900, 16)).toEqual({ min: 352, max: 836 });
    expect(defaultExpandedHeight(900, 16)).toBe(768); // 48rem = 768px < 836px
    expect(clampExpandedHeight(200, 900, 16)).toBe(352);
    expect(clampExpandedHeight(950, 900, 16)).toBe(836);
    expect(clampExpandedHeight(640.4, 900, 16)).toBe(640);

    // Shorter viewport 720px: max = 656px; default 48rem clamps to 656px.
    expect(expandedHeightBounds(720, 16)).toEqual({ min: 352, max: 656 });
    expect(defaultExpandedHeight(720, 16)).toBe(656);

    // Very short viewport where max < 22rem: min collapses cleanly to max.
    expect(expandedHeightBounds(360, 16)).toEqual({ min: 296, max: 296 });
    expect(clampExpandedHeight(400, 360, 16)).toBe(296);
  });

  it('handles keyboard resize actions for top and bottom edge separators', () => {
    const bounds = { min: 352, max: 836 };

    // Bottom edge: ArrowDown grows, ArrowUp shrinks.
    expect(expandedResizeKeyAction('ArrowDown', { edge: 'bottom', current: 600, bounds })).toEqual({
      handled: true,
      next: 632,
    });
    expect(expandedResizeKeyAction('ArrowDown', { edge: 'bottom', current: 600, shiftKey: true, bounds })).toEqual({
      handled: true,
      next: 696,
    });
    expect(expandedResizeKeyAction('ArrowUp', { edge: 'bottom', current: 600, bounds })).toEqual({
      handled: true,
      next: 568,
    });

    // Top edge: ArrowUp grows, ArrowDown shrinks.
    expect(expandedResizeKeyAction('ArrowUp', { edge: 'top', current: 600, bounds })).toEqual({
      handled: true,
      next: 632,
    });
    expect(expandedResizeKeyAction('ArrowUp', { edge: 'top', current: 600, shiftKey: true, bounds })).toEqual({
      handled: true,
      next: 696,
    });
    expect(expandedResizeKeyAction('ArrowDown', { edge: 'top', current: 600, bounds })).toEqual({
      handled: true,
      next: 568,
    });

    // Clamping, Home/End, Enter reset, and unhandled keys.
    expect(expandedResizeKeyAction('Home', { edge: 'bottom', current: 600, bounds })).toEqual({
      handled: true,
      next: 352,
    });
    expect(expandedResizeKeyAction('End', { edge: 'top', current: 600, bounds })).toEqual({
      handled: true,
      next: 836,
    });
    expect(expandedResizeKeyAction('Enter', { edge: 'bottom', current: 600, bounds })).toEqual({
      handled: true,
      next: null,
    });
    expect(expandedResizeKeyAction('ArrowLeft', { edge: 'bottom', current: 600, bounds })).toEqual({
      handled: false,
    });
    expect(expandedResizeKeyAction('Escape', { edge: 'top', current: 600, bounds })).toEqual({
      handled: false,
    });
  });
});
