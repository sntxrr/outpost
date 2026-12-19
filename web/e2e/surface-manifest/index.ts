/*
 * The Surface manifest: every signed-in screen, with the two elements that
 * show which Surface style is on. Spec #1001 defines what each style looks
 * like; ADR-0008 says every screen follows the choice.
 *
 * Each area keeps its rows in its own file here. `web/src/surface-manifest.test.ts`
 * fails when a route has neither a row nor an exemption, and the Surface
 * scenarios in `web/e2e/settings.e2e.ts` walk the rows in Chromium.
 *
 * These files are plain data, with no Playwright imports, so the unit check
 * can read them.
 */
import { adminRows } from './admin';
import { calendarRows } from './calendar';
import { driveRows } from './drive';
import { mailContactsNotesRows } from './mail-contacts-notes';
import { settingsRows } from './settings';
import { tasksRows } from './tasks';

export const surfaceStyles = ['inset', 'hybrid', 'flat'] as const;
export type SurfaceStyle = (typeof surfaceStyles)[number];

export interface SurfaceLandmark {
  /** A CSS selector. The first element it matches is measured. */
  selector: string;
}

/** A record the walk creates before it opens the row. When the route has a `$param`, the record's ID fills it. */
export type SurfaceSeed = 'mailAccount' | 'syncConnection' | 'adminUser' | 'task' | 'note' | 'driveFolder' | 'trashedDriveFolder';

export interface SurfaceRow {
  /** The route as the router names it, such as `/settings/mail/$accountId`. */
  route: string;
  /** A query string that picks a screen within the route, such as `view=trash`. */
  search?: string;
  seed?: SurfaceSeed;
  /**
   * A selector that shows only once the seeded record has opened. Set it when
   * the landmarks belong to the screen behind the record, such as the board
   * behind a Task dialog.
   */
  ready?: string;
  /** The work area or section-layout content. It tells Inset & Flat from Flat Architectural. */
  frame: SurfaceLandmark;
  /** A container inside the frame. It tells Inset & Cards from Inset & Flat. */
  container: SurfaceLandmark;
  /** Optional phone frame override when a route renders a different primary frame on phone (such as a drill-down list). */
  phoneFrame?: SurfaceLandmark;
  /** Optional phone container override when a route opens in a phone-specific view (such as Tasks List, Calendar Agenda, or Notes editor). */
  phoneContainer?: SurfaceLandmark;
}

/** The rows each Chromium scenario walks. */
export const surfaceWalks = {
  apps: [...mailContactsNotesRows, ...tasksRows, ...calendarRows, ...driveRows],
  settings: settingsRows,
  admin: adminRows,
} satisfies Record<string, SurfaceRow[]>;

export const surfaceManifest: SurfaceRow[] = Object.values(surfaceWalks).flat();

/**
 * Routes with no row, each with the reason. A screen a signed-in User works
 * in belongs in the manifest, not here.
 */
export const surfaceExemptions: Record<string, string> = {
  '/': 'redirect to Mail',
  '/mail/compose': 'mailto: link handler, redirects to Mail',
  '/calendar/subscribe': 'webcal: link handler, redirects to Calendar',
  '/settings/sync-dav': 'redirect to Calendar & Contacts',
  '/admin/invites': 'redirect to Users & invites',
  '/admin/oidc': 'redirect to Sign-in & security',
  '/admin/smtp': 'redirect to Email delivery',
  '/login': 'standalone page',
  '/setup': 'standalone page',
  '/forgot-password': 'standalone page',
  '/register': 'standalone page',
  '/invite': 'standalone page',
  '/reset/password': 'standalone page',
  '/reset/totp': 'standalone page',
  '/s': 'standalone page (Share Link)',
  '/s/$': 'standalone page (Share Link)',
  '/s/$token': 'standalone page (Share Link)',
  '/oauth/consent': 'OAuth consent page, which keeps its own three looks',
  '/ui-kit': 'UI kit, not linked from the app',
  '/ui-kit/$section': 'UI kit, not linked from the app',
  '/compose/$draftId': 'pop-out Compose window, edge to edge in every style',
};

/** What is wrong with the manifest for these routes, one line per problem. Empty when it is complete. */
export function manifestProblems(routes: string[], rows: SurfaceRow[] = surfaceManifest, exemptions: Record<string, string> = surfaceExemptions): string[] {
  const known = new Set(routes);
  const covered = new Set(rows.map((row) => row.route));
  const problems: string[] = [];
  for (const route of routes) {
    const exempt = route in exemptions;
    if (!covered.has(route) && !exempt) problems.push(`${route} has no Surface manifest row and is not exempt`);
    if (covered.has(route) && exempt) problems.push(`${route} has a Surface manifest row and is also exempt`);
  }
  for (const route of covered) {
    if (!known.has(route)) problems.push(`${route} has a Surface manifest row but is not a route`);
  }
  for (const route of Object.keys(exemptions)) {
    if (!known.has(route)) problems.push(`${route} is exempt but is not a route`);
  }
  for (const row of rows) {
    if (row.route.includes('$') && !row.seed) problems.push(`${row.route} takes an ID but its row seeds no record`);
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.route + (row.search ? '?' + row.search : '');
    if (seen.has(key)) problems.push(`${key} has two Surface manifest rows`);
    seen.add(key);
  }
  return problems;
}

