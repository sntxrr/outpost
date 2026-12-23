import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { RefreshSessionOptions } from '../auth/store';
import type { AuthSessionState, RefreshTokenResult } from '../core/contracts';
import { openMobileStorage } from '../storage';
import { createNodeSqliteDriver, createNodeStorageFilesystem } from '../storage/node-sqlite-adapter';
import type { BackgroundAuthSession } from './background-mail-send';
import {
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  createBackgroundReplayGate,
  isSafeBackgroundReplay,
  runBackgroundRefresh,
  type BackgroundRefreshConditions,
  type BackgroundRefreshStepHandlers,
  type BackgroundRefreshStepName,
} from './background-refresh';
import { CALENDAR_PENDING_ACTIONS } from './calendar-replay-rules';
import { DRIVE_PENDING_ACTIONS } from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { MAIL_PENDING_ACTIONS } from './mail-replay-rules';
import { NOTE_PENDING_ACTIONS } from './notes-replay-rules';
import { createPendingChangesRegistry, registerTestOnlyAction } from './registry';
import { TASK_PENDING_ACTIONS } from './tasks-replay-rules';

const SIGNED_IN: AuthSessionState = {
  status: 'signed_in',
  instanceUrl: 'https://outpost.example.test',
  familyId: 'fam_bg',
  userId: 'usr_maya',
  protocolStatus: 'compatible',
  capabilities: [],
};

function createAuth(results: RefreshTokenResult[] = []) {
  const refreshCalls: (RefreshSessionOptions | undefined)[] = [];
  const session: BackgroundAuthSession = {
    state: SIGNED_IN,
    getAccessToken: async () => 'at_bg',
    refreshSession: async (options) => {
      refreshCalls.push(options);
      return results.shift() ?? { status: 'ok', accessToken: 'at_bg', accessExpiresAt: '2026-12-20T13:00:00.000Z' };
    },
  };
  return { session, refreshCalls };
}

function recordingSteps(overrides: Partial<Record<BackgroundRefreshStepName, () => Promise<unknown>>> = {}) {
  const ran: BackgroundRefreshStepName[] = [];
  const names: BackgroundRefreshStepName[] = [
    'delta_catch_up',
    'read_prefetch',
    'pending_flush',
    'mail_send',
  ];
  const steps: BackgroundRefreshStepHandlers = {};
  for (const name of names) {
    steps[name] = async (ctx) => {
      ran.push(name);
      // Steps refresh through the bounded session too.
      await ctx.authSession.refreshSession({ force: false });
      const override = overrides[name];
      if (override) {
        return (await override()) as void;
      }
    };
  }
  return { steps, ran };
}

const GOOD_CONDITIONS: BackgroundRefreshConditions = {
  networkConnected: true,
  batteryLevel: 0.8,
  charging: false,
  lowPowerMode: false,
};

