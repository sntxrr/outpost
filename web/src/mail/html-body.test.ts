import { describe, expect, it, vi } from 'vitest';
import {
  attachHTMLFrameFocusReclaim,
  reclaimHTMLFrameFocus,
  type FocusableElementLike,
  type FocusReclaimDocumentLike,
  type FocusReclaimWindowLike,
  type HTMLFrameLike,
} from './html-body';
import {
  clampPanX,
  computePinchTransform,
  MAX_HTML_FRAME_HEIGHT,
  maxUserZoomFor,
  measureHTMLFrame,
  MIN_HTML_FRAME_HEIGHT,
  prepareFullMessageHTML,
} from './html-body-layout';

function createFocusHarness({
  hasReadingPane = true,
  hasSelectedRow = true,
  initialVisibility = 'visible' as DocumentVisibilityState,
} = {}) {
  const readingPane: FocusableElementLike = { focus: vi.fn() };
  const selectedRow: FocusableElementLike = { focus: vi.fn() };
  const visibilityListeners = new Set<() => void>();
  const windowFocusListeners = new Set<() => void>();

  const frame: HTMLFrameLike = {
    blur: vi.fn(),
    closest: vi.fn((selector: string) =>
      hasReadingPane && selector.includes('.mail-reading-pane[tabindex]') ? readingPane : null,
    ),
  };

  let activeElement: unknown = null;
  let visibilityState: DocumentVisibilityState = initialVisibility;

  const doc: FocusReclaimDocumentLike = {
    get activeElement() {
      return activeElement;
    },
    get visibilityState() {
      return visibilityState;
    },
    querySelector: vi.fn((selector: string) =>
      hasSelectedRow && selector.includes('.mail-message-row') ? selectedRow : null,
    ),
    addEventListener: (_type, listener) => {
      visibilityListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      visibilityListeners.delete(listener);
    },
  };

  const win: FocusReclaimWindowLike = {
    addEventListener: (_type, listener) => {
      windowFocusListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      windowFocusListeners.delete(listener);
    },
  };

  return {
    frame,
    readingPane,
    selectedRow,
    doc,
    win,
    setActiveElement(el: unknown) {
      activeElement = el;
    },
    setVisibilityState(state: DocumentVisibilityState) {
      visibilityState = state;
    },
    dispatchVisibilityChange() {
      for (const listener of visibilityListeners) listener();
    },
    dispatchWindowFocus() {
      for (const listener of windowFocusListeners) listener();
    },
    listenerCounts() {
      return {
        visibility: visibilityListeners.size,
        windowFocus: windowFocusListeners.size,
      };
    },
  };
}

