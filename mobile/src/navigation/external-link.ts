import * as WebBrowser from 'expo-web-browser';
import { useCallback } from 'react';
import { Linking } from 'react-native';

import { useOptionalCoreRuntime } from '../core/root-providers';
import { openImportSheet } from '../imports/import-bus';
import { showToast } from '../surfaces/toast-store';
import { getShellRouteDefinition, type AppId } from './apps';
import { openComposer, parseMailtoUrl, type ComposerSeed } from './composer-bus';
import {
  normalizeInstanceOrigin,
  openInAppLink,
  parseOutpostLink,
  validateLinkInstanceOrigin,
  type ParsedOutpostLink,
  type WorkspaceLinkTarget,
} from './link-router';

const EXCLUDED_IN_APP_INSTANCE_PREFIXES = [
  '/s',
  '/settings',
  '/admin',
  '/api',
  '/dav',
  '/mcp',
  '/setup',
  '/login',
  '/oauth',
  '/forgot-password',
  '/register',
  '/invite',
  '/reset',
] as const;

export interface OpenExternalLinkToast {
  readonly message: string;
  readonly tone?: 'neutral' | 'error';
}

export interface OpenExternalLinkOptions {
  /** Signed-in Outpost Instance URL used to intercept same-Instance Workspace routes in-app. */
  readonly instanceUrl?: string | null;
  /** Custom system-browser opener (defaults to `WebBrowser.openBrowserAsync` -> `Linking.openURL`). */
  readonly openBrowser?: (url: string) => Promise<void> | void;
  /** Custom OS URL opener for `tel:` links (defaults to `Linking.openURL`). */
  readonly openUrl?: (url: string) => Promise<void> | void;
  /** Custom handler for intercepted Workspace item links (defaults to `openInAppLink(target)`). */
  readonly onOpenWorkspaceItem?: (target: WorkspaceLinkTarget) => Promise<void> | void;
  /** Custom handler for intercepted Workspace App-root links (defaults to Expo Router navigation). */
  readonly onNavigateToApp?: (
    appId: AppId,
    options?: { readonly view?: WorkspaceLinkTarget['view'] },
  ) => Promise<void> | void;
  /** Custom handler for `mailto:` links (defaults to `openComposer(seed)`). */
  readonly onComposeMailto?: (seed: ComposerSeed, rawUrl: string) => Promise<void> | void;
  /** Custom handler for `webcal://` / `webcals://` links (defaults to `openImportSheet`). */
  readonly onSubscribeCalendarFeed?: (url: string) => Promise<void> | void;
  /** Custom toast presenter (defaults to `showToast`). */
  readonly onToast?: (toast: OpenExternalLinkToast) => void;
}

export type OpenExternalLinkResult =
  | {
      readonly handled: true;
      readonly action: 'in_app_item';
      readonly target: WorkspaceLinkTarget;
    }
  | {
      readonly handled: true;
      readonly action: 'in_app_app';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
    }
  | {
      readonly handled: true;
      readonly action: 'composer';
      readonly seed: ComposerSeed;
    }
  | {
      readonly handled: true;
      readonly action: 'calendar_subscription';
      readonly url: string;
    }
  | {
      readonly handled: true;
      readonly action: 'browser';
      readonly url: string;
    }
  | {
      readonly handled: true;
      readonly action: 'dialer';
      readonly url: string;
    }
  | {
      readonly handled: false;
      readonly action: 'signed_out';
    }
  | {
      readonly handled: false;
      readonly action: 'instance_mismatch';
      readonly expectedOrigin: string;
      readonly actualOrigin: string;
    }
  | {
      readonly handled: false;
      readonly action: 'rejected';
    };

function isExcludedInAppInstancePath(pathname: string): boolean {
  const normalized = (pathname.startsWith('/') ? pathname : `/${pathname}`).toLowerCase();
  if (normalized === '/') {
    return true;
  }
  return EXCLUDED_IN_APP_INSTANCE_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * Formats a clear, non-blocking toast message when an Outpost deep link targets a
 * different Instance origin than the currently signed-in Instance.
 */
export function buildInstanceMismatchToastMessage(expectedOrigin: string): string {
  try {
    const parsed = new URL(expectedOrigin);
    return `This link is for a different Outpost Instance (${parsed.host}).`;
  } catch {
    return 'This link is for a different Outpost Instance.';
  }
}

/**
 * Opens an external web URL in the system browser (`expo-web-browser`), falling back
 * cleanly to `Linking.openURL` when the in-app browser sheet is unavailable.
 */
export async function openSystemBrowserUrl(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function defaultNavigateToWorkspaceApp(appId: AppId): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { router } = require('expo-router') as {
      router?: { navigate?: (href: string) => void };
    };
    router?.navigate?.(getShellRouteDefinition(appId).href);
  } catch {
    // Ignore when rendered outside an Expo Router tree (e.g. isolated unit tests).
  }
}

