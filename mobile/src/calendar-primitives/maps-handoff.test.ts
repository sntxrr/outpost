import {
  buildMapsAppUrl,
  normalizeMapsQuery,
  openLocationInMaps,
  type MapsHandoffDeps,
} from './maps-handoff';

function deps(overrides: Partial<MapsHandoffDeps> & { installed?: readonly string[] } = {}) {
  const installed = new Set(overrides.installed ?? []);
  const opened: string[] = [];
  const chooser = jest.fn<ReturnType<MapsHandoffDeps['chooseApp']>, Parameters<MapsHandoffDeps['chooseApp']>>(
    async () => null,
  );
  const value: MapsHandoffDeps = {
    platform: overrides.platform ?? 'ios',
    canOpenURL: overrides.canOpenURL ?? (async (url) => installed.has(url)),
    openURL:
      overrides.openURL ??
      (async (url) => {
        opened.push(url);
      }),
    chooseApp: overrides.chooseApp ?? chooser,
  };
  return { value, opened, chooser };
}

describe('normalizeMapsQuery', () => {
  it('flattens a multi-line street address into one search line', () => {
    expect(normalizeMapsQuery('  1 Infinite Loop\n Cupertino,  CA\r\n\n95014 ')).toBe(
      '1 Infinite Loop, Cupertino, CA, 95014',
    );
  });

  it('returns null for blank locations', () => {
    expect(normalizeMapsQuery('  \n ')).toBeNull();
    expect(normalizeMapsQuery(null)).toBeNull();
  });
});

describe('openLocationInMaps', () => {
  it('makes no call at all when optional external lookups are off', async () => {
    const d = deps({ installed: ['comgooglemaps://', 'waze://'] });
    const canOpen = jest.spyOn(d.value, 'canOpenURL');
    await expect(openLocationInMaps('Blue Bottle', { enabled: false }, d.value)).resolves.toEqual({
      kind: 'disabled',
    });
    expect(canOpen).not.toHaveBeenCalled();
    expect(d.opened).toEqual([]);
  });

  it('opens Apple Maps straight away on iOS when no other maps app is installed', async () => {
    const d = deps();
    const result = await openLocationInMaps('Blue Bottle Hayes Valley', { enabled: true }, d.value);
    expect(d.chooser).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'opened', app: 'apple', url: 'maps://?q=Blue%20Bottle%20Hayes%20Valley' });
  });

  it('offers a chooser of installed apps on iOS and opens the one picked, for a venue name', async () => {
    const d = deps({ installed: ['comgooglemaps://', 'waze://'] });
    d.chooser.mockResolvedValueOnce('waze');
    const result = await openLocationInMaps('Ferry Building', { enabled: true }, d.value);
    expect(d.chooser).toHaveBeenCalledTimes(1);
    expect(d.chooser.mock.calls[0]![0].map((option) => option.id)).toEqual(['apple', 'google', 'waze']);
    expect(result).toEqual({ kind: 'opened', app: 'waze', url: 'waze://?q=Ferry%20Building' });
    expect(d.opened).toEqual(['waze://?q=Ferry%20Building']);
  });

  it('opens nothing when the User cancels the chooser', async () => {
    const d = deps({ installed: ['comgooglemaps://'] });
    await expect(openLocationInMaps('Ferry Building', { enabled: true }, d.value)).resolves.toEqual({
      kind: 'cancelled',
    });
    expect(d.opened).toEqual([]);
  });

  it('hands a street address to the Android system chooser with geo:0,0?q=', async () => {
    const d = deps({ platform: 'android' });
    const result = await openLocationInMaps('1600 Amphitheatre Pkwy\nMountain View', { enabled: true }, d.value);
    expect(result).toEqual({
      kind: 'opened',
      app: 'system',
      url: 'geo:0,0?q=1600%20Amphitheatre%20Pkwy%2C%20Mountain%20View',
    });
    expect(d.chooser).not.toHaveBeenCalled();
  });

  it('falls back to Maps on the web when no app accepts the handoff', async () => {
    const opened: string[] = [];
    const d = deps({
      platform: 'android',
      openURL: async (url) => {
        if (url.startsWith('geo:')) {
          throw new Error('No activity found');
        }
        opened.push(url);
      },
    });
    const result = await openLocationInMaps('Ferry Building', { enabled: true }, d.value);
    expect(result).toEqual({
      kind: 'opened',
      app: 'web',
      url: 'https://www.google.com/maps/search/?api=1&query=Ferry%20Building',
    });
    expect(opened).toHaveLength(1);
  });

  it('escapes characters that would break the URL', () => {
    expect(buildMapsAppUrl('google', 'Café & Bar #2')).toBe('comgooglemaps://?q=Caf%C3%A9%20%26%20Bar%20%232');
  });
});