describe('HTML email iframe focus recovery', () => {
  it('blurs the iframe and focuses the reading pane with preventScroll on visibilitychange to visible', () => {
    const h = createFocusHarness({ initialVisibility: 'hidden' });
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    try {
      // Leaving the tab (`hidden`) must not blur or steal focus.
      h.dispatchVisibilityChange();
      expect(h.frame.blur).not.toHaveBeenCalled();
      expect(h.readingPane.focus).not.toHaveBeenCalled();

      // Returning to Outpost (`visible`) blurs the iframe and focuses the reading pane.
      h.setVisibilityState('visible');
      h.dispatchVisibilityChange();

      expect(h.frame.blur).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(h.selectedRow.focus).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  });

  it('reclaims focus on window focus when document.activeElement is the iframe', () => {
    const h = createFocusHarness();
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    try {
      h.dispatchWindowFocus();

      expect(h.frame.blur).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      detach();
    }
  });

  it('falls back to the selected message row when no focusable reading pane ancestor exists', () => {
    const h = createFocusHarness({ hasReadingPane: false, hasSelectedRow: true });
    h.setActiveElement(h.frame);

    expect(reclaimHTMLFrameFocus(h.frame, h.doc)).toBe(true);
    expect(h.frame.blur).toHaveBeenCalledTimes(1);
    expect(h.selectedRow.focus).toHaveBeenCalledTimes(1);
    expect(h.selectedRow.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('does nothing when focus is elsewhere or no iframe is mounted', () => {
    const h = createFocusHarness();
    const otherElement = { tagName: 'INPUT' };
    h.setActiveElement(otherElement);

    expect(reclaimHTMLFrameFocus(h.frame, h.doc)).toBe(false);
    expect(h.frame.blur).not.toHaveBeenCalled();
    expect(h.readingPane.focus).not.toHaveBeenCalled();

    expect(reclaimHTMLFrameFocus(null, h.doc)).toBe(false);
  });

  it('removes both event listeners on cleanup', () => {
    const h = createFocusHarness();
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    expect(h.listenerCounts()).toEqual({ visibility: 1, windowFocus: 1 });

    detach();
    expect(h.listenerCounts()).toEqual({ visibility: 0, windowFocus: 0 });

    h.dispatchVisibilityChange();
    h.dispatchWindowFocus();
    expect(h.frame.blur).not.toHaveBeenCalled();
  });
});

interface MockFrameOptions {
  scrollWidth?: number | ((width: number) => number);
  scrollHeight?: number | ((width: number, height: number) => number);
  textContent?: string;
  hasMedia?: boolean;
  throwOnContentDocument?: boolean;
  noDocument?: boolean;
}

function createMockIframe(opts: MockFrameOptions = {}): {
  iframe: HTMLIFrameElement;
  docElStyles: Map<string, string>;
  bodyStyles: Map<string, string>;
} {
  const docElStyles = new Map<string, string>();
  const bodyStyles = new Map<string, string>();
  const iframeStyle = { width: '', height: '', transform: '' };

  const currentWidth = () => Number.parseFloat(iframeStyle.width) || 0;
  const currentHeight = () => Number.parseFloat(iframeStyle.height) || 0;

  const evalWidth = () =>
    typeof opts.scrollWidth === 'function' ? opts.scrollWidth(currentWidth()) : (opts.scrollWidth ?? currentWidth());
  const evalHeight = () =>
    typeof opts.scrollHeight === 'function'
      ? opts.scrollHeight(currentWidth(), currentHeight())
      : (opts.scrollHeight ?? 200);

  const docEl = {
    style: {
      setProperty(prop: string, value: string) {
        docElStyles.set(prop, value);
      },
    },
    get scrollWidth() {
      return evalWidth();
    },
    get scrollHeight() {
      return evalHeight();
    },
    getBoundingClientRect: () => ({ bottom: evalHeight(), right: evalWidth() }),
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({ marginBottom: '0px' }),
      },
    },
  };

  const body = {
    style: {
      setProperty(prop: string, value: string) {
        bodyStyles.set(prop, value);
      },
    },
    textContent: opts.textContent ?? 'Hello email',
    querySelector: () => (opts.hasMedia ? {} : null),
    get scrollWidth() {
      return evalWidth();
    },
    get scrollHeight() {
      return evalHeight();
    },
    getBoundingClientRect: () => ({ bottom: evalHeight(), right: evalWidth() }),
  };

  const fakeDoc = {
    documentElement: docEl,
    body,
    defaultView: { scrollTo: vi.fn() },
  };

  const iframe = {
    style: iframeStyle,
    get contentDocument() {
      if (opts.throwOnContentDocument) throw new DOMException('Blocked', 'SecurityError');
      if (opts.noDocument) return null;
      return fakeDoc;
    },
  } as unknown as HTMLIFrameElement;

  return { iframe, docElStyles, bodyStyles };
}

describe('HTML email auto-sizing, scaling, fallback, and pinch math', () => {
  it('measures a normal fluid email at scale 1 with no nested scrollbars', () => {
    const { iframe, docElStyles, bodyStyles } = createMockIframe({
      scrollWidth: (w) => w,
      scrollHeight: 420,
    });

    const result = measureHTMLFrame(iframe, 600);
    expect(result).toEqual({
      status: 'ok',
      layout: {
        unscaledWidth: 600,
        unscaledHeight: 420,
        baseScale: 1,
        stageHeight: 420,
      },
    });
    expect(docElStyles.get('overflow')).toBe('hidden');
    expect(docElStyles.get('height')).toBe('auto');
    expect(bodyStyles.get('height')).toBe('auto');
  });

  it('scales wide fixed-width emails down to fit the pane width with zero overflow', () => {
    const { iframe } = createMockIframe({
      scrollWidth: () => 800,
      scrollHeight: (w) => (w >= 800 ? 1000 : 1400),
    });

    const result = measureHTMLFrame(iframe, 400);
    expect(result).toEqual({
      status: 'ok',
      layout: {
        unscaledWidth: 800,
        unscaledHeight: 1000,
        baseScale: 0.5,
        stageHeight: 500,
      },
    });
  });

  it('hugs short emails with only the minimum height floor', () => {
    const { iframe } = createMockIframe({
      scrollWidth: (w) => w,
      scrollHeight: 96,
    });

    const result = measureHTMLFrame(iframe, 600);
    expect(result).toEqual({
      status: 'ok',
      layout: {
        unscaledWidth: 600,
        unscaledHeight: 96,
        baseScale: 1,
        stageHeight: 96,
      },
    });

    const tiny = createMockIframe({ scrollWidth: (w) => w, scrollHeight: 24 });
    const tinyResult = measureHTMLFrame(tiny.iframe, 600);
    expect(tinyResult.status).toBe('ok');
    if (tinyResult.status === 'ok') {
      expect(tinyResult.layout.stageHeight).toBe(MIN_HTML_FRAME_HEIGHT);
    }
  });

  it('skips measurement cleanly when container width is 0', () => {
    const { iframe } = createMockIframe({ scrollHeight: 300 });
    expect(measureHTMLFrame(iframe, 0)).toEqual({ status: 'skipped' });
  });

  it('reports failure when contentDocument is inaccessible, missing, invalid, or still overflows', () => {
    const blocked = createMockIframe({ throwOnContentDocument: true });
    expect(measureHTMLFrame(blocked.iframe, 500)).toEqual({ status: 'failed', reason: 'access-error' });

    const missing = createMockIframe({ noDocument: true });
    expect(measureHTMLFrame(missing.iframe, 500)).toEqual({ status: 'failed', reason: 'no-document' });

    const invalid = createMockIframe({ scrollHeight: 0, textContent: 'Non-empty email' });
    expect(measureHTMLFrame(invalid.iframe, 500)).toEqual({ status: 'failed', reason: 'invalid-height' });

    // Simulated 100vh feedback loop where scrollHeight always exceeds applied height.
    const runaway = createMockIframe({
      scrollWidth: (w) => w,
      scrollHeight: (_w, h) => h + 200,
    });
    const runawayResult = measureHTMLFrame(runaway.iframe, 500);
    expect(runawayResult.status).toBe('failed');
    if (runawayResult.status === 'failed') {
      expect(runawayResult.reason).toBe('clipped');
      expect(runawayResult.layout?.unscaledHeight).toBeLessThanOrEqual(MAX_HTML_FRAME_HEIGHT);
    }
  });

  it('computes in-pane pinch zoom and clamps horizontal pan cleanly', () => {
    const zoomed = computePinchTransform({
      startZoom: 1,
      startDist: 100,
      currentDist: 200,
      baseScale: 0.5,
      stageWidth: 360,
      unscaledWidth: 720,
      startPanX: 0,
      startMidX: 180,
      currentMidX: 180,
    });
    expect(zoomed.userZoom).toBe(2);
    expect(zoomed.effectiveScale).toBe(1);
    expect(zoomed.panX).toBe(-180);
    expect(maxUserZoomFor(0.4)).toBeGreaterThanOrEqual(5);

    // Pinching back down snaps cleanly to 1x and panX 0.
    const snapped = computePinchTransform({
      startZoom: 2,
      startDist: 200,
      currentDist: 100,
      baseScale: 0.5,
      stageWidth: 360,
      unscaledWidth: 720,
      startPanX: -180,
      startMidX: 180,
      currentMidX: 180,
    });
    expect(snapped).toEqual({ userZoom: 1, panX: 0, effectiveScale: 0.5 });
    expect(clampPanX(-999, 360, 720, 1)).toBe(-360);
    expect(clampPanX(50, 360, 720, 1)).toBe(0);
  });

  it('prepares standalone HTML for View full message with resolved proxy URLs and title', () => {
    const raw =
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head>' +
      '<body><img src="/api/v1/mail/remote-image?u=1"><div style="background:url(&#34;/api/v1/mail/remote-image?u=2&#34;)"></div></body></html>';
    const out = prepareFullMessageHTML(raw, 'https://mail.example.test/', 'Q4 <Report> & Notes');
    expect(out).toContain('<title>Q4 &lt;Report&gt; &amp; Notes</title>');
    expect(out).toContain('src="https://mail.example.test/api/v1/mail/remote-image?u=1"');
    expect(out).toContain('&#34;https://mail.example.test/api/v1/mail/remote-image?u=2&#34;');
    expect(out).toContain('Content-Security-Policy');
  });
});