/** One landmark's computed styles in each Surface style, as comparable strings. */
export type LandmarkReadings = Record<SurfaceStyle, string>;

/**
 * Judges one row from what the walk measured. The container has to differ
 * between Inset & Cards and Inset & Flat, the frame between Inset & Flat and
 * Flat Architectural, and at least one of them between Inset & Cards and Flat
 * Architectural, so every pair of styles looks different.
 */
export function surfaceRowProblems(row: SurfaceRow, readings: { frame: LandmarkReadings; container: LandmarkReadings }): string[] {
  const name = row.route + (row.search ? '?' + row.search : '');
  const problems: string[] = [];
  if (readings.container.inset === readings.container.hybrid) {
    problems.push(`${name}: the container ${row.container.selector} looks the same in Inset & Cards and Inset & Flat`);
  }
  if (readings.frame.hybrid === readings.frame.flat) {
    problems.push(`${name}: the frame ${row.frame.selector} looks the same in Inset & Flat and Flat Architectural`);
  }
  if (readings.frame.inset === readings.frame.flat && readings.container.inset === readings.container.flat) {
    problems.push(`${name}: nothing differs between Inset & Cards and Flat Architectural`);
  }
  return problems;
}

/** Measured computed styles for one landmark on a phone viewport. */
export interface PhoneLandmarkReading {
  margin: string;
  radius: string;
  shadow: string;
  border: string[];
  background: string;
  image: string;
}

/** One landmark's phone readings under each saved desktop Surface style. */
export type PhoneLandmarkReadings = Record<SurfaceStyle, PhoneLandmarkReading>;

/** Returns the frame and container landmarks measured on a phone viewport for a manifest row. */
export function phoneLandmarksForRow(row: SurfaceRow): { frame: SurfaceLandmark; container: SurfaceLandmark } {
  return {
    frame: row.phoneFrame ?? row.frame,
    container: row.phoneContainer ?? row.container,
  };
}

/** True when every length token in a CSS shorthand (e.g. `0px` or `0px 0px`) resolves to zero. */
export function isZeroCssLength(value: string): boolean {
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every((token) => {
    const parsed = Number.parseFloat(token);
    return Number.isFinite(parsed) && parsed === 0;
  });
}

function canonicalPhoneReading(reading: PhoneLandmarkReading): string {
  return JSON.stringify({
    margin: reading.margin,
    radius: reading.radius,
    shadow: reading.shadow,
    border: reading.border,
    background: reading.background,
    image: reading.image,
  });
}

/**
 * Judges one manifest row on a phone viewport across all three saved desktop
 * Surface styles. Every saved style must produce identical computed landmark
 * styles (the single phone look) and satisfy phone-look invariants: no inset
 * margin, no frame radius, and no frame or card shadow.
 */
export function phoneRowProblems(
  row: SurfaceRow,
  readings: { frame: PhoneLandmarkReadings; container: PhoneLandmarkReadings },
): string[] {
  const name = row.route + (row.search ? '?' + row.search : '');
  const landmarks = phoneLandmarksForRow(row);
  const problems: string[] = [];

  const baseFrame = canonicalPhoneReading(readings.frame.inset);
  const baseContainer = canonicalPhoneReading(readings.container.inset);
  for (const style of ['hybrid', 'flat'] as const) {
    if (canonicalPhoneReading(readings.frame[style]) !== baseFrame) {
      problems.push(`${name}: phone frame ${landmarks.frame.selector} differs when saved Surface is ${style}`);
    }
    if (canonicalPhoneReading(readings.container[style]) !== baseContainer) {
      problems.push(`${name}: phone container ${landmarks.container.selector} differs when saved Surface is ${style}`);
    }
  }

  const frameReading = readings.frame.inset;
  if (!isZeroCssLength(frameReading.margin)) {
    problems.push(`${name}: phone frame ${landmarks.frame.selector} has inset margin (${frameReading.margin})`);
  }
  if (!isZeroCssLength(frameReading.radius)) {
    problems.push(`${name}: phone frame ${landmarks.frame.selector} has frame radius (${frameReading.radius})`);
  }
  if (frameReading.shadow !== 'none') {
    problems.push(`${name}: phone frame ${landmarks.frame.selector} has shadow (${frameReading.shadow})`);
  }

  const containerReading = readings.container.inset;
  if (containerReading.shadow !== 'none') {
    problems.push(`${name}: phone container ${landmarks.container.selector} has card shadow (${containerReading.shadow})`);
  }
  if (!isZeroCssLength(containerReading.radius)) {
    problems.push(`${name}: phone container ${landmarks.container.selector} has card radius (${containerReading.radius})`);
  }

  return problems;
}
