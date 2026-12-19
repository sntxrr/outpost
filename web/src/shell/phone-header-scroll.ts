import { useEffect, useRef, useState, type RefObject } from 'react';
import { useIsPhone } from '../lib/phone';

export const PHONE_HEADER_HIDE_DELTA = 16;
export const PHONE_HEADER_REVEAL_DELTA = 16;
export const PHONE_HEADER_TOP_REVEAL_ZONE = 12;
export const PHONE_HEADER_INNER_MIN_BUFFER = 24;

export type PhoneScrollSource = 'document' | 'inner';

export interface PhoneHeaderState {
  hidden: boolean;
  scrollSource: PhoneScrollSource;
}

export interface ScrollTargetTracker {
  lastTop: number;
  anchorTop: number;
  direction: 'up' | 'down' | 'none';
  lastMaxScroll: number;
}

export interface ScrollSample {
  rawScrollTop: number;
  maxScroll: number;
  source: PhoneScrollSource;
  minHideTop: number;
  locked: boolean;
}

const DEFAULT_HEADER_STATE: PhoneHeaderState = {
  hidden: false,
  scrollSource: 'document',
};

export function createScrollTracker(initialTop = 0, initialMaxScroll = 0): ScrollTargetTracker {
  const clamped = Math.max(0, initialTop);
  return {
    lastTop: clamped,
    anchorTop: clamped,
    direction: 'none',
    lastMaxScroll: Math.max(0, initialMaxScroll),
  };
}

/**
 * Pure scroll state machine for hiding the phone Workspace Header on downward
 * scroll and revealing it on upward scroll or near the top, with hysteresis
 * and bounce/clamp protection.
 */
export function stepPhoneHeaderScroll(
  state: PhoneHeaderState,
  tracker: ScrollTargetTracker,
  sample: ScrollSample,
): { state: PhoneHeaderState; tracker: ScrollTargetTracker } {
  const maxScroll = Math.max(0, sample.maxScroll);

  // Ignore bottom rubber-band overscroll so snapping back does not flicker the header.
  if (maxScroll > 0 && sample.rawScrollTop > maxScroll) {
    return { state, tracker };
  }

  const top = Math.max(0, Math.min(sample.rawScrollTop, maxScroll));

  if (sample.locked) {
    return {
      state: state.hidden ? { hidden: false, scrollSource: sample.source } : state,
      tracker: { lastTop: top, anchorTop: top, direction: 'none', lastMaxScroll: maxScroll },
    };
  }

  if (top <= PHONE_HEADER_TOP_REVEAL_ZONE) {
    return {
      state: state.hidden ? { hidden: false, scrollSource: sample.source } : state,
      tracker: { lastTop: top, anchorTop: top, direction: 'none', lastMaxScroll: maxScroll },
    };
  }

  // When an inner scroll container grows taller (e.g. header collapsed) near its bottom,
  // the browser clamps scrollTop down to the smaller maxScroll. Do not treat that as upward scroll.
  if (
    sample.source === 'inner'
    && maxScroll < tracker.lastMaxScroll
    && top < tracker.lastTop
    && top >= maxScroll - 2
  ) {
    return {
      state,
      tracker: { lastTop: top, anchorTop: top, direction: 'none', lastMaxScroll: maxScroll },
    };
  }

  const step = top - tracker.lastTop;
  if (step === 0) {
    return {
      state,
      tracker: { ...tracker, lastMaxScroll: maxScroll },
    };
  }

  if (step > 0) {
    const nextAnchor = tracker.direction === 'down' ? tracker.anchorTop : tracker.lastTop;
    const downDistance = top - nextAnchor;
    const hasInnerHeadroom = sample.source !== 'inner' || maxScroll >= sample.minHideTop + PHONE_HEADER_INNER_MIN_BUFFER;
    if (!state.hidden && top >= sample.minHideTop && downDistance >= PHONE_HEADER_HIDE_DELTA && hasInnerHeadroom) {
      return {
        state: { hidden: true, scrollSource: sample.source },
        tracker: { lastTop: top, anchorTop: top, direction: 'down', lastMaxScroll: maxScroll },
      };
    }
    return {
      state,
      tracker: { lastTop: top, anchorTop: nextAnchor, direction: 'down', lastMaxScroll: maxScroll },
    };
  }

  const nextAnchor = tracker.direction === 'up' ? tracker.anchorTop : tracker.lastTop;
  const upDistance = nextAnchor - top;
  if (state.hidden && upDistance >= PHONE_HEADER_REVEAL_DELTA) {
    return {
      state: { hidden: false, scrollSource: sample.source },
      tracker: { lastTop: top, anchorTop: top, direction: 'up', lastMaxScroll: maxScroll },
    };
  }
  return {
    state,
    tracker: { lastTop: top, anchorTop: nextAnchor, direction: 'up', lastMaxScroll: maxScroll },
  };
}

const LOCKED_HEADER_SELECTOR = '[aria-expanded="true"], [data-popup-open]:not([aria-expanded="false"]), [data-phone-open="true"], [data-open="true"]';
const OVERLAY_ANCESTOR_SELECTOR = 'dialog, [role="dialog"], [role="alertdialog"], [role="menu"], .popover, .sheet, .dialog, .menu-popup';

/** True while keyboard focus or an open menu/popover/search belongs to the header. */
export function isHeaderInteractionLocked(
  header: Pick<HTMLElement, 'contains' | 'querySelector'> | null,
  activeElement: Node | null = typeof document !== 'undefined' ? document.activeElement : null,
): boolean {
  if (!header) return false;
  if (activeElement && header.contains(activeElement)) {
    return true;
  }
  return header.querySelector(LOCKED_HEADER_SELECTOR) !== null;
}