/**
 * Parses an `https://` URL pointing to a Workspace route on the currently signed-in
 * Outpost Instance. Explicitly returns `null` for public `/s/<token>` Share Links,
 * web-only `/settings/*`, `/admin/*`, auth routes, non-`https:` links, and other origins
 * so they continue opening in the system browser.
 */
export function parseSignedInInstanceWorkspaceUrl(
  rawUrl: string,
  signedInInstanceUrl: string | null | undefined,
): Exclude<ParsedOutpostLink, { readonly type: 'mailto' }> | null {
  const signedInOrigin = normalizeInstanceOrigin(signedInInstanceUrl);
  if (!signedInOrigin) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if (parsed.origin !== signedInOrigin) {
    return null;
  }
  if (isExcludedInAppInstancePath(parsed.pathname)) {
    return null;
  }

  const candidatePath = `${parsed.pathname}${parsed.search}`;
  const routed = parseOutpostLink(candidatePath);
  if (!routed || routed.type === 'mailto') {
    return null;
  }
  return routed;
}

/**
 * Shared in-app external-link opener used across Mail, Notes/Tasks, and Calendar:
 * - Intercepts signed-in Instance `https://` Workspace routes directly in-app
 * - Keeps `/s/<token>` Share Links, web Settings, and third-party URLs in the system browser
 * - Routes `mailto:` into the native Mail composer via `parseMailtoUrl`
 * - Validates `instance` origin on `com.tumbleweedlabs.outpost(.dev)://open?...` links
 * - Safely rejects dangerous schemes (`javascript:`, `data:`, `file:`, `vbscript:`)
 */
