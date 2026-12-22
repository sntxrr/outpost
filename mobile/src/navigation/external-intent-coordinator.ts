import { Linking } from 'react-native';

import { showToast } from '../surfaces/toast-store';
import type { AppId } from './apps';
import { openComposer, type ComposerSeed } from './composer-bus';
import {
  OUTPOST_LINK_SCHEMES,
  closeAllOverlayDetails,
  emitOverlayOpenInApp,
  parseOutpostLink,
  validateLinkInstanceOrigin,
  type WorkspaceLinkTarget,
} from './link-router';

export type ExternalIntentSource = 'cold_launch' | 'warm_resume' | 'manual';

export type ExternalIntentAuthStatus = 'loading' | 'signed_in' | 'signed_out' | 'app_too_old';

export interface ExternalIntentAuthState {
  readonly status: ExternalIntentAuthStatus;
  readonly instanceUrl?: string | null;
}

export interface ExternalIntentToast {
  readonly message: string;
  readonly tone?: 'neutral' | 'error';
}

export interface ExternalIntentLinkingSubscription {
  remove(): void;
}

export interface ExternalIntentLinkingSource {
  getInitialURL(): Promise<string | null | undefined>;
  addEventListener(
    type: 'url',
    listener: (event: { readonly url: string }) => void,
  ): ExternalIntentLinkingSubscription;
}

export interface PendingExternalIntent {
  readonly url: string;
  readonly source: ExternalIntentSource;
}

export interface ExternalIntentHandlerContext {
  readonly source: ExternalIntentSource;
  readonly instanceUrl: string | null;
}

/**
 * Extensible handler seam for additional OS intents (e.g. `.ics` / `.vcf` /
 * `webcal://` in #1240 and Share Extension hand-offs in #1241) that automatically
 * inherit cold/warm queueing, sign-in checks, and App Lock deferral.
 */
export interface ExternalIntentHandler {
  readonly id: string;
  canHandle(url: string): boolean;
  /**
   * Optional hook invoked IMMEDIATELY when a signed-in intent must be deferred
   * behind runtime boot or App Lock (#1240). Used by `.ics` / `.vcf` intake to
   * copy incoming iOS `file://` or Android `content://` bytes into Outpost's
   * durable backup-excluded intake folder before temporary URI grants expire or
   * the OS kills the locked app. Returning a replacement URL (e.g.
   * `outpost-intake://<id>`) updates the deferred intent; returning `null`
   * drops the intent cleanly (e.g. if staging failed and already notified the user).
   */
  stageBeforeDefer?(
    url: string,
    context: ExternalIntentHandlerContext,
  ): Promise<string | null> | string | null;
  handle(url: string, context: ExternalIntentHandlerContext): Promise<boolean> | boolean;
}

export type ExternalIntentResult =
  | {
      readonly status: 'opened_item';
      readonly target: WorkspaceLinkTarget;
    }
  | {
      readonly status: 'opened_app';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
    }
  | {
      readonly status: 'opened_composer';
      readonly seed: ComposerSeed;
    }
  | {
      readonly status: 'handled_custom';
      readonly handlerId: string;
    }
  | {
      readonly status: 'instance_mismatch';
      readonly expectedOrigin: string;
      readonly actualOrigin: string;
    }
  | {
      readonly status: 'signed_out';
    }
  | {
      readonly status: 'deferred';
      readonly reason: 'not_ready' | 'locked' | 'app_too_old';
    }
  | {
      readonly status: 'ignored';
      readonly reason: 'empty' | 'oauth_callback' | 'unrecognized_url' | 'invalid_origin' | 'disposed';
    };

export interface CreateExternalIntentCoordinatorOptions {
  /** OS URL source (defaults to React Native `Linking`). */
  readonly linking?: ExternalIntentLinkingSource | null;
  readonly getAuthState: () => ExternalIntentAuthState;
  readonly isReady?: () => boolean;
  /** Lock-deferral predicate for App Lock (#1239). Defaults to unlocked (`false`). */
  readonly isLocked?: () => boolean;
  readonly navigateToApp: (
    appId: AppId,
    options?: { readonly view?: WorkspaceLinkTarget['view'] },
  ) => void | Promise<void>;
  readonly openTarget?: (target: WorkspaceLinkTarget) => void | Promise<void>;
  readonly openMailto?: (seed: ComposerSeed, rawUrl: string) => void | Promise<void>;
  readonly showToast?: (toast: ExternalIntentToast) => void;
  readonly onResult?: (result: ExternalIntentResult, url: string) => void;
  readonly onError?: (error: unknown, url: string) => void;
}

