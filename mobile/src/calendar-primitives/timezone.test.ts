import {
  buildTimeZonePickerSections,
  COMMON_TIMEZONES,
  convertWallClock,
  getDeviceTimeZone,
  getTimeZoneOption,
  instantToWallClock,
  isValidTimeZone,
  listIanaTimeZones,
  normalizeTimeZone,
  projectToViewerWallClock,
  resolveTimeZone,
  searchTimeZones,
  wallClockToInstant,
  zoneCity,
  zoneLabel,
} from './timezone';

describe('calendar-primitives/timezone', () => {
  describe('normalization and validation', () => {
    it('validates real IANA zones and rejects empty, Local, and bogus values', () => {
      expect(isValidTimeZone('UTC')).toBe(true);
      expect(isValidTimeZone('America/New_York')).toBe(true);
      expect(isValidTimeZone('Asia/Tokyo')).toBe(true);
      expect(isValidTimeZone('Europe/London')).toBe(true);

      expect(isValidTimeZone('')).toBe(false);
      expect(isValidTimeZone('   ')).toBe(false);
      expect(isValidTimeZone('Local')).toBe(false);
      expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
      expect(isValidTimeZone(null)).toBe(false);
      expect(isValidTimeZone(undefined)).toBe(false);
    });

    it('normalizes whitespace, canonicalizes IANA aliases, and preserves UTC', () => {
      expect(normalizeTimeZone('  America/New_York  ')).toBe('America/New_York');
      expect(normalizeTimeZone('UTC')).toBe('UTC');
      expect(normalizeTimeZone('Etc/UTC')).toBe('UTC');
      expect(normalizeTimeZone('Etc/GMT')).toBe('UTC');
      expect(normalizeTimeZone('GMT')).toBe('UTC');
      expect(normalizeTimeZone('US/Eastern')).toBe('America/New_York');
      expect(normalizeTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    });

    it('falls back to a valid fallback zone or device zone when input is invalid', () => {
      expect(normalizeTimeZone('Not/A_Zone', 'Europe/Paris')).toBe('Europe/Paris');
      expect(normalizeTimeZone('', 'America/Chicago')).toBe('America/Chicago');
      expect(normalizeTimeZone('Local', 'Asia/Tokyo')).toBe('Asia/Tokyo');
      expect(normalizeTimeZone('Bad/Zone', 'Also/Bad')).toBe(getDeviceTimeZone());
    });

    it('resolves preferred then fallback then device zone', () => {
      expect(resolveTimeZone('America/Denver', 'UTC')).toBe('America/Denver');
      expect(resolveTimeZone('Invalid/Zone', 'Europe/Berlin')).toBe('Europe/Berlin');
      expect(resolveTimeZone(undefined, undefined)).toBe(getDeviceTimeZone());
    });
  });

  describe('listing, sections, and searching', () => {
    it('lists full sorted IANA zones including UTC, device zone, and extra zones', () => {
      const zones = listIanaTimeZones('America/Los_Angeles', 'Asia/Tokyo', 'Not/Real');
      expect(zones).toContain('UTC');
      expect(zones).toContain('America/Los_Angeles');
      expect(zones).toContain('Asia/Tokyo');
      expect(zones).not.toContain('Not/Real');
      // Full IANA database has hundreds of zones
      expect(zones.length).toBeGreaterThan(COMMON_TIMEZONES.length);
      // Sorted and deduplicated
      expect(new Set(zones).size).toBe(zones.length);
      expect(zones).toEqual([...zones].sort());
    });

    it('formats human-readable labels and city names', () => {
      expect(zoneCity('America/New_York')).toBe('New York');
      expect(zoneCity('America/Argentina/Buenos_Aires')).toBe('Buenos Aires');
      expect(zoneLabel('UTC')).toBe('Coordinated Universal Time — UTC');
      expect(zoneLabel('America/Los_Angeles')).toContain('Los Angeles');
      const option = getTimeZoneOption('Europe/Berlin');
      expect(option.zone).toBe('Europe/Berlin');
      expect(option.label).toContain('Berlin');
      expect(option.search).toContain('europe/berlin');
    });

    it('builds device, common, and all IANA sections without duplicating zones in common/device', () => {
      const zones = listIanaTimeZones('America/Chicago');
      const sections = buildTimeZonePickerSections(zones, {
        deviceZone: 'America/Chicago',
        selectedZone: 'Asia/Tokyo',
      });
      expect(sections.deviceZone).toBe('America/Chicago');
      expect(sections.common.some((o) => o.zone === 'UTC')).toBe(true);
      expect(sections.common.some((o) => o.zone === 'America/New_York')).toBe(true);
      expect(sections.all.length).toBe(zones.length);
    });

    it('ranks prefix matches ahead of substring matches when searching', () => {
      const zones = listIanaTimeZones('UTC');
      const tokyoMatches = searchTimeZones(zones, 'tokyo');
      expect(tokyoMatches[0]?.zone).toBe('Asia/Tokyo');

      const nyMatches = searchTimeZones(zones, 'new york');
      expect(nyMatches[0]?.zone).toBe('America/New_York');

      const pacificMatches = searchTimeZones(zones, 'Pacific');
      expect(pacificMatches.some((m) => m.zone === 'America/Los_Angeles')).toBe(true);

      expect(searchTimeZones(zones, '   ')).toEqual([]);
      expect(searchTimeZones(zones, 'zzznonexistentzone')).toEqual([]);
    });
  });

  describe('DST and wall-clock <-> instant conversions', () => {
    it('projects UTC instants across standard and daylight time boundaries', () => {
      // 2026-03-08 06:30:00Z is 01:30 EST in America/New_York (before 2 AM spring-forward)
      expect(instantToWallClock(Date.parse('2026-03-08T06:30:00Z'), 'America/New_York')).toBe(
        '2026-03-08T01:30:00',
      );
      // 2026-03-08 07:30:00Z is 03:30 EDT in America/New_York (after 2 AM spring-forward)
      expect(instantToWallClock(Date.parse('2026-03-08T07:30:00Z'), 'America/New_York')).toBe(
        '2026-03-08T03:30:00',
      );
      // Midnight formats as 00:00:00, never 24:00:00
      expect(instantToWallClock(Date.parse('2026-06-15T04:00:00Z'), 'America/New_York')).toBe(
        '2026-06-15T00:00:00',
      );
      expect(() => instantToWallClock(Date.now(), 'Invalid/Zone')).toThrow(RangeError);
    });

    it('converts wall-clock strings to instants accurately across winter, summer, and DST transitions', () => {
      // Standard time (EST = UTC-5)
      expect(new Date(wallClockToInstant('2026-01-15T09:00:00', 'America/New_York')).toISOString()).toBe(
        '2026-01-15T14:00:00.000Z',
      );
      // Daylight time (EDT = UTC-4)
      expect(new Date(wallClockToInstant('2026-07-15T09:00:00', 'America/New_York')).toISOString()).toBe(
        '2026-07-15T13:00:00.000Z',
      );
      // Spring-forward nonexistent wall time (02:30 on 2026-03-08 in NY) moves forward cleanly
      const springForward = wallClockToInstant('2026-03-08T02:30:00', 'America/New_York');
      expect(instantToWallClock(springForward, 'America/New_York')).toBe('2026-03-08T03:30:00');
      // Positive-offset spring-forward gap (02:30 on 2026-03-29 in Berlin) also moves forward cleanly
      const berlinSpringForward = wallClockToInstant('2026-03-29T02:30:00', 'Europe/Berlin');
      expect(instantToWallClock(berlinSpringForward, 'Europe/Berlin')).toBe('2026-03-29T03:30:00');
      // Fall-back repeated wall time (01:30 on 2026-11-01 in NY) resolves to a real 01:30 instant
      const fallBack = wallClockToInstant('2026-11-01T01:30:00', 'America/New_York');
      expect(instantToWallClock(fallBack, 'America/New_York')).toBe('2026-11-01T01:30:00');
    });

    it('converts wall-clock times between IANA zones and preserves civil dates', () => {
      // 09:00 EDT in NY = 06:00 PDT in LA = 14:00 BST in London
      expect(convertWallClock('2026-07-15T09:00:00', 'America/New_York', 'America/Los_Angeles')).toBe(
        '2026-07-15T06:00:00',
      );
      expect(convertWallClock('2026-07-15T09:00:00', 'America/New_York', 'Europe/London')).toBe(
        '2026-07-15T14:00:00',
      );
      // Date-only all-day values stay unshifted
      expect(convertWallClock('2026-07-15', 'America/New_York', 'Asia/Tokyo')).toBe('2026-07-15');
    });

    it('projects API instants into viewer zone while keeping floating times and civil dates unshifted', () => {
      expect(projectToViewerWallClock('2026-07-15T13:00:00Z', 'America/New_York')).toBe(
        '2026-07-15T09:00:00',
      );
      expect(projectToViewerWallClock('2026-07-15T09:00:00', 'Asia/Tokyo')).toBe(
        '2026-07-15T09:00:00',
      );
      expect(projectToViewerWallClock('2026-07-15', 'Asia/Tokyo')).toBe('2026-07-15');
    });
  });
});
