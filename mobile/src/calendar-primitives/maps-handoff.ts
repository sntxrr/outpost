import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform } from 'react-native';

import {
  useExternalLookupsEnabled,
  type UseExternalLookupsOptions,
} from '@/settings/external-lookups';
import { ActionSheet } from '../surfaces/ActionSheet';

/**
 * Calendar event Location / Contact address → Maps handoff.
 *
 * A Location can be a street address ("1 Infinite Loop, Cupertino") or just a venue
 * name ("Blue Bottle Hayes Valley"). Both go to the Maps app's own search (`q=`), so
 * the Maps app resolves venues and the User gets directions in one tap.
 *
 * - iOS: Apple Maps is always offered. Google Maps (`comgooglemaps://`) and Waze
 *   (`waze://`) are offered when installed (declared in `LSApplicationQueriesSchemes`
 *   by `plugins/with-outpost-permissions.js`). With more than one, the shared
 *   `ActionSheet` (`SwipeDismissSheet`) lets the User choose.
 * - Android: `geo:0,0?q=…` hands off to the system, which shows its own chooser of
 *   installed maps apps (or opens the User's default).
 *
 * Every handoff is an optional external call, so it is gated by
 * `useExternalLookupsEnabled()` (the User's synced opt-out and the Admin ceiling).
 */

export type MapsAppId = 'apple' | 'google' | 'waze';

export interface MapsAppOption {
  readonly id: MapsAppId;
  readonly label: string;
  readonly url: string;
}

const IOS_MAPS_APPS: readonly {
  readonly id: MapsAppId;
  readonly label: string;
  readonly probe: string | null;
}[] = [
  // Apple Maps ships with iOS and its scheme is not in LSApplicationQueriesSchemes, so it
  // is never probed (an undeclared probe always answers "no").
  { id: 'apple', label: 'Apple Maps', probe: null },
  { id: 'google', label: 'Google Maps', probe: 'comgooglemaps://' },
  { id: 'waze', label: 'Waze', probe: 'waze://' },
];

/** Max characters sent to a Maps search; Locations are short, this guards pasted notes. */
const MAX_QUERY_LENGTH = 500;

/**
 * Turns a Location into a single-line Maps search: line breaks become ", ",
 * whitespace collapses, and an empty Location returns `null`.
 */
export function normalizeMapsQuery(location: string | null | undefined): string | null {
  if (typeof location !== 'string') {
    return null;
  }
  const singleLine = location
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join(', ');
  if (!singleLine) {
    return null;
  }
  return singleLine.slice(0, MAX_QUERY_LENGTH);
}

export function buildMapsAppUrl(app: MapsAppId, query: string): string {
  const q = encodeURIComponent(query);
  switch (app) {
    case 'apple':
      return `maps://?q=${q}`;
    case 'google':
      return `comgooglemaps://?q=${q}`;
    case 'waze':
      return `waze://?q=${q}`;
  }
}

/** Android system handoff: the OS lists installed maps apps or opens the default. */
export function buildAndroidGeoUrl(query: string): string {
  return `geo:0,0?q=${encodeURIComponent(query)}`;
}

/** Browser fallback when no maps app accepts the handoff. */
export function buildWebMapsUrl(platform: 'ios' | 'android', query: string): string {
  const q = encodeURIComponent(query);
  return platform === 'ios'
    ? `https://maps.apple.com/?q=${q}`
    : `https://www.google.com/maps/search/?api=1&query=${q}`;
}

export interface MapsHandoffDeps {
  readonly platform: 'ios' | 'android';
  readonly canOpenURL: (url: string) => Promise<boolean>;
  readonly openURL: (url: string) => Promise<unknown>;
  /** Shows the chooser; resolves the picked app or `null` when cancelled. */
  readonly chooseApp: (
    options: readonly MapsAppOption[],
    query: string,
  ) => Promise<MapsAppId | null>;
}

/** iOS maps apps that can take this Location, Apple Maps first. */
export async function listIosMapsApps(
  query: string,
  canOpenURL: MapsHandoffDeps['canOpenURL'],
): Promise<MapsAppOption[]> {
  const probed = await Promise.all(
    IOS_MAPS_APPS.map(async (app) => {
      if (!app.probe) {
        return true;
      }
      try {
        return await canOpenURL(app.probe);
      } catch {
        return false;
      }
    }),
  );
  return IOS_MAPS_APPS.filter((_, index) => probed[index]).map((app) => ({
    id: app.id,
    label: app.label,
    url: buildMapsAppUrl(app.id, query),
  }));
}

export type MapsHandoffResult =
  | {
      readonly kind: 'opened';
      readonly app: MapsAppId | 'system' | 'web';
      readonly url: string;
    }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'failed' };

