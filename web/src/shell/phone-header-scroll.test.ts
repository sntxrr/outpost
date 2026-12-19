import { describe, expect, it } from 'vitest';
import {
  createScrollTracker,
  isHeaderInteractionLocked,
  PHONE_HEADER_HIDE_DELTA,
  PHONE_HEADER_REVEAL_DELTA,
  PHONE_HEADER_TOP_REVEAL_ZONE,
  stepPhoneHeaderScroll,
  type PhoneHeaderState,
  type ScrollTargetTracker,
} from './phone-header-scroll';

function runSequence(
  samples: Array<{
    rawScrollTop: number;
    maxScroll?: number;
    source?: 'document' | 'inner';
    minHideTop?: number;
    locked?: boolean;
  }>,
  initial: { state?: PhoneHeaderState; tracker?: ScrollTargetTracker } = {},
) {
  let state: PhoneHeaderState = initial.state ?? { hidden: false, scrollSource: 'document' };
  let tracker: ScrollTargetTracker = initial.tracker ?? createScrollTracker(0, 1000);
  const history: PhoneHeaderState[] = [];
  for (const sample of samples) {
    const next = stepPhoneHeaderScroll(state, tracker, {
      rawScrollTop: sample.rawScrollTop,
      maxScroll: sample.maxScroll ?? 1000,
      source: sample.source ?? 'document',
      minHideTop: sample.minHideTop ?? 56,
      locked: sample.locked ?? false,
    });
    state = next.state;
    tracker = next.tracker;
    history.push(state);
  }
  return { state, tracker, history };
}

describe('stepPhoneHeaderScroll', () => {
  it('hides on downward scroll past minHideTop + hysteresis and reveals on upward scroll', () => {
    const { history } = runSequence([
      { rawScrollTop: 20 }, // below minHideTop (56)
      { rawScrollTop: 50 }, // still below minHideTop
      { rawScrollTop: 70 }, // >= 56 and downDistance 70 >= 16 -> hide
      { rawScrollTop: 62 }, // upward jitter of 8px < 16 -> stay hidden
      { rawScrollTop: 50 }, // upward scroll of 20px >= 16 -> reveal
    ]);
    expect(history.map((s) => s.hidden)).toEqual([false, false, true, true, false]);
  });

  it('respects notice height in minHideTop so inline notices clear before the header hides', () => {
    const { history } = runSequence([
      { rawScrollTop: 60, minHideTop: 100 }, // header scrolled, notice still partly visible
      { rawScrollTop: 95, minHideTop: 100 }, // still < 100
      { rawScrollTop: 104, minHideTop: 100 }, // >= 100 -> hide
    ]);
    expect(history.map((s) => s.hidden)).toEqual([false, false, true]);
  });

  it('always reveals when returning into the top reveal zone', () => {
    const { history } = runSequence([
      { rawScrollTop: 140 }, // hide
      { rawScrollTop: PHONE_HEADER_TOP_REVEAL_ZONE }, // immediate reveal at top
    ]);
    expect(history.map((s) => s.hidden)).toEqual([true, false]);
  });

  it('ignores tiny downward jitters smaller than the hide threshold', () => {
    const { history } = runSequence(
      [
        { rawScrollTop: 100 + PHONE_HEADER_HIDE_DELTA - 4 },
      ],
      { tracker: createScrollTracker(100, 1000) },
    );
    expect(history.map((s) => s.hidden)).toEqual([false]);
  });

  it('ignores tiny upward jitters smaller than the reveal threshold', () => {
    const { history } = runSequence(
      [
        { rawScrollTop: 200 },
        { rawScrollTop: 200 - (PHONE_HEADER_REVEAL_DELTA - 4) },
      ],
    );
    expect(history.map((s) => s.hidden)).toEqual([true, true]);
  });

  it('ignores bottom rubber-band overscroll so bounce does not falsely reveal', () => {
    const { history } = runSequence([
      { rawScrollTop: 400, maxScroll: 400 },
      { rawScrollTop: 430, maxScroll: 400 }, // overscroll past bottom
      { rawScrollTop: 400, maxScroll: 400 }, // snap back to bottom (delta 0 vs clamped 400)
    ]);
    expect(history.map((s) => s.hidden)).toEqual([true, true, true]);
  });

  it('never hides when locked and immediately reveals if locked while hidden', () => {
    const { history } = runSequence([
      { rawScrollTop: 200, locked: true },
      { rawScrollTop: 260, locked: false },
      { rawScrollTop: 270, locked: true },
    ]);
    expect(history.map((s) => s.hidden)).toEqual([false, true, false]);
  });

  it('handles inner scroll containers with headroom and ignores clamp-only shrink at the bottom', () => {
    const { history } = runSequence([
      { rawScrollTop: 90, maxScroll: 60, source: 'inner', minHideTop: 56 }, // too little headroom (60 < 80)
      { rawScrollTop: 120, maxScroll: 300, source: 'inner', minHideTop: 56 }, // hides cleanly
      // Header collapses -> container grows 56px taller -> maxScroll drops from 300 to 244 and clamps scrollTop
      { rawScrollTop: 244, maxScroll: 244, source: 'inner', minHideTop: 56 },
    ]);
    expect(history.map((s) => ({ hidden: s.hidden, source: s.scrollSource }))).toEqual([
      { hidden: false, source: 'document' },
      { hidden: true, source: 'inner' },
      { hidden: true, source: 'inner' },
    ]);

    // If user is already at the bottom (300) and maxScroll clamps to 244, header stays hidden.
    const clampAtBottom = runSequence(
      [
        { rawScrollTop: 300, maxScroll: 300, source: 'inner', minHideTop: 56 },
        { rawScrollTop: 244, maxScroll: 244, source: 'inner', minHideTop: 56 },
      ],
    );
    expect(clampAtBottom.history.map((s) => s.hidden)).toEqual([true, true]);
  });
});

describe('isHeaderInteractionLocked', () => {
  it('detects focus inside the header and open menu/search attributes', () => {
    let focusedInside = false;
    let openSelectorMatch: string | null = null;
    const fakeHeader = {
      contains: () => focusedInside,
      querySelector: (selector: string) => (openSelectorMatch && selector.includes(openSelectorMatch) ? ({} as Element) : null),
    };
    const fakeNode = {} as Node;

    expect(isHeaderInteractionLocked(null, fakeNode)).toBe(false);
    expect(isHeaderInteractionLocked(fakeHeader, fakeNode)).toBe(false);

    focusedInside = true;
    expect(isHeaderInteractionLocked(fakeHeader, fakeNode)).toBe(true);
    focusedInside = false;
    expect(isHeaderInteractionLocked(fakeHeader, fakeNode)).toBe(false);

    for (const attr of ['aria-expanded="true"', '[data-popup-open]:not([aria-expanded="false"])', 'data-phone-open="true"', 'data-open="true"']) {
      openSelectorMatch = attr;
      expect(isHeaderInteractionLocked(fakeHeader, null), attr).toBe(true);
    }
    openSelectorMatch = null;
    expect(isHeaderInteractionLocked(fakeHeader, null)).toBe(false);
  });
});
