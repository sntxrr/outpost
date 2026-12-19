import {
  classifyHttpReplayResponse,
  createPendingChangesRegistry,
  registerTestOnlyAction,
  UnregisteredPendingActionError,
} from './registry';
import type { PendingActionReplayRule } from './types';

function makeTestRule(action = 'test.task.complete'): PendingActionReplayRule<{ title?: string }> {
  return {
    action,
    description: 'Marks a task complete on the server using Idempotency-Key and If-Match.',
    lateReplayPolicy: 'Idempotent replay returns the prior completion result or 412 if stale.',
    conflictPolicy: 'Surface conflict for user review without blocking other items.',
    execute: async () => ({ kind: 'succeeded' }),
  };
}

describe('PendingChangesRegistry', () => {
  it('registers zero user-facing actions by default in Wave 0', () => {
    const registry = createPendingChangesRegistry();

    expect(registry.listActions()).toEqual([]);
    expect(registry.has('note.update')).toBe(false);
    expect(registry.has('task.complete')).toBe(false);
    expect(registry.get('note.update')).toBeUndefined();
    expect(() => registry.require('note.update')).toThrow(UnregisteredPendingActionError);
  });

  it('registers and retrieves typed replay rules and prevents duplicate registration', () => {
    const registry = createPendingChangesRegistry();
    const rule = makeTestRule('dev.noop');

    registry.register(rule);

    expect(registry.has('dev.noop')).toBe(true);
    expect(registry.get('dev.noop')).toBe(rule);
    expect(registry.require('dev.noop')).toBe(rule);
    expect(registry.listActions()).toEqual(['dev.noop']);

    expect(() => registry.register(rule)).toThrow(/already registered/i);
  });

  it('rejects rules missing written replay-rule metadata (ADR-0036)', () => {
    const registry = createPendingChangesRegistry();

    expect(() =>
      registry.register({
        action: '  ',
        description: 'desc',
        lateReplayPolicy: 'policy',
        conflictPolicy: 'conflict',
        execute: async () => ({ kind: 'succeeded' }),
      }),
    ).toThrow(/action/i);

    expect(() =>
      registry.register({
        action: 'dev.missing_docs',
        description: '',
        lateReplayPolicy: 'policy',
        conflictPolicy: 'conflict',
        execute: async () => ({ kind: 'succeeded' }),
      }),
    ).toThrow(/description/i);
  });

  it('registers test-only actions cleanly and supports unregistering them', () => {
    const registry = createPendingChangesRegistry();
    const unregister = registerTestOnlyAction(registry, makeTestRule('test.pref.patch'));

    expect(registry.has('test.pref.patch')).toBe(true);
    expect(registry.get('test.pref.patch')?.testOnly).toBe(true);

    unregister();
    expect(registry.has('test.pref.patch')).toBe(false);
  });
});

describe('classifyHttpReplayResponse', () => {
  it('classifies 2xx responses as succeeded', async () => {
    const response = new Response(JSON.stringify({ id: 'tsk_1', etag: '"v2"' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"v2"' },
    });

    const outcome = await classifyHttpReplayResponse(response);
    expect(outcome.kind).toBe('succeeded');
    if (outcome.kind === 'succeeded') {
      expect(outcome.etag).toBe('"v2"');
      expect(outcome.data).toEqual({ id: 'tsk_1', etag: '"v2"' });
    }
  });

  it('classifies 412 and 409 as conflict with RFC 9457 metadata', async () => {
    const resp412 = new Response(
      JSON.stringify({
        status: 412,
        title: 'Precondition Failed',
        detail: 'Task changed on another device',
        code: 'version_conflict',
        current_etag: '"v5"',
      }),
      { status: 412, headers: { 'Content-Type': 'application/problem+json' } },
    );

    const out412 = await classifyHttpReplayResponse(resp412);
    expect(out412).toMatchObject({
      kind: 'conflict',
      statusCode: 412,
      code: 'version_conflict',
      message: 'Task changed on another device',
      currentEtag: '"v5"',
    });

    const resp409 = new Response(
      JSON.stringify({
        status: 409,
        title: 'Conflict',
        detail: 'Already completed',
        code: 'invalid_state',
      }),
      { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
    );

    const out409 = await classifyHttpReplayResponse(resp409);
    expect(out409).toMatchObject({
      kind: 'conflict',
      statusCode: 409,
      code: 'invalid_state',
      message: 'Already completed',
    });
  });

  it('classifies 401 as unauthorized and 426 / app_too_old as app_too_old', async () => {
    const resp401 = new Response(JSON.stringify({ code: 'unauthenticated', detail: 'Expired' }), {
      status: 401,
      headers: { 'Content-Type': 'application/problem+json' },
    });
    expect(await classifyHttpReplayResponse(resp401)).toMatchObject({
      kind: 'unauthorized',
      statusCode: 401,
    });

    const resp426 = new Response(
      JSON.stringify({
        code: 'app_too_old',
        detail: 'Please update Outpost',
        min_mobile_protocol_revision: 3,
        server_version: '1.5.0',
      }),
      { status: 426, headers: { 'Content-Type': 'application/problem+json' } },
    );
    expect(await classifyHttpReplayResponse(resp426)).toEqual({
      kind: 'app_too_old',
      statusCode: 426,
      minMobileProtocolRevision: 3,
      serverVersion: '1.5.0',
    });
  });

  it('classifies auth.revoked as terminal_revoked, 5xx/408/429 as retryable, and 4xx as permanent_failed', async () => {
    const respRevoked = new Response(
      JSON.stringify({ code: 'auth.revoked', detail: 'Session revoked' }),
      { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
    );
    expect(await classifyHttpReplayResponse(respRevoked)).toMatchObject({
      kind: 'terminal_revoked',
      reason: 'auth_revoked',
    });

    const resp429 = new Response(JSON.stringify({ code: 'rate_limited', detail: 'Slow down' }), {
      status: 429,
      headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '12' },
    });
    expect(await classifyHttpReplayResponse(resp429)).toMatchObject({
      kind: 'retryable',
      statusCode: 429,
      retryAfterMs: 12_000,
    });

    const resp503 = new Response('Service Unavailable', { status: 503 });
    expect(await classifyHttpReplayResponse(resp503)).toMatchObject({
      kind: 'retryable',
      statusCode: 503,
    });

    const resp422 = new Response(
      JSON.stringify({ code: 'validation_failed', detail: 'Title cannot be empty' }),
      { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
    );
    expect(await classifyHttpReplayResponse(resp422)).toMatchObject({
      kind: 'permanent_failed',
      statusCode: 422,
      code: 'validation_failed',
      message: 'Title cannot be empty',
    });
  });
});
