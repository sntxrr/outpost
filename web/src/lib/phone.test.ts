import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPhoneViewport, PHONE_MEDIA_QUERY, subscribePhoneViewport, useIsPhone } from './phone';

interface ViewportState {
  width: number;
  height: number;
  coarse: boolean;
}

/**
 * Evaluates our exact CSS Media Queries Level 4 phone query against a simulated
 * viewport so tests exercise the real exported query string rather than a boolean stub.
 */
function evaluatePhoneQuery(query: string, viewport: ViewportState): boolean {
  const clauses = query.split(',').map((part) => part.trim());
  return clauses.some((clause) => {
    const tokens = [...clause.matchAll(/\(([^()]+)\)/g)].map((m) => m[1]!.trim());
    if (tokens.length === 0) return false;
    return tokens.every((token) => {
      const widthLt = /^width\s*<\s*(\d+)px$/.exec(token);
      if (widthLt) return viewport.width < Number(widthLt[1]);
      const heightLt = /^height\s*<\s*(\d+)px$/.exec(token);
      if (heightLt) return viewport.height < Number(heightLt[1]);
      if (token === 'pointer: coarse') return viewport.coarse;
      throw new Error(`unexpected media feature in PHONE_MEDIA_QUERY: ${token}`);
    });
  });
}

function createFakeMatchMedia(initial: ViewportState) {
  let state = { ...initial };
  const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();

  const matchMedia = vi.fn((query: string): MediaQueryList => {
    let set = listeners.get(query);
    if (!set) {
      set = new Set();
      listeners.set(query, set);
    }
    return {
      media: query,
      get matches() {
        return evaluatePhoneQuery(query, state);
      },
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') set.add(listener as (event: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') set.delete(listener as (event: MediaQueryListEvent) => void);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as MediaQueryList;
  });

  function setViewport(next: ViewportState) {
    const previous = new Map<string, boolean>();
    for (const query of listeners.keys()) {
      previous.set(query, evaluatePhoneQuery(query, state));
    }
    state = { ...next };
    for (const [query, set] of listeners.entries()) {
      const matches = evaluatePhoneQuery(query, state);
      if (matches !== previous.get(query)) {
        const event = { matches, media: query } as MediaQueryListEvent;
        for (const listener of [...set]) listener(event);
      }
    }
  }

  function listenerCount(query: string) {
    return listeners.get(query)?.size ?? 0;
  }

  return { matchMedia, setViewport, listenerCount };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('phone viewport helper', () => {
  it('is Node-safe when window or matchMedia is unavailable', () => {
    expect(PHONE_MEDIA_QUERY).toBe('(width < 768px), ((height < 500px) and (pointer: coarse))');
    expect(isPhoneViewport()).toBe(false);
    const unsubscribe = subscribePhoneViewport(() => {});
    expect(() => unsubscribe()).not.toThrow();

    function Probe() {
      return createElement('span', null, useIsPhone() ? 'phone' : 'desktop');
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<span>desktop</span>');
  });

  it('classifies wide, narrow, tablet, short desktop, and landscape touch phone viewports accurately', () => {
    const fake = createFakeMatchMedia({ width: 1280, height: 800, coarse: false });
    vi.stubGlobal('window', { matchMedia: fake.matchMedia });

    // Wide desktop: not phone
    expect(isPhoneViewport()).toBe(false);

    // Narrow upright phone: phone
    fake.setViewport({ width: 390, height: 844, coarse: true });
    expect(isPhoneViewport()).toBe(true);

    // Narrow desktop window (< 768px, fine pointer): phone
    fake.setViewport({ width: 767, height: 900, coarse: false });
    expect(isPhoneViewport()).toBe(true);

    // Tablet portrait at exact 768px cutoff: not phone
    fake.setViewport({ width: 768, height: 1024, coarse: true });
    expect(isPhoneViewport()).toBe(false);

    // Landscape touch phone (wide >= 768px, height < 500px, coarse pointer): phone
    fake.setViewport({ width: 844, height: 390, coarse: true });
    expect(isPhoneViewport()).toBe(true);

    // Short desktop window (wide >= 768px, height < 500px, fine pointer): not phone
    fake.setViewport({ width: 1024, height: 420, coarse: false });
    expect(isPhoneViewport()).toBe(false);

    // Touch screen at exact 500px height and >= 768px wide: not phone
    fake.setViewport({ width: 844, height: 500, coarse: true });
    expect(isPhoneViewport()).toBe(false);
  });

  it('notifies subscribers on live matchMedia transitions and cleans up listeners', () => {
    const fake = createFakeMatchMedia({ width: 1024, height: 768, coarse: true });
    vi.stubGlobal('window', { matchMedia: fake.matchMedia });

    const observed: boolean[] = [];
    const unsubscribe = subscribePhoneViewport(() => {
      observed.push(isPhoneViewport());
    });
    expect(fake.listenerCount(PHONE_MEDIA_QUERY)).toBe(1);

    // Rotate/resize into landscape touch phone
    fake.setViewport({ width: 844, height: 390, coarse: true });
    expect(observed).toEqual([true]);

    // Rotate to upright phone (still phone -> no spurious transition)
    fake.setViewport({ width: 390, height: 844, coarse: true });
    expect(observed).toEqual([true]);

    // Expand to tablet/desktop
    fake.setViewport({ width: 1024, height: 768, coarse: false });
    expect(observed).toEqual([true, false]);

    unsubscribe();
    expect(fake.listenerCount(PHONE_MEDIA_QUERY)).toBe(0);

    fake.setViewport({ width: 390, height: 844, coarse: true });
    expect(observed).toEqual([true, false]);
  });
});
