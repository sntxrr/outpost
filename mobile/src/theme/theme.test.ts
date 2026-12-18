import { paletteIds, palettes, resolveColorMode, resolveTheme } from './tokens';

describe('mobile theme token resolution', () => {
  it('resolves all 14 palettes in both light and dark modes with valid colors and shadows', () => {
    expect(paletteIds).toHaveLength(14);
    for (const id of paletteIds) {
      for (const mode of ['light', 'dark'] as const) {
        const theme = resolveTheme({
          paletteId: id,
          mode,
          systemColorScheme: 'light',
          surface: 'inset',
          isPhone: false,
        });

        expect(theme.paletteId).toBe(id);
        expect(theme.paletteName).toBe(palettes[id].name);
        expect(theme.colorMode).toBe(mode);
        expect(theme.colors.bgCanvas).toMatch(/^(#|rgba?\()/);
        expect(theme.colors.overlayScrim).toBe(
          mode === 'light' ? 'rgba(0, 0, 0, 0.35)' : 'rgba(0, 0, 0, 0.5)',
        );
        expect(theme.shadows.shadowSheet.borderWidth).toBe(1);
        expect(theme.shadows.shadowOverlay.blurRadius).toBe(60);
      }
    }
  });

  it('follows system color scheme only when mode is system', () => {
    expect(resolveColorMode('system', 'dark')).toBe('dark');
    expect(resolveColorMode('system', 'light')).toBe('light');
    expect(resolveColorMode('system', null)).toBe('light');
    expect(resolveColorMode('light', 'dark')).toBe('light');
    expect(resolveColorMode('dark', 'light')).toBe('dark');
  });

  it('forces the single phone look on phones regardless of saved Surface style', () => {
    for (const saved of ['inset', 'hybrid', 'flat'] as const) {
      const phoneTheme = resolveTheme({
        paletteId: 'graphite',
        mode: 'light',
        systemColorScheme: 'light',
        surface: saved,
        isPhone: true,
      });
      expect(phoneTheme.savedSurface).toBe(saved);
      expect(phoneTheme.effectiveSurface).toBe('phone');
      expect(phoneTheme.surfaceMetrics.workSurfaceMargin).toBe(0);
      expect(phoneTheme.surfaceMetrics.workSurfaceRadius).toBe(0);
      expect(phoneTheme.surfaceMetrics.workSurfaceUsesShadow).toBe(false);
    }
  });

  it('preserves distinct Surface style metrics on tablets', () => {
    const inset = resolveTheme({
      paletteId: 'cobalt',
      mode: 'dark',
      systemColorScheme: 'dark',
      surface: 'inset',
      isPhone: false,
    });
    const hybrid = resolveTheme({
      paletteId: 'cobalt',
      mode: 'dark',
      systemColorScheme: 'dark',
      surface: 'hybrid',
      isPhone: false,
    });
    const flat = resolveTheme({
      paletteId: 'cobalt',
      mode: 'dark',
      systemColorScheme: 'dark',
      surface: 'flat',
      isPhone: false,
    });

    expect(inset.surfaceMetrics.itemUsesCard).toBe(true);
    expect(inset.surfaceMetrics.workSurfaceUsesShadow).toBe(true);

    expect(hybrid.surfaceMetrics.itemUsesCard).toBe(false);
    expect(hybrid.surfaceMetrics.workSurfaceUsesShadow).toBe(true);
    expect(hybrid.surfaceMetrics.usesHairlineDividers).toBe(true);

    expect(flat.surfaceMetrics.workSurfaceMargin).toBe(0);
    expect(flat.surfaceMetrics.workSurfaceUsesShadow).toBe(false);
    expect(flat.surfaceMetrics.usesHairlineDividers).toBe(true);
  });
});
