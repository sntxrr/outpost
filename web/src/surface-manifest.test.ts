import { describe, expect, it } from 'vitest';
import {
  isZeroCssLength,
  manifestProblems,
  phoneLandmarksForRow,
  phoneRowProblems,
  surfaceExemptions,
  surfaceManifest,
  surfaceRowProblems,
  type LandmarkReadings,
  type PhoneLandmarkReading,
  type PhoneLandmarkReadings,
  type SurfaceRow,
} from '../e2e/surface-manifest';
import { adminSections } from './admin/sections';
import { router } from './routing/router';
import { settingsSections } from './settings/sections';

const routes = Object.keys(router.routesByPath);

describe('Surface manifest', () => {
  it('has a row or a named exemption for every route', () => {
    expect(manifestProblems(routes)).toEqual([]);
  });

  it('has a row for every User Settings and Admin section', () => {
    const covered = new Set(surfaceManifest.map((row) => row.route));
    const sections = [...settingsSections, ...adminSections].map((section) => section.to);
    expect(sections.filter((to) => !covered.has(to))).toEqual([]);
  });

  it('reports a new route, a row for a route that is gone, a stale exemption and a repeated row', () => {
    const landmark = { selector: '.x' };
    const rows: SurfaceRow[] = [
      { route: '/mail', frame: landmark, container: landmark },
      { route: '/drive', search: 'view=trash', frame: landmark, container: landmark },
      { route: '/drive', search: 'view=trash', frame: landmark, container: landmark },
      { route: '/gone', frame: landmark, container: landmark },
      { route: '/login', frame: landmark, container: landmark },
      { route: '/tasks/$taskRef', frame: landmark, container: landmark },
    ];
    expect(manifestProblems(['/mail', '/drive', '/new', '/login', '/tasks/$taskRef'], rows, { '/login': 'standalone page', '/old': 'redirect' })).toEqual([
      '/new has no Surface manifest row and is not exempt',
      '/login has a Surface manifest row and is also exempt',
      '/gone has a Surface manifest row but is not a route',
      '/old is exempt but is not a route',
      '/tasks/$taskRef takes an ID but its row seeds no record',
      '/drive?view=trash has two Surface manifest rows',
    ]);
  });

  it('keeps the exemption list to pages that are not signed-in screens', () => {
    // A new exemption is a decision. Changing this list should be deliberate.
    expect(Object.keys(surfaceExemptions).sort()).toEqual([
      '/', '/admin/invites', '/admin/oidc', '/admin/smtp', '/calendar/subscribe', '/compose/$draftId', '/forgot-password',
      '/invite', '/login', '/mail/compose', '/oauth/consent', '/register', '/reset/password', '/reset/totp', '/s', '/s/$',
      '/s/$token', '/settings/sync-dav', '/setup', '/ui-kit', '/ui-kit/$section',
    ]);
  });
});

describe('judging a Surface manifest row', () => {
  const same: LandmarkReadings = { inset: 'a', hybrid: 'a', flat: 'a' };
  // What Mail measures today: the frame changes at Flat, the container at Inset & Flat.
  const frame: LandmarkReadings = { inset: 'sheet', hybrid: 'sheet', flat: 'edge' };
  const container: LandmarkReadings = { inset: 'card', hybrid: 'hairline', flat: 'hairline' };
  const row: SurfaceRow = {
    route: '/tasks',
    frame: { selector: '.frame' },
    container: { selector: '.column' },
  };

  it('passes a row whose container and frame each tell their two styles apart', () => {
    expect(surfaceRowProblems(row, { frame, container })).toEqual([]);
  });

  it('fails a container that looks the same in Inset & Cards and Inset & Flat', () => {
    expect(surfaceRowProblems(row, { frame, container: same })).toEqual([
      '/tasks: the container .column looks the same in Inset & Cards and Inset & Flat',
    ]);
  });

  it('fails a frame that looks the same in Inset & Flat and Flat Architectural', () => {
    expect(surfaceRowProblems(row, { frame: same, container })).toEqual([
      '/tasks: the frame .frame looks the same in Inset & Flat and Flat Architectural',
    ]);
  });

  it('reports every pair that fails when neither landmark changes across styles', () => {
    expect(surfaceRowProblems(row, { frame: same, container: same })).toEqual([
      '/tasks: the container .column looks the same in Inset & Cards and Inset & Flat',
      '/tasks: the frame .frame looks the same in Inset & Flat and Flat Architectural',
      '/tasks: nothing differs between Inset & Cards and Flat Architectural',
    ]);
  });

  it('fails a row whose Inset & Cards and Flat Architectural readings match', () => {
    const back: LandmarkReadings = { inset: 'card', hybrid: 'hairline', flat: 'card' };
    const frameBack: LandmarkReadings = { inset: 'edge', hybrid: 'sheet', flat: 'edge' };
    expect(surfaceRowProblems(row, { frame: frameBack, container: back })).toEqual([
      '/tasks: nothing differs between Inset & Cards and Flat Architectural',
    ]);
  });
});

