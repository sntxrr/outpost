import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PHONE_MEDIA_QUERY } from '../lib/phone';
import {
  appearanceKey,
  bootstrapAppearance,
  renderAppearanceBootstrapScript,
  resolveAppearance,
  schemeQuery,
  themeIDs,
  themeNames,
} from './theme';

const here = dirname(fileURLToPath(import.meta.url));
const palettesCSS = readFileSync(resolve(here, 'palettes.css'), 'utf8');

describe('theme palette catalog', () => {
  it('ships all 14 paired palettes with Nord keeping the nordic stored ID', () => {
    expect(themeIDs).toEqual([
      'graphite',
      'cobalt',
      'crimson',
      'stone',
      'evergreen',
      'tokyo-night',
      'catppuccin',
      'nordic',
      'starship',
      'retro-82',
      'lumon',
      'jade-horse',
      'hackerman',
      'ethereal',
    ]);
    expect(themeNames.nordic).toBe('Nord');
    expect(Object.values(themeNames)).not.toContain('Nordic Frost');
  });

  it('defines matching CSS light-dark token blocks for every palette', () => {
    const blocks = [...palettesCSS.matchAll(/([^{}]+)\{([^{}]*--bg-canvas[^{}]*)\}/g)];
    const defaultTokens = [...(blocks[0]?.[2] ?? '').matchAll(/--([a-z-]+):/g)].map((m) => m[1]).sort();
    expect(defaultTokens.length).toBeGreaterThan(20);

    for (const id of themeIDs) {
      if (id === 'graphite') continue;
      const selector = `:root[data-theme="${id}"], [data-palette-preview="${id}"]`;
      const block = blocks.find((b) => b[1]?.trim() === selector);
      expect(block, `missing CSS block for ${id}`).toBeDefined();
      const tokens = [...(block?.[2] ?? '').matchAll(/--([a-z-]+):/g)].map((m) => m[1]).sort();
      expect(tokens, `token mismatch for ${id}`).toEqual(defaultTokens);
      expect(block?.[2], `${id} tokens must use light-dark()`).toContain('light-dark(');
    }
  });

  it('defines --waiting-surface across all 14 themes in Light and Dark with >= 4.5:1 text contrast', () => {
    const parseHex = (hex: string): [number, number, number] => {
      const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
      if (!m) throw new Error(`expected 6-digit hex color, got ${hex}`);
      const n = parseInt(m[1]!, 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const luminance = ([r, g, b]: [number, number, number]) => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrast = (a: string, b: string) => {
      const la = luminance(parseHex(a));
      const lb = luminance(parseHex(b));
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const lightDarkPair = (body: string, name: string): [string, string] => {
      const re = new RegExp(`--${name}:\\s*light-dark\\((#[0-9a-f]{6}),\\s*(#[0-9a-f]{6})\\)`, 'i');
      const m = re.exec(body);
      if (!m) throw new Error(`missing light-dark hex token --${name}`);
      return [m[1]!, m[2]!];
    };

    const blocks = [...palettesCSS.matchAll(/([^{}]+)\{([^{}]*--bg-canvas[^{}]*)\}/g)];
    expect(blocks.length).toBe(14);

    for (const id of themeIDs) {
      const block = id === 'graphite'
        ? blocks[0]
        : blocks.find((b) => b[1]?.trim() === `:root[data-theme="${id}"], [data-palette-preview="${id}"]`);
      expect(block, `missing CSS block for ${id}`).toBeDefined();
      const body = block![2]!;
      const [waitLight, waitDark] = lightDarkPair(body, 'waiting-surface');
      const [elevLight, elevDark] = lightDarkPair(body, 'bg-elevated');
      const [priLight, priDark] = lightDarkPair(body, 'text-primary');
      const [secLight, secDark] = lightDarkPair(body, 'text-secondary');

      // Sunken surface must be distinct from the elevated card surface in both modes.
      expect(waitLight.toLowerCase(), `${id} light waiting-surface matches bg-elevated`).not.toBe(elevLight.toLowerCase());
      expect(waitDark.toLowerCase(), `${id} dark waiting-surface matches bg-elevated`).not.toBe(elevDark.toLowerCase());

      // Full WCAG AA text contrast (>= 4.5:1) for both primary and secondary text in Light & Dark.
      expect(contrast(priLight, waitLight), `${id} light primary contrast`).toBeGreaterThanOrEqual(7);
      expect(contrast(priDark, waitDark), `${id} dark primary contrast`).toBeGreaterThanOrEqual(7);
      expect(contrast(secLight, waitLight), `${id} light secondary contrast`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(secDark, waitDark), `${id} dark secondary contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('appearance before mounting React', () => {
  it('applies saved attributes even before a UI store exists', () => {
    const root = { dataset: {} };
    bootstrapAppearance(root, () => '{"theme":"nordic","mode":"light","surface":"flat"}', true, themeIDs);
    expect(root.dataset).toEqual({ theme: 'nordic', mode: 'light', surface: 'flat' });
  });

  it('uses the system scheme when browser storage is blocked', () => {
    const root = { dataset: {} };
    bootstrapAppearance(root, () => { throw new Error('Storage blocked'); }, true, themeIDs);
    expect(root.dataset).toEqual({ theme: 'graphite', mode: 'dark', surface: 'inset' });
  });

  it.each(themeIDs)('recognizes the %s palette in light, dark and system modes', (theme) => {
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'light', surface: 'hybrid' }), true))
      .toEqual({ theme, mode: 'light', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'dark', surface: 'hybrid' }), false))
      .toEqual({ theme, mode: 'dark', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'system', surface: 'hybrid' }), false))
      .toEqual({ theme, mode: 'light', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'system', surface: 'hybrid' }), true))
      .toEqual({ theme, mode: 'dark', surface: 'hybrid' });
  });

  it.each(['not JSON', 'null', '[]', '{"theme":"invalid","mode":"invalid","surface":"invalid"}'])(
    'uses defaults for an invalid cache value %s', (stored) => {
      expect(resolveAppearance(stored, false)).toEqual({ theme: 'graphite', mode: 'light', surface: 'inset' });
    },
  );

  it.each(['inset', 'hybrid', 'flat'] as const)(
    'writes data-surface="phone" on phone viewports while returning saved %s preference untouched',
    (savedSurface) => {
      const root = { dataset: {} as DOMStringMap };
      const stored = JSON.stringify({ theme: 'cobalt', mode: 'dark', surface: savedSurface });
      const returned = bootstrapAppearance(root, () => stored, false, themeIDs, true);

      expect(root.dataset).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'phone' });
      expect(returned).toEqual({ theme: 'cobalt', mode: 'dark', surface: savedSurface });
      expect(resolveAppearance(stored, false, true)).toEqual({ theme: 'cobalt', mode: 'dark', surface: 'phone' });
      expect(resolveAppearance(stored, false, false)).toEqual({ theme: 'cobalt', mode: 'dark', surface: savedSurface });
    },
  );

  it('normalizes a corrupted stored "phone" surface back to "inset" while still applying phone on phone viewports', () => {
    const stored = JSON.stringify({ theme: 'nordic', mode: 'light', surface: 'phone' });
    const desktopRoot = { dataset: {} as DOMStringMap };
    expect(bootstrapAppearance(desktopRoot, () => stored, false, themeIDs, false))
      .toEqual({ theme: 'nordic', mode: 'light', surface: 'inset' });
    expect(desktopRoot.dataset).toEqual({ theme: 'nordic', mode: 'light', surface: 'inset' });

    const phoneRoot = { dataset: {} as DOMStringMap };
    expect(bootstrapAppearance(phoneRoot, () => stored, false, themeIDs, true))
      .toEqual({ theme: 'nordic', mode: 'light', surface: 'inset' });
    expect(phoneRoot.dataset).toEqual({ theme: 'nordic', mode: 'light', surface: 'phone' });
  });

  it('executes the real pre-paint bootstrap script with correct argument order across wide, narrow, and short-with-touch viewports', () => {
    const script = renderAppearanceBootstrapScript(PHONE_MEDIA_QUERY);
    const runPrePaint = (opts: { stored: string | null; dark: boolean; phone: boolean }) => {
      const dataset: Record<string, string> = {};
      const document = { documentElement: { dataset } };
      const localStorage = {
        getItem: (key: string) => (key === appearanceKey ? opts.stored : null),
      };
      const matchMedia = (query: string) => {
        if (query === schemeQuery) return { matches: opts.dark };
        if (query === PHONE_MEDIA_QUERY) return { matches: opts.phone };
        throw new Error(`unexpected matchMedia query: ${query}`);
      };
      new Function('document', 'localStorage', 'matchMedia', script)(document, localStorage, matchMedia);
      return dataset;
    };

    const stored = '{"theme":"evergreen","mode":"system","surface":"hybrid"}';
    // Narrow or short-with-touch phone viewport: sets data-surface="phone" before paint.
    expect(runPrePaint({ stored, dark: true, phone: true })).toEqual({
      theme: 'evergreen',
      mode: 'dark',
      surface: 'phone',
    });
    // Wide or short-without-touch desktop viewport: applies saved Surface style.
    expect(runPrePaint({ stored, dark: false, phone: false })).toEqual({
      theme: 'evergreen',
      mode: 'light',
      surface: 'hybrid',
    });
  });
});
