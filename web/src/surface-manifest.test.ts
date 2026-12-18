import { describe, expect, it } from 'vitest';
import {
  manifestProblems,
  surfaceExemptions,
  surfaceManifest,
  surfaceRowProblems,
  type LandmarkReadings,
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
  const row = (pending: { frame?: number; container?: number } = {}): SurfaceRow => ({
    route: '/tasks',
    frame: { selector: '.frame', pending: pending.frame },
    container: { selector: '.column', pending: pending.container },
  });

  it('passes a row whose container and frame each tell their two styles apart', () => {
    expect(surfaceRowProblems(row(), { frame, container })).toEqual([]);
  });

  it('fails a container that looks the same in Inset & Cards and Inset & Flat', () => {
    expect(surfaceRowProblems(row(), { frame, container: same })).toEqual([
      '/tasks: the container .column looks the same in Inset & Cards and Inset & Flat',
    ]);
  });

  it('fails a frame that looks the same in Inset & Flat and Flat Architectural', () => {
    expect(surfaceRowProblems(row(), { frame: same, container })).toEqual([
      '/tasks: the frame .frame looks the same in Inset & Flat and Flat Architectural',
    ]);
  });

  it('skips only the pending landmark', () => {
    expect(surfaceRowProblems(row({ container: 1008 }), { frame, container: same })).toEqual([]);
    expect(surfaceRowProblems(row({ container: 1008 }), { frame: same, container: same })).toEqual([
      '/tasks: the frame .frame looks the same in Inset & Flat and Flat Architectural',
      '/tasks: nothing differs between Inset & Cards and Flat Architectural',
    ]);
    expect(surfaceRowProblems(row({ frame: 1006, container: 1012 }), { frame: same, container: same })).toEqual([]);
  });

  it('asks for a pending marker to be removed once its landmark passes', () => {
    expect(surfaceRowProblems(row({ container: 1008 }), { frame, container })).toEqual([
      '/tasks: the container .column now differs between Inset & Cards and Inset & Flat, so remove its pending marker for #1008',
    ]);
  });

  it('fails a row whose Inset & Cards and Flat Architectural readings match', () => {
    const back: LandmarkReadings = { inset: 'card', hybrid: 'hairline', flat: 'card' };
    const frameBack: LandmarkReadings = { inset: 'edge', hybrid: 'sheet', flat: 'edge' };
    expect(surfaceRowProblems(row(), { frame: frameBack, container: back })).toEqual([
      '/tasks: nothing differs between Inset & Cards and Flat Architectural',
    ]);
  });
});