describe('judging a Surface manifest row on phone', () => {
  const flatPhone: PhoneLandmarkReading = {
    margin: '0px',
    radius: '0px',
    shadow: 'none',
    border: ['none', 'none', 'none', 'none'],
    background: 'rgb(255, 255, 255)',
    image: 'none',
  };
  const identical = (reading: PhoneLandmarkReading): PhoneLandmarkReadings => ({
    inset: reading,
    hybrid: { ...reading, border: [...reading.border] },
    flat: { ...reading, border: [...reading.border] },
  });
  const row: SurfaceRow = {
    route: '/settings/mail',
    frame: { selector: '.section-layout-content' },
    container: { selector: '.settings-group' },
  };

  it('recognizes zero CSS length shorthands', () => {
    expect(isZeroCssLength('0px')).toBe(true);
    expect(isZeroCssLength('0px 0px')).toBe(true);
    expect(isZeroCssLength('0px 0px 0px 0px')).toBe(true);
    expect(isZeroCssLength('0')).toBe(true);
    expect(isZeroCssLength('12px')).toBe(false);
    expect(isZeroCssLength('0px 12px')).toBe(false);
    expect(isZeroCssLength('')).toBe(false);
  });

  it('resolves optional phone landmark overrides with fallback to desktop landmarks', () => {
    expect(phoneLandmarksForRow(row)).toEqual({
      frame: { selector: '.section-layout-content' },
      container: { selector: '.settings-group' },
    });
    const overridden: SurfaceRow = {
      ...row,
      phoneFrame: { selector: '.section-layout-nav' },
      phoneContainer: { selector: '.section-layout-group' },
    };
    expect(phoneLandmarksForRow(overridden)).toEqual({
      frame: { selector: '.section-layout-nav' },
      container: { selector: '.section-layout-group' },
    });
  });

  it('passes when all three saved Surface styles match and obey phone-look invariants', () => {
    expect(phoneRowProblems(row, {
      frame: identical(flatPhone),
      container: identical(flatPhone),
    })).toEqual([]);
  });

  it('fails when saved hybrid or flat leaks a style difference onto phone', () => {
    const driftingFrame: PhoneLandmarkReadings = {
      inset: flatPhone,
      hybrid: { ...flatPhone, margin: '12px' },
      flat: { ...flatPhone, background: 'rgb(240, 240, 240)' },
    };
    const driftingContainer: PhoneLandmarkReadings = {
      inset: flatPhone,
      hybrid: flatPhone,
      flat: { ...flatPhone, border: ['1px solid rgb(0, 0, 0)', 'none', 'none', 'none'] },
    };
    expect(phoneRowProblems(row, { frame: driftingFrame, container: driftingContainer })).toEqual([
      '/settings/mail: phone frame .section-layout-content differs when saved Surface is hybrid',
      '/settings/mail: phone frame .section-layout-content differs when saved Surface is flat',
      '/settings/mail: phone container .settings-group differs when saved Surface is flat',
    ]);
  });

  it('fails when phone landmarks violate phone-look invariants (inset margin, frame radius, card shadow, card radius)', () => {
    const badFrame: PhoneLandmarkReading = {
      ...flatPhone,
      margin: '12px',
      radius: '10px',
      shadow: 'rgba(0, 0, 0, 0.08) 0px 1px 2px 0px',
    };
    const badContainer: PhoneLandmarkReading = {
      ...flatPhone,
      radius: '12px',
      shadow: 'rgba(0, 0, 0, 0.08) 0px 1px 2px 0px',
    };
    expect(phoneRowProblems(row, {
      frame: identical(badFrame),
      container: identical(badContainer),
    })).toEqual([
      '/settings/mail: phone frame .section-layout-content has inset margin (12px)',
      '/settings/mail: phone frame .section-layout-content has frame radius (10px)',
      '/settings/mail: phone frame .section-layout-content has shadow (rgba(0, 0, 0, 0.08) 0px 1px 2px 0px)',
      '/settings/mail: phone container .settings-group has card shadow (rgba(0, 0, 0, 0.08) 0px 1px 2px 0px)',
      '/settings/mail: phone container .settings-group has card radius (12px)',
    ]);
  });
});
