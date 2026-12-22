import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import { createOsImportExternalIntentHandler } from '../imports/external-import-handler';
import { createDurableIntakeStore } from '../imports/intake-storage';
import {
  createExternalIntentCoordinator,
  isExternalIntentPath,
  type ExternalIntentLinkingSource,
  type ExternalIntentToast,
} from './external-intent-coordinator';
import {
  clearPendingOpenInAppTargets,
  resetLinkRouter,
  subscribeOverlayOpenInApp,
  type WorkspaceLinkTarget,
} from './link-router';

function createFakeLinking(initialUrl: string | null = null): {
  readonly source: ExternalIntentLinkingSource;
  emit(url: string): void;
  readonly listenerCount: () => number;
} {
  const listeners = new Set<(event: { readonly url: string }) => void>();
  return {
    source: {
      getInitialURL: async () => initialUrl,
      addEventListener: (_type, listener) => {
        listeners.add(listener);
        return {
          remove: () => {
            listeners.delete(listener);
          },
        };
      },
    },
    emit(url: string) {
      for (const listener of [...listeners]) {
        listener({ url });
      }
    },
    listenerCount: () => listeners.size,
  };
}

describe('unified external-intent coordinator (#1238)', () => {
  beforeEach(() => {
    resetLinkRouter();
    resetComposerBus();
    clearPendingOpenInAppTargets();
  });

  it('queues cold-launch deep links while loading and routes to App + item once signed in and ready', async () => {
    let authStatus: 'loading' | 'signed_in' | 'signed_out' | 'app_too_old' = 'loading';
    let ready = false;
    const navigated: { appId: string; view?: string }[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsubOpen = subscribeOverlayOpenInApp((t) => openedTargets.push(t));
    const fakeLinking = createFakeLinking(
      'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42&instance=https%3A%2F%2Foutpost.example.com',
    );

    const coordinator = createExternalIntentCoordinator({
      linking: fakeLinking.source,
      getAuthState: () => ({
        status: authStatus,
        instanceUrl: authStatus === 'signed_in' ? 'https://OUTPOST.EXAMPLE.COM:443/' : null,
      }),
      isReady: () => ready,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
    });

    try {
      const startResult = await coordinator.start();
      expect(startResult).toEqual({ status: 'deferred', reason: 'not_ready' });
      expect(coordinator.getPendingIntent()?.source).toBe('cold_launch');
      expect(navigated).toHaveLength(0);
      expect(openedTargets).toHaveLength(0);

      // Become signed in and ready, then flush.
      authStatus = 'signed_in';
      ready = true;
      const flushed = await coordinator.flushPendingIntent();
      expect(flushed).toMatchObject({
        status: 'opened_item',
        target: { kind: 'email-thread', appId: 'email', id: 'thr_42' },
      });
      expect(coordinator.getPendingIntent()).toBeNull();
      expect(navigated).toEqual([{ appId: 'email' }]);
      expect(openedTargets).toHaveLength(1);
      expect(openedTargets[0]).toMatchObject({
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_42',
      });
    } finally {
      coordinator.dispose();
      unsubOpen();
      expect(fakeLinking.listenerCount()).toBe(0);
    }
  });

  it('routes warm background resume deep links and mailto: URLs immediately when signed in and unlocked', async () => {
    const navigated: { appId: string; view?: string }[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const composerSeeds: ComposerSeed[] = [];
    const unsubOpen = subscribeOverlayOpenInApp((t) => openedTargets.push(t));
    const unsubComposer = subscribeComposerRequests((req) => composerSeeds.push(req.seed));
    const fakeLinking = createFakeLinking(null);

    const coordinator = createExternalIntentCoordinator({
      linking: fakeLinking.source,
      getAuthState: () => ({
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.com',
      }),
      isReady: () => true,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
    });

    try {
      await coordinator.start();

      // Warm resume: Workspace item deep link
      fakeLinking.emit(
        'com.tumbleweedlabs.outpost.dev://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Ftasks%2FT-99',
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(navigated).toEqual([{ appId: 'tasks' }]);
      expect(openedTargets).toHaveLength(1);
      expect(openedTargets[0]).toMatchObject({ kind: 'task', appId: 'tasks', id: 'T-99' });

      // Warm resume: Workspace App-root deep link
      const appRes = await coordinator.handleUrl(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail%3Fview%3Dfollow_ups',
        { source: 'warm_resume' },
      );
      expect(appRes).toEqual({
        status: 'opened_app',
        appId: 'email',
        view: 'follow_ups',
      });
      expect(navigated[1]).toEqual({ appId: 'email', view: 'follow_ups' });

      // Warm resume: Default Mail App mailto: link
      const mailtoRes = await coordinator.handleUrl(
        'mailto:alice@example.com?cc=bob@example.com&subject=Sync&body=Hello%20team',
        { source: 'warm_resume' },
      );
      expect(mailtoRes).toMatchObject({
        status: 'opened_composer',
        seed: {
          mode: 'new',
          to: [{ email: 'alice@example.com' }],
          cc: [{ email: 'bob@example.com' }],
          subject: 'Sync',
          body: 'Hello team',
          source: 'mailto',
        },
      });
      expect(composerSeeds).toHaveLength(1);
    } finally {
      coordinator.dispose();
      unsubOpen();
      unsubComposer();
    }
  });

  it('shows a clear non-blocking toast on mismatched instance origin and when signed out', async () => {
    let authStatus: 'loading' | 'signed_in' | 'signed_out' = 'loading';
    const toasts: ExternalIntentToast[] = [];
    const navigated: string[] = [];
    const fakeLinking = createFakeLinking(
      'com.tumbleweedlabs.outpost://open?path=%2Fnotes%2Fnote_5&instance=https%3A%2F%2Foutpost.example.com',
    );

    const coordinator = createExternalIntentCoordinator({
      linking: fakeLinking.source,
      getAuthState: () => ({
        status: authStatus,
        instanceUrl: authStatus === 'signed_in' ? 'https://outpost.example.com' : null,
      }),
      isReady: () => authStatus !== 'loading',
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
      showToast: (toast) => {
        toasts.push(toast);
      },
    });

    try {
      // Cold launch while loading -> resolves to signed_out -> prompts sign-in via toast
      await coordinator.start();
      authStatus = 'signed_out';
      const signedOutResult = await coordinator.flushPendingIntent();
      expect(signedOutResult).toEqual({ status: 'signed_out' });
      expect(toasts).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(/sign in/i),
        }),
      ]);
      expect(navigated).toHaveLength(0);

      // Warm resume mailto: while signed out prompts sign-in via toast
      const mailtoSignedOut = await coordinator.handleUrl('mailto:team@example.com');
      expect(mailtoSignedOut).toEqual({ status: 'signed_out' });
      expect(toasts[1]?.message).toMatch(/sign in/i);

      // Signed into outpost.example.com, receive link for other.example.com -> mismatch toast
      authStatus = 'signed_in';
      const mismatch = await coordinator.handleUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-1&instance=https%3A%2F%2Fother.example.com',
      );
      expect(mismatch).toEqual({
        status: 'instance_mismatch',
        expectedOrigin: 'https://other.example.com',
        actualOrigin: 'https://outpost.example.com',
      });
      expect(toasts[2]).toEqual(
        expect.objectContaining({
          tone: 'error',
          message: expect.stringContaining('other.example.com'),
        }),
      );
      expect(navigated).toHaveLength(0);
    } finally {
      coordinator.dispose();
    }
  });

  it('defers deep links, mailto:, and custom handlers while App Lock is active and flushes immediately on unlock', async () => {
    let locked = true;
    const navigated: string[] = [];
    const customHandled: string[] = [];
    const fakeLinking = createFakeLinking(null);

    const coordinator = createExternalIntentCoordinator({
      linking: fakeLinking.source,
      getAuthState: () => ({
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.com',
      }),
      isReady: () => true,
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
    });

    const detachLock = coordinator.setLockGuard(() => locked);
    const detachHandler = coordinator.registerHandler({
      id: 'webcal-test',
      canHandle: (url) => /^webcals?:\/\//i.test(url),
      handle: (url) => {
        customHandled.push(url);
        return true;
      },
    });

    try {
      await coordinator.start();

      // While locked, deep link is deferred
      const lockedLink = await coordinator.handleUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Fcalendar%2Fevents%2Fevt_7&instance=https%3A%2F%2Foutpost.example.com',
      );
      expect(lockedLink).toEqual({ status: 'deferred', reason: 'locked' });
      expect(navigated).toHaveLength(0);

      // Unlocking flushes the deferred link
      locked = false;
      const flushedLink = await coordinator.flushPendingIntent();
      expect(flushedLink).toMatchObject({
        status: 'opened_item',
        target: { kind: 'calendar-event', appId: 'calendar', id: 'evt_7' },
      });
      expect(navigated).toEqual(['calendar']);

      // Re-lock and verify extensible custom handler (ready for #1240 webcal/.ics/.vcf) also defers behind App Lock
      locked = true;
      const lockedWebcal = await coordinator.handleUrl('webcal://cal.example.com/feed.ics');
      expect(lockedWebcal).toEqual({ status: 'deferred', reason: 'locked' });
      expect(customHandled).toHaveLength(0);

      locked = false;
      const flushedWebcal = await coordinator.flushPendingIntent();
      expect(flushedWebcal).toEqual({ status: 'handled_custom', handlerId: 'webcal-test' });
      expect(customHandled).toEqual(['webcal://cal.example.com/feed.ics']);

      // OAuth callback URLs are ignored completely
      const oauthRes = await coordinator.handleUrl(
        'com.tumbleweedlabs.outpost://oauth/callback?code=abc&state=xyz',
      );
      expect(oauthRes).toEqual({ status: 'ignored', reason: 'oauth_callback' });
    } finally {
      detachLock();
      detachHandler();
      coordinator.dispose();
    }
  });

  it('classifies external intent URLs consistently for +native-intent redirection', () => {
    expect(
      isExternalIntentPath(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-1&instance=https%3A%2F%2Foutpost.example.com',
      ),
    ).toBe(true);
    expect(isExternalIntentPath('/open?path=%2Ftasks%2FT-1')).toBe(true);
    expect(isExternalIntentPath('mailto:alice@example.com')).toBe(true);
    expect(isExternalIntentPath('webcal://example.com/cal.ics')).toBe(true);
    expect(isExternalIntentPath('file:///tmp/invite.ics')).toBe(true);
    expect(isExternalIntentPath('content://com.android.providers.downloads/document/42')).toBe(true);
    expect(isExternalIntentPath('/(tabs)/email')).toBe(false);
    expect(isExternalIntentPath('/')).toBe(false);
  });

  it('stages incoming .ics/.vcf files into durable intake BEFORE deferring behind App Lock so they survive an OS kill (#1240)', async () => {
    const files = new Map<string, string>();
    const fs = {
      ensureDir: async () => undefined,
      exists: async (p: string) => files.has(p),
      remove: async (p: string) => {
        files.delete(p);
      },
      removeIfEmptyDir: async () => undefined,
      clearDirContents: async () => undefined,
      sizeBytes: async (p: string) => files.get(p)?.length ?? 0,
      listFiles: async (dir: string) => {
        const prefix = `${dir.replace(/\/+$/, '')}/`;
        return [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
      },
    };
    const textFiles = {
      readText: async (p: string) => files.get(p) ?? null,
      writeText: async (p: string, c: string) => {
        files.set(p, c);
      },
      deleteFile: async (p: string) => {
        files.delete(p);
      },
    };
    const icsPayload = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
    const intakeStore = createDurableIntakeStore({
      intakeDir: 'file:///app/Documents/outpost-intake',
      filesystem: fs,
      textFiles,
      readSourceText: async (uri) => (uri.includes('invite.ics') ? icsPayload : null),
      generateId: () => 'intake_locked_1',
    });

    const openedRequests: unknown[] = [];
    let locked = true;
    const linking = createFakeLinking().source;
    const coordinator = createExternalIntentCoordinator({
      linking,
      getAuthState: () => ({ status: 'signed_in', instanceUrl: 'https://outpost.example.com' }),
      isReady: () => true,
      isLocked: () => locked,
      navigateToApp: () => undefined,
      showToast: () => undefined,
    });
    const detach = coordinator.registerHandler(
      createOsImportExternalIntentHandler({
        getIntakeStore: () => intakeStore,
        getUserId: () => 'usr_1',
        openImport: (req) => openedRequests.push(req),
      }),
    );

    try {
      await coordinator.start();
      const res = await coordinator.handleUrl('file:///app/Documents/Inbox/invite.ics');
      expect(res).toEqual({ status: 'deferred', reason: 'locked' });
      expect(openedRequests).toHaveLength(0);

      // Even before unlocking, the file is ALREADY durably copied into outpost-intake/ so an OS kill cannot lose it.
      const persisted = await intakeStore.listPendingIntakeFiles();
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.id).toBe('intake_locked_1');
      expect(coordinator.getPendingIntent()?.url).toBe('outpost-intake://intake_locked_1');

      // Unlocking flushes the staged intake URI directly into openImport.
      locked = false;
      const flushed = await coordinator.flushPendingIntent();
      expect(flushed).toEqual({ status: 'handled_custom', handlerId: 'os-import-webcal' });
      expect(openedRequests).toEqual([
        {
          kind: 'ics',
          intakeId: 'intake_locked_1',
          filePath: 'file:///app/Documents/outpost-intake/intake_locked_1.ics',
          originalName: 'invite.ics',
        },
      ]);
    } finally {
      detach();
      coordinator.dispose();
    }
  });

  it('shows specific signed-out notices for .ics/.vcf files and webcal:// links (#1240)', async () => {
    const toasts: ExternalIntentToast[] = [];
    const coordinator = createExternalIntentCoordinator({
      linking: createFakeLinking().source,
      getAuthState: () => ({ status: 'signed_out' }),
      navigateToApp: () => undefined,
      showToast: (t) => toasts.push(t),
    });
    const detach = coordinator.registerHandler(
      createOsImportExternalIntentHandler({
        getIntakeStore: () => null,
      }),
    );

    try {
      const icsRes = await coordinator.handleUrl('file:///tmp/meeting.ics');
      const webcalRes = await coordinator.handleUrl('webcal://cal.example.com/team.ics');
      expect(icsRes).toEqual({ status: 'signed_out' });
      expect(webcalRes).toEqual({ status: 'signed_out' });
      expect(toasts.map((t) => t.message)).toEqual([
        'Sign in to Outpost to import this file.',
        'Sign in to Outpost to subscribe to this calendar.',
      ]);
    } finally {
      detach();
      coordinator.dispose();
    }
  });
});