export interface ExternalIntentCoordinator {
  start(): Promise<ExternalIntentResult | null>;
  handleUrl(
    url: string,
    options?: { readonly source?: ExternalIntentSource },
  ): Promise<ExternalIntentResult>;
  flushPendingIntent(): Promise<ExternalIntentResult | null>;
  getPendingIntent(): PendingExternalIntent | null;
  clearPendingIntent(): void;
  /** Registers/replaces the App Lock deferral predicate (#1239). Returns a detach function. */
  setLockGuard(guard: (() => boolean) | null): () => void;
  /** Registers a custom external-intent handler (e.g. `.ics`/`.vcf`/`webcal://`). Returns a detach function. */
  registerHandler(handler: ExternalIntentHandler): () => void;
  dispose(): void;
}

const OAUTH_CALLBACK_PATH = '/oauth/callback';

function normalizeCallbackPath(raw: string): string {
  const withoutHash = raw.split('#', 1)[0] ?? '';
  const withoutQuery = withoutHash.split('?', 1)[0] ?? '';
  const collapsed = withoutQuery.replace(/^\/+/, '/').replace(/\/+$/, '');
  return (collapsed.startsWith('/') ? collapsed : `/${collapsed}`).toLowerCase();
}

/**
 * Returns true when `rawPath` is an OAuth redirect callback (`/oauth/callback`)
 * delivered by system-browser OAuth (`expo-web-browser` / Android Custom Tabs).
 */