describe('runBackgroundRefresh', () => {
  it('runs catch-up, prefetch, safe flush and mail send in that order with a 3-second lock limit on every refresh', async () => {
    const { session, refreshCalls } = createAuth();
    const { steps, ran } = recordingSteps();

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      readConditions: async () => GOOD_CONDITIONS,
    });

    expect(ran).toEqual(['delta_catch_up', 'read_prefetch', 'pending_flush', 'mail_send']);
    expect(result).toMatchObject({ taskResult: 'success', skippedReason: null, lowPower: false });
    expect(result.steps.map((step) => step.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    expect(BACKGROUND_REFRESH_LOCK_TIMEOUT_MS).toBe(3000);
    expect(refreshCalls).toHaveLength(5);
    for (const call of refreshCalls) {
      expect(call).toMatchObject({ lockTimeoutMs: 3000 });
    }
  });

  it('does nothing while the device is offline', async () => {
    const { session, refreshCalls } = createAuth();
    const { steps, ran } = recordingSteps();

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      readConditions: async () => ({ ...GOOD_CONDITIONS, networkConnected: false }),
    });

    expect(result).toMatchObject({ taskResult: 'success', skippedReason: 'offline' });
    expect(ran).toEqual([]);
    expect(refreshCalls).toEqual([]);
  });

  it.each([
    ['battery under 20% and not charging', { batteryLevel: 0.12, charging: false, lowPowerMode: false }],
    ['Low Power Mode', { batteryLevel: 0.9, charging: true, lowPowerMode: true }],
  ])('on %s, skips the reads but still sends the User’s own changes', async (_label, battery) => {
    const { session } = createAuth();
    const { steps, ran } = recordingSteps();

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      readConditions: async () => ({ ...GOOD_CONDITIONS, ...battery }),
    });

    expect(ran).toEqual(['pending_flush', 'mail_send']);
    expect(result.lowPower).toBe(true);
    expect(result.steps).toEqual([
      { name: 'delta_catch_up', status: 'skipped', reason: 'low_power' },
      { name: 'read_prefetch', status: 'skipped', reason: 'low_power' },
      { name: 'pending_flush', status: 'completed' },
      { name: 'mail_send', status: 'completed' },
    ]);
  });

  it('runs every step on low battery while charging', async () => {
    const { session } = createAuth();
    const { steps, ran } = recordingSteps();

    await runBackgroundRefresh({
      authSession: session,
      steps,
      readConditions: async () => ({ ...GOOD_CONDITIONS, batteryLevel: 0.05, charging: true }),
    });

    expect(ran).toEqual(['delta_catch_up', 'read_prefetch', 'pending_flush', 'mail_send']);
  });

  it('skips cleanly (success) when the foreground app holds the sign-in lock past 3 seconds', async () => {
    const { session, refreshCalls } = createAuth([
      { status: 'transient_error', error: new Error('busy'), errorCode: 'lock_timeout' },
    ]);
    const { steps, ran } = recordingSteps();

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      readConditions: async () => GOOD_CONDITIONS,
    });

    expect(result).toMatchObject({ taskResult: 'success', skippedReason: 'auth_lock_busy' });
    expect(ran).toEqual([]);
    expect(refreshCalls).toEqual([{ force: false, lockTimeoutMs: 3000 }]);
  });

  it('reports a failed transient sign-in refresh without running any step', async () => {
    const { session } = createAuth([
      { status: 'transient_error', error: new Error('offline'), errorCode: 'network_error' },
    ]);
    const { steps, ran } = recordingSteps();

    const result = await runBackgroundRefresh({ authSession: session, steps });

    expect(result).toMatchObject({ taskResult: 'failed', skippedReason: 'transient_auth_error' });
    expect(ran).toEqual([]);
  });

  it('hands a revoked sign-in to onTerminalAuthRejection and stops', async () => {
    const { session } = createAuth([{ status: 'terminal_rejected', reason: 'refresh_rejected' }]);
    const { steps, ran } = recordingSteps();
    const reasons: string[] = [];

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      onTerminalAuthRejection: (reason) => {
        reasons.push(reason);
      },
    });

    expect(result.skippedReason).toBe('terminal_rejected');
    expect(reasons).toEqual(['refresh_rejected']);
    expect(ran).toEqual([]);
  });

  it('a failed catch-up still flushes and sends, and reports failed to the OS', async () => {
    const { session } = createAuth();
    const { steps, ran } = recordingSteps({
      delta_catch_up: async () => {
        throw new Error('sync/changes 503');
      },
    });

    const result = await runBackgroundRefresh({ authSession: session, steps });

    expect(ran).toEqual(['delta_catch_up', 'read_prefetch', 'pending_flush', 'mail_send']);
    expect(result.taskResult).toBe('failed');
    expect(result.steps[0]).toEqual({
      name: 'delta_catch_up',
      status: 'failed',
      reason: 'sync/changes 503',
    });
  });

  it('stops before the next step when the OS ends the task', async () => {
    const { session } = createAuth();
    const osExpiry = new AbortController();
    const { steps, ran } = recordingSteps({
      read_prefetch: async () => {
        osExpiry.abort();
      },
    });

    const result = await runBackgroundRefresh({
      authSession: session,
      steps,
      signal: osExpiry.signal,
    });

    expect(ran).toEqual(['delta_catch_up', 'read_prefetch']);
    expect(result.skippedReason).toBe('aborted');
    expect(result.taskResult).toBe('failed');
    expect(result.steps.slice(2)).toEqual([
      { name: 'pending_flush', status: 'skipped', reason: 'aborted' },
      { name: 'mail_send', status: 'skipped', reason: 'aborted' },
    ]);
  });
});

describe('isSafeBackgroundReplay', () => {
  it.each([
    [NOTE_PENDING_ACTIONS.NOTE_SAVE, {}, true],
    [NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE, {}, true],
    [TASK_PENDING_ACTIONS.TASK_COMPLETE, {}, true],
    [MAIL_PENDING_ACTIONS.ARCHIVE, {}, true],
    [MAIL_PENDING_ACTIONS.MARK_READ, {}, true],
    [MAIL_PENDING_ACTIONS.DRAFT_CREATE, {}, false],
    [MAIL_PENDING_ACTIONS.DRAFT_SEND, {}, false],
    [MAIL_PENDING_ACTIONS.INVITATION_RESPOND, {}, false],
    [CALENDAR_PENDING_ACTIONS.EVENT_RESPOND, {}, false],
    [DRIVE_PENDING_ACTIONS.ITEM_MOVE, {}, true],
    ['unknown.future.action', {}, false],
    [
      CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
      { localEventId: 'lev_1', event: { calendar_id: 'cal_1', title: 'Dentist' } },
      true,
    ],
    [
      CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
      {
        localEventId: 'lev_2',
        event: { calendar_id: 'cal_1', title: 'Team sync', attendees: ['sam@example.test'] },
        notifyAttendees: false,
      },
      false,
    ],
    [
      CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
      { localEventId: 'lev_1', patch: { title: 'Dentist (moved)' } },
      true,
    ],
    [
      CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
      { localEventId: 'lev_1', scope: 'this_and_following', patch: { title: 'Weekly' } },
      false,
    ],
    [CALENDAR_PENDING_ACTIONS.EVENT_DELETE, { serverEventId: 'evt_1' }, true],
    [CALENDAR_PENDING_ACTIONS.EVENT_DELETE, { serverEventId: 'evt_2', hasExternalAttendees: true }, false],
  ])('%s %j -> %s', (action, payload, expected) => {
    expect(isSafeBackgroundReplay({ action, payload })).toBe(expected);
  });
});