async function tryOpen(
  openURL: MapsHandoffDeps['openURL'],
  url: string,
): Promise<boolean> {
  try {
    await openURL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens a Location in Maps. Returns `disabled` without any call when optional
 * external lookups are off, and `empty` for a blank Location.
 */
export async function openLocationInMaps(
  location: string | null | undefined,
  options: { readonly enabled: boolean },
  deps: MapsHandoffDeps,
): Promise<MapsHandoffResult> {
  if (!options.enabled) {
    return { kind: 'disabled' };
  }
  const query = normalizeMapsQuery(location);
  if (!query) {
    return { kind: 'empty' };
  }

  if (deps.platform === 'android') {
    const geo = buildAndroidGeoUrl(query);
    if (await tryOpen(deps.openURL, geo)) {
      return { kind: 'opened', app: 'system', url: geo };
    }
    const web = buildWebMapsUrl('android', query);
    return (await tryOpen(deps.openURL, web))
      ? { kind: 'opened', app: 'web', url: web }
      : { kind: 'failed' };
  }

  const apps = await listIosMapsApps(query, deps.canOpenURL);
  let chosen: MapsAppOption | undefined = apps[0];
  if (apps.length > 1) {
    const pickedId = await deps.chooseApp(apps, query);
    if (!pickedId) {
      return { kind: 'cancelled' };
    }
    chosen = apps.find((app) => app.id === pickedId);
  }
  if (chosen && (await tryOpen(deps.openURL, chosen.url))) {
    return { kind: 'opened', app: chosen.id, url: chosen.url };
  }
  const web = buildWebMapsUrl('ios', query);
  return (await tryOpen(deps.openURL, web))
    ? { kind: 'opened', app: 'web', url: web }
    : { kind: 'failed' };
}

export type MapsChooserPresenter = (
  options: readonly MapsAppOption[],
  query: string,
) => Promise<MapsAppId | null>;

const activeChooserPresenters: MapsChooserPresenter[] = [];

/**
 * Registers a mounted shared `ActionSheet` chooser presenter so imperative
 * `presentIosMapsChooser()` calls route into the topmost active sheet host
 * (zero `ActionSheetIOS` usage).
 */
export function registerMapsChooserPresenter(
  presenter: MapsChooserPresenter,
): () => void {
  activeChooserPresenters.push(presenter);
  return () => {
    const index = activeChooserPresenters.lastIndexOf(presenter);
    if (index !== -1) {
      activeChooserPresenters.splice(index, 1);
    }
  };
}

/**
 * Presents the shared `ActionSheet` maps chooser via the active mounted
 * presenter (resolving `null` if cancelled or if no presenter is mounted).
 */
export function presentIosMapsChooser(
  options: readonly MapsAppOption[],
  query: string,
): Promise<MapsAppId | null> {
  const presenter = activeChooserPresenters[activeChooserPresenters.length - 1];
  if (!presenter) {
    return Promise.resolve(null);
  }
  return presenter(options, query);
}

export function defaultMapsHandoffDeps(
  overrides?: Partial<MapsHandoffDeps>,
): MapsHandoffDeps {
  return {
    platform: overrides?.platform ?? (Platform.OS === 'ios' ? 'ios' : 'android'),
    canOpenURL: overrides?.canOpenURL ?? ((url) => Linking.canOpenURL(url)),
    openURL: overrides?.openURL ?? ((url) => Linking.openURL(url)),
    chooseApp: overrides?.chooseApp ?? presentIosMapsChooser,
  };
}

interface PendingMapsChooser {
  readonly options: readonly MapsAppOption[];
  readonly query: string;
  readonly resolve: (picked: MapsAppId | null) => void;
}

export interface UseMapsHandoff {
  /** `false` when the User or Admin turned optional external lookups off: show the Location as plain text. */
  readonly enabled: boolean;
  readonly openLocation: (
    location: string | null | undefined,
  ) => Promise<MapsHandoffResult>;
  /** Shared `ActionSheet` chooser rendered by the host screen when multiple iOS maps apps are installed. */
  readonly chooserElement: React.ReactElement | null;
}

/** Calendar Location / Contact address → Maps, gated by `useExternalLookupsEnabled()`. */
export function useMapsHandoff(
  deps?: MapsHandoffDeps,
  lookupOptions?: UseExternalLookupsOptions,
): UseMapsHandoff {
  const enabled = useExternalLookupsEnabled(lookupOptions);
  const [pendingChooser, setPendingChooser] = useState<PendingMapsChooser | null>(null);
  const pendingRef = useRef<PendingMapsChooser | null>(null);

  const settleChooser = useCallback((picked: MapsAppId | null) => {
    const active = pendingRef.current;
    if (!active) {
      return;
    }
    pendingRef.current = null;
    setPendingChooser(null);
    active.resolve(picked);
  }, []);

  const presentChooser = useCallback<MapsChooserPresenter>(
    (options, query) => {
      if (pendingRef.current) {
        pendingRef.current.resolve(null);
      }
      return new Promise<MapsAppId | null>((resolve) => {
        const next: PendingMapsChooser = { options, query, resolve };
        pendingRef.current = next;
        setPendingChooser(next);
      });
    },
    [],
  );

  useEffect(() => registerMapsChooserPresenter(presentChooser), [presentChooser]);

  useEffect(() => {
    return () => {
      if (pendingRef.current) {
        const active = pendingRef.current;
        pendingRef.current = null;
        active.resolve(null);
      }
    };
  }, []);

  const openLocation = useCallback(
    (location: string | null | undefined) =>
      openLocationInMaps(
        location,
        { enabled },
        deps ?? defaultMapsHandoffDeps({ chooseApp: presentChooser }),
      ),
    [deps, enabled, presentChooser],
  );

  const chooserElement = useMemo(
    () =>
      React.createElement(ActionSheet, {
        visible: pendingChooser !== null,
        title: 'Open in Maps',
        subtitle: pendingChooser?.query ?? null,
        actions: (pendingChooser?.options ?? []).map((option) => ({
          id: option.id,
          label: option.label,
          dismissOnPress: false,
          onPress: () => settleChooser(option.id),
        })),
        showCancel: true,
        cancelLabel: 'Cancel',
        onDismiss: () => settleChooser(null),
        testID: 'maps-handoff-chooser',
      }),
    [pendingChooser, settleChooser],
  );

  return { enabled, openLocation, chooserElement };
}