function measureTopChromeHeight(header: HTMLElement | null, main: HTMLElement | null, includeNotices: boolean): number {
  const headerHeight = header?.offsetHeight || 56;
  if (!includeNotices || !main) return headerHeight;
  let noticeHeight = 0;
  for (const child of main.children) {
    if (child instanceof HTMLElement && child.classList.contains('shell-notice')) {
      noticeHeight += child.offsetHeight;
    }
  }
  return headerHeight + noticeHeight;
}

function documentMaxScroll(): number {
  const doc = document.documentElement;
  return Math.max(0, doc.scrollHeight - window.innerHeight);
}

/**
 * Tracks phone scroll direction across both document scroll and inner scroll
 * containers inside `#workspace-main`, returning whether the Workspace Header
 * should be hidden.
 */
export function usePhoneHeaderScroll(
  headerRef: RefObject<HTMLElement | null>,
  mainRef: RefObject<HTMLElement | null>,
  resetKey: string,
): PhoneHeaderState {
  const isPhone = useIsPhone();
  const [state, setState] = useState<PhoneHeaderState>(DEFAULT_HEADER_STATE);
  const stateRef = useRef<PhoneHeaderState>(state);
  stateRef.current = state;
  const trackersRef = useRef(new WeakMap<EventTarget, ScrollTargetTracker>());

  useEffect(() => {
    const reset = () => {
      trackersRef.current = new WeakMap<EventTarget, ScrollTargetTracker>();
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        trackersRef.current.set(document, createScrollTracker(window.scrollY, documentMaxScroll()));
      }
      if (stateRef.current.hidden || stateRef.current.scrollSource !== 'document') {
        stateRef.current = DEFAULT_HEADER_STATE;
        setState(DEFAULT_HEADER_STATE);
      }
    };

    reset();
    if (!isPhone) return;

    const header = headerRef.current;
    const main = mainRef.current;
    // Programmatic mount scrolls (e.g. Calendar scrolling to the opening hour or
    // Mail restoring list scroll) must not hide the Workspace Header before the
    // user actually interacts with the page.
    let innerUserIntent = false;

    const markInnerUserIntent = () => {
      innerUserIntent = true;
    };

    const applySample = (target: EventTarget, sample: ScrollSample) => {
      const prevTracker = trackersRef.current.get(target) ?? createScrollTracker(0, sample.maxScroll);
      const { state: nextState, tracker: nextTracker } = stepPhoneHeaderScroll(
        stateRef.current,
        prevTracker,
        sample,
      );
      trackersRef.current.set(target, nextTracker);
      if (nextState.hidden !== stateRef.current.hidden || nextState.scrollSource !== stateRef.current.scrollSource) {
        stateRef.current = nextState;
        setState(nextState);
      }
    };

    const reveal = () => {
      if (!stateRef.current.hidden) return;
      const next: PhoneHeaderState = { hidden: false, scrollSource: stateRef.current.scrollSource };
      stateRef.current = next;
      setState(next);
    };

    const onDocumentScroll = () => {
      const headerEl = headerRef.current;
      const mainEl = mainRef.current;
      applySample(document, {
        rawScrollTop: window.scrollY,
        maxScroll: documentMaxScroll(),
        source: 'document',
        minHideTop: measureTopChromeHeight(headerEl, mainEl, true),
        locked: isHeaderInteractionLocked(headerEl),
      });
    };

    const onInnerScroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.scrollHeight <= target.clientHeight + 2) return;
      if (target.closest(OVERLAY_ANCESTOR_SELECTOR)) return;

      const maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      if (!innerUserIntent) {
        trackersRef.current.set(target, createScrollTracker(target.scrollTop, maxScroll));
        return;
      }

      const headerEl = headerRef.current;
      const mainEl = mainRef.current;
      const source: PhoneScrollSource = window.scrollY > 0 ? 'document' : 'inner';
      applySample(target, {
        rawScrollTop: target.scrollTop,
        maxScroll,
        source,
        minHideTop: measureTopChromeHeight(headerEl, mainEl, source === 'document'),
        locked: isHeaderInteractionLocked(headerEl),
      });
    };

    const onHeaderFocusIn = () => {
      reveal();
    };

    window.addEventListener('scroll', onDocumentScroll, { passive: true });
    main?.addEventListener('wheel', markInnerUserIntent, { capture: true, passive: true });
    main?.addEventListener('touchstart', markInnerUserIntent, { capture: true, passive: true });
    main?.addEventListener('pointerdown', markInnerUserIntent, { capture: true, passive: true });
    main?.addEventListener('keydown', markInnerUserIntent, { capture: true, passive: true });
    main?.addEventListener('scroll', onInnerScroll, { capture: true, passive: true });
    header?.addEventListener('focusin', onHeaderFocusIn);

    let observer: MutationObserver | null = null;
    if (header && typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => {
        if (isHeaderInteractionLocked(header)) reveal();
      });
      observer.observe(header, {
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'data-popup-open', 'data-phone-open', 'data-open'],
      });
    }

    return () => {
      window.removeEventListener('scroll', onDocumentScroll);
      main?.removeEventListener('wheel', markInnerUserIntent, { capture: true });
      main?.removeEventListener('touchstart', markInnerUserIntent, { capture: true });
      main?.removeEventListener('pointerdown', markInnerUserIntent, { capture: true });
      main?.removeEventListener('keydown', markInnerUserIntent, { capture: true });
      main?.removeEventListener('scroll', onInnerScroll, { capture: true });
      header?.removeEventListener('focusin', onHeaderFocusIn);
      observer?.disconnect();
    };
  }, [isPhone, resetKey, headerRef, mainRef]);

  return isPhone ? state : DEFAULT_HEADER_STATE;
}