describe('createBackgroundReplayGate', () => {
  const send = { action: MAIL_PENDING_ACTIONS.DRAFT_SEND, payload: {} };
  const noteSave = { action: NOTE_PENDING_ACTIONS.NOTE_SAVE, payload: {} };

  function gateWith(foreground: { value: boolean }) {
    const resume = jest.fn();
    const gate = createBackgroundReplayGate({ isForeground: () => foreground.value, resume });
    return { gate, resume };
  }

  it('replays everything when no wakeup is running', () => {
    const { gate } = gateWith({ value: false });
    expect(gate.filter(send)).toBe(true);
    expect(gate.isActive()).toBe(false);
  });

  it('holds back sends during a wakeup and replays them once the app is in front', () => {
    const foreground = { value: false };
    const { gate, resume } = gateWith(foreground);
    gate.begin();
    expect(gate.filter(noteSave)).toBe(true);
    expect(gate.filter(send)).toBe(false);
    gate.end();
    // Still in the background: nothing resumes yet.
    expect(resume).not.toHaveBeenCalled();
    foreground.value = true;
    gate.onForeground();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(gate.filter(send)).toBe(true);
    gate.onForeground();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('lets everything through while the app is in front, even mid-wakeup', () => {
    const { gate, resume } = gateWith({ value: true });
    gate.begin();
    expect(gate.filter(send)).toBe(true);
    gate.end();
    expect(resume).not.toHaveBeenCalled();
  });

  it('stays closed until a flush the wakeup started has settled, even after the wakeup ends', async () => {
    const foreground = { value: false };
    const { gate, resume } = gateWith(foreground);
    let finishFlush: () => void = () => undefined;
    gate.begin();
    const flushing = gate.track(
      new Promise<void>((resolve) => {
        finishFlush = resolve;
      }),
    );
    gate.end();
    expect(gate.filter(send)).toBe(false);
    foreground.value = true;
    gate.onForeground();
    // In front, sends pass again; the held row resumes once the flush settles.
    expect(resume).not.toHaveBeenCalled();
    finishFlush();
    await flushing;
    expect(resume).toHaveBeenCalledTimes(1);
  });
});

describe('PendingChangesEngine replayFilter', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-bg-filter-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('replays only safe rows; a queued send stays pending and untouched for the send pass', async () => {
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    const replayed: string[] = [];
    const registry = createPendingChangesRegistry();
    for (const action of [NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE, MAIL_PENDING_ACTIONS.DRAFT_SEND]) {
      registerTestOnlyAction(registry, {
        action,
        description: `test ${action}`,
        lateReplayPolicy: 'test',
        conflictPolicy: 'test',
        execute: async (ctx) => {
          replayed.push(ctx.record.action);
          return { kind: 'succeeded' };
        },
      });
    }
    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: {
        state: SIGNED_IN,
        getAccessToken: async () => 'at_bg',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'at_bg',
          accessExpiresAt: '2026-12-20T13:00:00.000Z',
        }),
        signOut: async () => undefined,
      },
      replayFilter: isSafeBackgroundReplay,
    });

    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_send',
        itemKey: 'mail-draft:local_1',
        entityType: 'mail_draft',
        entityId: 'local_1',
        action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
        payload: { localDraftId: 'local_1' },
        idempotencyKey: 'idem-send',
      });
      await storage.durable.enqueuePendingChange({
        id: 'chg_scratch',
        itemKey: 'scratchpad',
        entityType: 'scratchpad',
        entityId: 'scratchpad',
        action: NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE,
        payload: { content: 'buy ferry tickets' },
        idempotencyKey: 'idem-scratch',
      });

      await engine.start();
      await engine.flush({ ignoreBackoff: true });

      expect(replayed).toEqual([NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE]);
      const left = await storage.durable.listPendingChanges();
      expect(left.map((row) => [row.id, row.status, row.lastError])).toEqual([
        ['chg_send', 'pending', null],
      ]);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });
});