export async function openExternalLink(
  rawUrl: string,
  options?: OpenExternalLinkOptions,
): Promise<OpenExternalLinkResult> {
  if (typeof rawUrl !== 'string') {
    return { handled: false, action: 'rejected' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { handled: false, action: 'rejected' };
  }

  const notifyToast = options?.onToast ?? ((toast: OpenExternalLinkToast) => showToast(toast));
  const openBrowser = options?.openBrowser ?? openSystemBrowserUrl;
  const openUrl = options?.openUrl ?? (async (url: string) => {
    await Linking.openURL(url);
  });
  const onOpenWorkspaceItem =
    options?.onOpenWorkspaceItem ??
    ((target: WorkspaceLinkTarget) => {
      openInAppLink(target);
    });
  const onNavigateToApp =
    options?.onNavigateToApp ??
    ((appId: AppId) => {
      defaultNavigateToWorkspaceApp(appId);
    });
  const onComposeMailto =
    options?.onComposeMailto ??
    ((seed: ComposerSeed) => {
      openComposer(seed);
    });
  const onSubscribeCalendarFeed =
    options?.onSubscribeCalendarFeed ??
    ((url: string) => {
      openImportSheet({ kind: 'webcal', url });
    });

  if (/^webcals?:\/\//i.test(trimmed)) {
    let parsedWebcal: URL;
    try {
      parsedWebcal = new URL(trimmed.replace(/^webcals?:\/\//i, 'https://'));
    } catch {
      return { handled: false, action: 'rejected' };
    }
    if (!parsedWebcal.hostname || parsedWebcal.username || parsedWebcal.password) {
      return { handled: false, action: 'rejected' };
    }
    await onSubscribeCalendarFeed(trimmed);
    return { handled: true, action: 'calendar_subscription', url: trimmed };
  }

  if (/^mailto:/i.test(trimmed)) {
    const seed = parseMailtoUrl(trimmed);
    if (!seed) {
      return { handled: false, action: 'rejected' };
    }
    await onComposeMailto(seed, trimmed);
    return { handled: true, action: 'composer', seed };
  }

  if (/^tel:/i.test(trimmed)) {
    const remainder = trimmed.slice(4).trim();
    if (!remainder) {
      return { handled: false, action: 'rejected' };
    }
    const href = `tel:${remainder}`;
    await openUrl(href);
    return { handled: true, action: 'dialer', url: href };
  }

  if (/^(?:outpost-item|com\.tumbleweedlabs\.outpost(?:\.dev)?):\/\//i.test(trimmed)) {
    const parsed = parseOutpostLink(trimmed);
    if (!parsed || parsed.type === 'mailto') {
      return { handled: false, action: 'rejected' };
    }
    const validation = validateLinkInstanceOrigin(parsed.instanceOrigin, options?.instanceUrl);
    if (!validation.valid) {
      if (validation.reason === 'signed_out') {
        notifyToast({ message: 'Sign in to Outpost to open this link.' });
        return { handled: false, action: 'signed_out' };
      }
      if (validation.reason === 'instance_mismatch') {
        notifyToast({
          message: buildInstanceMismatchToastMessage(validation.expectedOrigin),
          tone: 'error',
        });
        return {
          handled: false,
          action: 'instance_mismatch',
          expectedOrigin: validation.expectedOrigin,
          actualOrigin: validation.actualOrigin,
        };
      }
      return { handled: false, action: 'rejected' };
    }
    if (parsed.type === 'workspace-item') {
      await onOpenWorkspaceItem(parsed.target);
      return { handled: true, action: 'in_app_item', target: parsed.target };
    }
    await onNavigateToApp(parsed.appId, parsed.view ? { view: parsed.view } : undefined);
    return {
      handled: true,
      action: 'in_app_app',
      appId: parsed.appId,
      ...(parsed.view ? { view: parsed.view } : {}),
    };
  }

  let parsedHttp: URL;
  try {
    parsedHttp = new URL(trimmed);
  } catch {
    return { handled: false, action: 'rejected' };
  }
  if (parsedHttp.protocol !== 'https:' && parsedHttp.protocol !== 'http:') {
    return { handled: false, action: 'rejected' };
  }
  if (!parsedHttp.hostname || parsedHttp.username || parsedHttp.password) {
    return { handled: false, action: 'rejected' };
  }

  const matchedWorkspace = parseSignedInInstanceWorkspaceUrl(trimmed, options?.instanceUrl);
  if (matchedWorkspace) {
    if (matchedWorkspace.type === 'workspace-item') {
      await onOpenWorkspaceItem(matchedWorkspace.target);
      return { handled: true, action: 'in_app_item', target: matchedWorkspace.target };
    }
    await onNavigateToApp(
      matchedWorkspace.appId,
      matchedWorkspace.view ? { view: matchedWorkspace.view } : undefined,
    );
    return {
      handled: true,
      action: 'in_app_app',
      appId: matchedWorkspace.appId,
      ...(matchedWorkspace.view ? { view: matchedWorkspace.view } : {}),
    };
  }

  const normalizedHref = parsedHttp.toString();
  await openBrowser(normalizedHref);
  return { handled: true, action: 'browser', url: normalizedHref };
}

/**
 * React hook returning a memoized `openExternalLink` callback bound to the currently
 * signed-in Outpost Instance URL from `CoreRuntimeContext` (when not explicitly overridden).
 */
export function useOpenExternalLink(
  options?: OpenExternalLinkOptions,
): (url: string) => Promise<OpenExternalLinkResult> {
  const coreRuntime = useOptionalCoreRuntime();
  const authState = coreRuntime?.authSession.state;
  const runtimeInstanceUrl = authState?.status === 'signed_in' ? authState.instanceUrl : null;
  const effectiveInstanceUrl =
    options?.instanceUrl !== undefined ? options.instanceUrl : runtimeInstanceUrl;

  const openBrowser = options?.openBrowser;
  const openUrl = options?.openUrl;
  const onOpenWorkspaceItem = options?.onOpenWorkspaceItem;
  const onNavigateToApp = options?.onNavigateToApp;
  const onComposeMailto = options?.onComposeMailto;
  const onSubscribeCalendarFeed = options?.onSubscribeCalendarFeed;
  const onToast = options?.onToast;

  return useCallback(
    (url: string) =>
      openExternalLink(url, {
        instanceUrl: effectiveInstanceUrl,
        ...(openBrowser ? { openBrowser } : {}),
        ...(openUrl ? { openUrl } : {}),
        ...(onOpenWorkspaceItem ? { onOpenWorkspaceItem } : {}),
        ...(onNavigateToApp ? { onNavigateToApp } : {}),
        ...(onComposeMailto ? { onComposeMailto } : {}),
        ...(onSubscribeCalendarFeed ? { onSubscribeCalendarFeed } : {}),
        ...(onToast ? { onToast } : {}),
      }),
    [
      effectiveInstanceUrl,
      onComposeMailto,
      onNavigateToApp,
      onOpenWorkspaceItem,
      onSubscribeCalendarFeed,
      onToast,
      openBrowser,
      openUrl,
    ],
  );
}
