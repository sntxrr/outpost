import { describe, expect, it } from 'vitest';
import { convertWall, defaultZoneOptions, matchZones, viewerWall, zoneCity, zoneLabel } from './time-zones';

const zones = ['Africa/Abidjan', 'America/Los_Angeles', 'America/New_York', 'America/Argentina/Buenos_Aires', 'Asia/Tokyo', 'Europe/London', 'UTC'];

describe('time zones', () => {
  it('names zones the way people read them', () => {
    expect(zoneLabel('America/Los_Angeles')).toBe('Pacific Time — Los Angeles');
    expect(zoneLabel('Asia/Tokyo')).toBe('Japan Standard Time — Tokyo');
    expect(zoneLabel('UTC')).toBe('Coordinated Universal Time — UTC');
    expect(zoneCity('America/Argentina/Buenos_Aires')).toBe('Buenos Aires');
  });

  it('finds a zone by city, name or ID', () => {
    expect(matchZones(zones, 'tok').map(({ zone }) => zone)).toEqual(['Asia/Tokyo']);
    expect(matchZones(zones, 'pacific').map(({ zone }) => zone)).toEqual(['America/Los_Angeles']);
    expect(matchZones(zones, 'buenos').map(({ zone }) => zone)).toEqual(['America/Argentina/Buenos_Aires']);
    expect(matchZones(zones, 'new york').map(({ zone }) => zone)).toEqual(['America/New_York']);
    expect(matchZones(zones, '')).toEqual([]);
  });

  it('builds immediate default zone options with the current zone first, common zones next, and no duplicates', () => {
    const initial = defaultZoneOptions(zones, 'Asia/Tokyo', 5);
    expect(initial[0]).toBe('Asia/Tokyo');
    expect(initial).toContain('UTC');
    expect(initial).toContain('America/New_York');
    expect(new Set(initial).size).toBe(initial.length);
    expect(initial.length).toBeLessThanOrEqual(5);

    // Current zone not in the base list is still surfaced first.
    expect(defaultZoneOptions(zones, 'Pacific/Honolulu', 5)[0]).toBe('Pacific/Honolulu');
  });
});

describe('clock times across zones', () => {
  it('moves a clock time between zones, through clock changes', () => {
    expect(convertWall('2027-03-09T11:15:00', 'America/Los_Angeles', 'Asia/Tokyo')).toBe('2027-03-10T04:15:00');
    expect(convertWall('2027-03-09T11:15:00', 'America/Los_Angeles', 'UTC')).toBe('2027-03-09T19:15:00');
    expect(convertWall('2027-03-15T11:15:00', 'America/Los_Angeles', 'UTC')).toBe('2027-03-15T18:15:00');
    expect(convertWall('2027-03-09T11:15:00', '', 'UTC')).toBe('2027-03-09T11:15:00');
    expect(viewerWall('2027-03-09T19:15:00Z', 'America/Los_Angeles')).toBe('2027-03-09T11:15:00');
    expect(viewerWall('2027-03-09T11:15:00-08:00', 'America/Los_Angeles')).toBe('2027-03-09T11:15:00');
    expect(viewerWall('2027-03-09T11:15:00', 'Asia/Tokyo')).toBe('2027-03-09T11:15:00');
  });
});