export function isOAuthCallbackUrl(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return false;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const combined = parsed.host ? `/${parsed.host}${parsed.pathname}` : parsed.pathname;
      return normalizeCallbackPath(combined) === OAUTH_CALLBACK_PATH;
    } catch {
      const afterScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/*/, '/');
      return normalizeCallbackPath(afterScheme) === OAUTH_CALLBACK_PATH;
    }
  }
  return normalizeCallbackPath(trimmed) === OAUTH_CALLBACK_PATH;
}

/**
 * Returns true when `rawPath` is an external OS intent owned by the Outpost
 * external-intent coordinator (`com.tumbleweedlabs.outpost(.dev)://open?...`,
 * Expo-stripped `/open?...`, `mailto:`, `webcal://`, `webcals://`, `file://`,
 * or `content://`) so `+native-intent.ts` redirects Expo Router safely to `'/'`
 * without ever flashing an "Unmatched Route" screen.
 */
export function isExternalIntentPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || isOAuthCallbackUrl(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('mailto:') ||
    lower.startsWith('webcal://') ||
    lower.startsWith('webcals://') ||
    lower.startsWith('file://') ||
    lower.startsWith('content://')
  ) {
    return true;
  }

  for (const scheme of OUTPOST_LINK_SCHEMES) {
    const prefix = `${scheme}://`;
    if (lower.startsWith(prefix)) {
      const rest = lower.slice(prefix.length);
      const action = rest.split(/[/?#]/, 1)[0] ?? '';
      if (action === 'open' || action === 'share' || action === 'import' || action === 'subscribe') {
        return true;
      }
      return false;
    }
  }

  // Expo Router strips the app's custom scheme (`com.tumbleweedlabs.outpost://`)
  // before calling `redirectSystemPath`, leaving `/open?path=...` or `open?path=...`.
  if (/^\/?(?:open|share|import|subscribe)(?:$|[/?#])/i.test(trimmed)) {
    return true;
  }

  return false;
}

function formatInstanceMismatchMessage(expectedOrigin: string): string {
  try {
    const parsed = new URL(expectedOrigin);
    return `This link is for a different Outpost Instance (${parsed.host}).`;
  } catch {
    return 'This link is for a different Outpost Instance.';
  }
}

function defaultReactNativeLinking(): ExternalIntentLinkingSource {
  return {
    getInitialURL: () => Linking.getInitialURL(),
    addEventListener: (_type, listener) => Linking.addEventListener('url', listener),
  };
}

/**
 * Creates the unified OS external-intent coordinator bridging:
 * - Cold-launch initial URL (`Linking.getInitialURL()`)
 * - Warm background-resume URL events (`Linking.addEventListener('url', ...)`)
 * - Expo Router `+native-intent.ts` classification (`isExternalIntentPath`)
 * - `instance` origin verification and clear non-blocking `showToast()` notices
 * - Signed-out prompt handling
 * - Default Mail App `mailto:` routing into `composer-bus`
 * - App Lock deferral hook (`isLocked` / `setLockGuard` + `flushPendingIntent`)
 * - Extensible custom handler hooks (`registerHandler`) for `.ics`, `.vcf`, `webcal://`, and Share hand-offs
 */
export function createExternalIntentCoordinator(
  options: CreateExternalIntentCoordinatorOptions,
): ExternalIntentCoordinator {
  const {
    linking = defaultReactNativeLinking(),
    getAuthState,
    isReady = () => true,
    isLocked: initialIsLocked = () => false,
    navigateToApp,
    openTarget,
    openMailto,
    showToast: presentToast = (toast: ExternalIntentToast) => showToast(toast),
    onResult,
    onError,
  } = options;

  let disposed = false;
  let initializing = false;
  let pendingIntent: PendingExternalIntent | null = null;
  let customLockGuard: (() => boolean) | null = null;
  let subscription: ExternalIntentLinkingSubscription | null = null;
  let bufferedStartupUrls: string[] = [];
  const customHandlers: ExternalIntentHandler[] = [];

  function report(result: ExternalIntentResult, url: string): ExternalIntentResult {
    onResult?.(result, url);
    return result;
  }

  function isCurrentlyLocked(): boolean {
    if (customLockGuard) {
      return Boolean(customLockGuard());
    }
    return Boolean(initialIsLocked());
  }

  function findMatchingCustomHandler(url: string): ExternalIntentHandler | null {
    for (const handler of [...customHandlers]) {
      try {
        if (handler.canHandle(url)) {
          return handler;
        }
      } catch {
        // Ignore faulty predicate and continue scanning handlers.
      }
    }
    return null;
  }

  function isActionableUrl(trimmed: string): boolean {
    if (findMatchingCustomHandler(trimmed) !== null) {
      return true;
    }
    return parseOutpostLink(trimmed) !== null;
  }

  async function dispatchUrl(
    rawUrl: string,
    source: ExternalIntentSource,
  ): Promise<ExternalIntentResult> {
    if (disposed) {
      return { status: 'ignored', reason: 'disposed' };
    }
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) {
      return report({ status: 'ignored', reason: 'empty' }, rawUrl);
    }
    if (isOAuthCallbackUrl(trimmed)) {
      return report({ status: 'ignored', reason: 'oauth_callback' }, trimmed);
    }
    if (!isActionableUrl(trimmed)) {
      return report({ status: 'ignored', reason: 'unrecognized_url' }, trimmed);
    }

    const authState = getAuthState();
    if (authState.status === 'loading') {
      pendingIntent = { url: trimmed, source };
      return report({ status: 'deferred', reason: 'not_ready' }, trimmed);
    }

    if (authState.status === 'app_too_old') {
      pendingIntent = null;
      return report({ status: 'deferred', reason: 'app_too_old' }, trimmed);
    }

    if (authState.status === 'signed_out') {
      pendingIntent = null;
      const lower = trimmed.toLowerCase();
      const message = lower.startsWith('mailto:')
        ? 'Sign in to Outpost to compose an email.'
        : lower.startsWith('webcal://') || lower.startsWith('webcals://')
          ? 'Sign in to Outpost to subscribe to this calendar.'
          : lower.startsWith('file://') || lower.startsWith('content://')
            ? 'Sign in to Outpost to import this file.'
            : 'Sign in to Outpost to open this link.';
      presentToast({ message });
      return report({ status: 'signed_out' }, trimmed);
    }

    const matchingCustomHandler = findMatchingCustomHandler(trimmed);

    // Signed in: wait for runtime readiness and App Lock unlock before routing.
    // Stage durable file intents (e.g. `.ics` / `.vcf`) onto disk BEFORE deferring
    // so copied-in files survive temporary URI grant expiry and OS kills while App Lock is active.
    if (!isReady() || isCurrentlyLocked()) {
      const deferReason = !isReady() ? 'not_ready' : 'locked';
      let urlToDefer = trimmed;
      if (matchingCustomHandler?.stageBeforeDefer) {
        const stagedUrl = await matchingCustomHandler.stageBeforeDefer(trimmed, {
          source,
          instanceUrl: authState.instanceUrl ?? null,
        });
        if (!stagedUrl) {
          return report({ status: 'ignored', reason: 'unrecognized_url' }, trimmed);
        }
        urlToDefer = stagedUrl;
      }
      pendingIntent = { url: urlToDefer, source };
      return report({ status: 'deferred', reason: deferReason }, urlToDefer);
    }

    // Clear pending intent before dispatching so a subsequent intent is never shadowed.
    if (pendingIntent?.url === trimmed) {
      pendingIntent = null;
    }

    const customHandler = matchingCustomHandler;
    if (customHandler) {
      const handled = await customHandler.handle(trimmed, {
        source,
        instanceUrl: authState.instanceUrl ?? null,
      });
      if (handled) {
        return report({ status: 'handled_custom', handlerId: customHandler.id }, trimmed);
      }
    }

    const parsed = parseOutpostLink(trimmed);
    if (!parsed) {
      return report({ status: 'ignored', reason: 'unrecognized_url' }, trimmed);
    }

    if (parsed.type === 'mailto') {
      if (openMailto) {
        await openMailto(parsed.seed, trimmed);
      } else {
        openComposer(parsed.seed);
      }
      return report({ status: 'opened_composer', seed: parsed.seed }, trimmed);
    }

    const validation = validateLinkInstanceOrigin(parsed.instanceOrigin, authState.instanceUrl);
    if (!validation.valid) {
      if (validation.reason === 'instance_mismatch') {
        presentToast({
          message: formatInstanceMismatchMessage(validation.expectedOrigin),
          tone: 'error',
        });
        return report(
          {
            status: 'instance_mismatch',
            expectedOrigin: validation.expectedOrigin,
            actualOrigin: validation.actualOrigin,
          },
          trimmed,
        );
      }
      if (validation.reason === 'signed_out') {
        presentToast({ message: 'Sign in to Outpost to open this link.' });
        return report({ status: 'signed_out' }, trimmed);
      }
      return report({ status: 'ignored', reason: 'invalid_origin' }, trimmed);
    }

    if (parsed.type === 'workspace-item') {
      if (openTarget) {
        await openTarget(parsed.target);
      } else {
        closeAllOverlayDetails();
        await navigateToApp(
          parsed.target.appId,
          parsed.target.view ? { view: parsed.target.view } : undefined,
        );
        emitOverlayOpenInApp(parsed.target);
      }
      return report({ status: 'opened_item', target: parsed.target }, trimmed);
    }

    closeAllOverlayDetails();
    await navigateToApp(parsed.appId, parsed.view ? { view: parsed.view } : undefined);
    return report(
      {
        status: 'opened_app',
        appId: parsed.appId,
        ...(parsed.view ? { view: parsed.view } : {}),
      },
      trimmed,
    );
  }

  return {
    async start(): Promise<ExternalIntentResult | null> {
      if (disposed || !linking) {
        return null;
      }
      if (subscription) {
        return null;
      }

      initializing = true;
      bufferedStartupUrls = [];
      subscription = linking.addEventListener('url', ({ url }) => {
        if (disposed) {
          return;
        }
        if (initializing) {
          bufferedStartupUrls.push(url);
          return;
        }
        void dispatchUrl(url, 'warm_resume').catch((err) => onError?.(err, url));
      });

      let initialUrl: string | null = null;
      try {
        initialUrl = (await linking.getInitialURL()) ?? null;
      } catch (err) {
        onError?.(err, '');
      }

      initializing = false;
      if (disposed) {
        return null;
      }

      let lastResult: ExternalIntentResult | null = null;
      const trimmedInitial = initialUrl?.trim() || null;
      if (trimmedInitial) {
        try {
          lastResult = await dispatchUrl(trimmedInitial, 'cold_launch');
        } catch (err) {
          onError?.(err, trimmedInitial);
        }
      }

      const queued = bufferedStartupUrls;
      bufferedStartupUrls = [];
      let skippedInitialDuplicate = false;
      for (const nextUrl of queued) {
        if (disposed) {
          break;
        }
        const trimmedNext = nextUrl.trim();
        if (!skippedInitialDuplicate && trimmedInitial && trimmedNext === trimmedInitial) {
          skippedInitialDuplicate = true;
          continue;
        }
        try {
          lastResult = await dispatchUrl(nextUrl, 'warm_resume');
        } catch (err) {
          onError?.(err, nextUrl);
        }
      }

      return lastResult;
    },

    async handleUrl(
      url: string,
      opts?: { readonly source?: ExternalIntentSource },
    ): Promise<ExternalIntentResult> {
      return dispatchUrl(url, opts?.source ?? 'manual');
    },

    async flushPendingIntent(): Promise<ExternalIntentResult | null> {
      if (disposed || !pendingIntent) {
        return null;
      }
      const next = pendingIntent;
      return dispatchUrl(next.url, next.source);
    },

    getPendingIntent(): PendingExternalIntent | null {
      return pendingIntent;
    },

    clearPendingIntent(): void {
      pendingIntent = null;
    },

    setLockGuard(guard: (() => boolean) | null): () => void {
      customLockGuard = guard;
      return () => {
        if (customLockGuard === guard) {
          customLockGuard = null;
        }
      };
    },

    registerHandler(handler: ExternalIntentHandler): () => void {
      customHandlers.push(handler);
      return () => {
        const idx = customHandlers.indexOf(handler);
        if (idx >= 0) {
          customHandlers.splice(idx, 1);
        }
      };
    },

    dispose(): void {
      disposed = true;
      initializing = false;
      pendingIntent = null;
      bufferedStartupUrls = [];
      subscription?.remove();
      subscription = null;
    },
  };
}
