import { resolveTheme } from '../theme/tokens';
import {
  EDITOR_DOM_CSP_DEV,
  EDITOR_DOM_CSP_PROD,
  buildEditorDomCsp,
  createDebouncedChangeFlusher,
  createDomRevisionSyncController,
  createSecureDomProps,
  domThemeTokensToCssVars,
  resolveDomEditorThemeTokens,
} from './index';

describe('editor-dom theme tokens', () => {
  it('resolves flat light and dark CSS color tokens without CSS light-dark()', () => {
    const lightTheme = resolveTheme({
      paletteId: 'graphite',
      mode: 'light',
      systemColorScheme: 'light',
      surface: 'flat',
      isPhone: true,
    });
    const darkTheme = resolveTheme({
      paletteId: 'graphite',
      mode: 'dark',
      systemColorScheme: 'dark',
      surface: 'flat',
      isPhone: true,
    });

    const lightTokens = resolveDomEditorThemeTokens(lightTheme);
    const darkTokens = resolveDomEditorThemeTokens(darkTheme);

    expect(lightTokens.colorMode).toBe('light');
    expect(darkTokens.colorMode).toBe('dark');
    expect(lightTokens.bgCanvas).toBe(lightTheme.colors.bgCanvas);
    expect(darkTokens.bgCanvas).toBe(darkTheme.colors.bgCanvas);
    expect(lightTokens.bgCanvas).not.toBe(darkTokens.bgCanvas);

    const vars = domThemeTokensToCssVars(darkTokens);
    expect(vars['--bg-canvas']).toBe(darkTheme.colors.bgCanvas);
    expect(vars['--text-primary']).toBe(darkTheme.colors.textPrimary);
    expect(vars['--accent-text']).toBe(darkTheme.colors.accentText);
    for (const value of Object.values(vars)) {
      expect(value).not.toContain('light-dark(');
    }
  });
});

describe('editor-dom revision sync controller (IME-safe)', () => {
  it('ignores stale local echo revisions and applies newer external drafts', () => {
    const sync = createDomRevisionSyncController();

    expect(sync.shouldApplyExternalLoad({ draftKey: 'draft-1', revision: 1 })).toBe(true);
    sync.markExternalApplied('draft-1', 1);

    const localRev = sync.recordLocalEdit();
    expect(localRev).toBe(2);

    // Stale echo of revision <= localRevision for the same draft is rejected.
    expect(sync.shouldApplyExternalLoad({ draftKey: 'draft-1', revision: 1 })).toBe(false);
    expect(sync.shouldApplyExternalLoad({ draftKey: 'draft-1', revision: 2 })).toBe(false);

    // Strictly newer external revision or different draftKey is accepted.
    expect(sync.shouldApplyExternalLoad({ draftKey: 'draft-1', revision: 3 })).toBe(true);
    expect(sync.shouldApplyExternalLoad({ draftKey: 'draft-2', revision: 1 })).toBe(true);
  });

  it('defers external loads during active IME composition and flushes on compositionend', () => {
    const sync = createDomRevisionSyncController<{ html: string }>();
    sync.beginComposition();

    expect(sync.isComposing()).toBe(true);
    const deferred = sync.enqueueOrApplyExternal({
      draftKey: 'draft-1',
      revision: 5,
      payload: { html: '<p>Updated</p>' },
    });
    expect(deferred).toBeNull();

    const flushed = sync.endComposition();
    expect(sync.isComposing()).toBe(false);
    expect(flushed).toEqual({
      draftKey: 'draft-1',
      revision: 5,
      payload: { html: '<p>Updated</p>' },
    });
  });
});

describe('editor-dom debounced change flusher', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('debounces rapid edits and emits latest snapshot immediately on flush without duplicating', () => {
    const emitted: { html: string; revision: number }[] = [];
    const flusher = createDebouncedChangeFlusher<{ html: string; revision: number }>(180, (value) => {
      emitted.push(value);
    });

    flusher.schedule({ html: '<p>A</p>', revision: 1 });
    jest.advanceTimersByTime(100);
    flusher.schedule({ html: '<p>AB</p>', revision: 2 });
    expect(emitted).toHaveLength(0);

    flusher.flush();
    expect(emitted).toEqual([{ html: '<p>AB</p>', revision: 2 }]);

    // Advancing past the original debounce window must not emit a duplicate.
    jest.advanceTimersByTime(300);
    expect(emitted).toHaveLength(1);
  });

  it('cancels pending emissions cleanly', () => {
    const emitted: string[] = [];
    const flusher = createDebouncedChangeFlusher<string>(150, (value) => emitted.push(value));
    flusher.schedule('<p>Draft</p>');
    flusher.cancel();
    jest.advanceTimersByTime(300);
    expect(emitted).toEqual([]);
  });
});

describe('editor-dom security policy & DOMProps defaults', () => {
  it('enforces connect-src none and blocks frames/objects/forms in CSP', () => {
    expect(buildEditorDomCsp({ dev: false })).toBe(EDITOR_DOM_CSP_PROD);
    expect(buildEditorDomCsp({ dev: true })).toBe(EDITOR_DOM_CSP_DEV);
    for (const policy of [EDITOR_DOM_CSP_PROD, EDITOR_DOM_CSP_DEV]) {
      expect(policy).toContain("connect-src 'none'");
      expect(policy).toContain("frame-src 'none'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("form-action 'none'");
      expect(policy).toContain("img-src 'self' data: blob:");
      expect(policy).not.toContain('https:');
    }
  });

  it('builds locked-down DOMProps with Expo modules bridge disabled and iOS accessory hidden', () => {
    const props = createSecureDomProps({ bgCanvas: '#16181d' });
    expect(props.useExpoDOMWebView).toBe(true);
    expect(props.unstable_useExpoModulesBridge).toBe(false);
    expect(props.hideKeyboardAccessoryView).toBe(true);
    expect(props.scrollEnabled).toBe(true);
    expect(props.style).toEqual(expect.objectContaining({ backgroundColor: '#16181d', flex: 1 }));
  });
});
