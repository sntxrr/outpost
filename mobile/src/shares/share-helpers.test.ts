import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  availableShareExpiryChoices,
  generateSharePassword,
  resolveShareExpiry,
  shareExpiryChoiceLabel,
  validateSharePassword,
} from './share-expiry';
import { getCachedActiveShareCount, shareLinksQueryKeys, type ShareLink } from './share-links';
import { checkTrashImpact, formatTrashImpactWarning } from './trash-impact';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

describe('share expiry', () => {
  it('offers only presets within the Admin cap and names the longest allowed', () => {
    expect(availableShareExpiryChoices(0)).toEqual(['longest', '1h', '24h', '7d', '30d', 'custom']);
    expect(availableShareExpiryChoices(48)).toEqual(['longest', '1h', '24h', 'custom']);
    expect(shareExpiryChoiceLabel('longest', 0)).toBe('Never expires');
    expect(shareExpiryChoiceLabel('longest', 168)).toBe('Longest allowed (7 days)');
  });

  it('sends no expiry for "longest" so the server applies its own cap', () => {
    expect(resolveShareExpiry('longest', { maxHours: 24, nowMs: NOW })).toEqual({ ok: true, expiresAt: null });
    expect(resolveShareExpiry('24h', { maxHours: 0, nowMs: NOW })).toEqual({
      ok: true,
      expiresAt: '2026-12-21T12:00:00.000Z',
    });
  });

  it('reads a custom time in the given zone and rejects past or over-the-cap times', () => {
    expect(
      resolveShareExpiry('custom', {
        maxHours: 0,
        nowMs: NOW,
        timeZone: 'America/New_York',
        custom: { date: '2026-12-21', time: '09:30' },
      }),
    ).toEqual({ ok: true, expiresAt: '2026-12-21T14:30:00.000Z' });

    expect(
      resolveShareExpiry('custom', { maxHours: 0, nowMs: NOW, timeZone: 'UTC', custom: { date: '2026-12-19', time: '09:00' } }),
    ).toEqual({ ok: false, error: 'Choose an expiration date and time in the future.' });

    const overCap = resolveShareExpiry('custom', {
      maxHours: 24,
      nowMs: NOW,
      timeZone: 'UTC',
      custom: { date: '2026-12-25', time: '09:00' },
    });
    expect(overCap).toEqual({
      ok: false,
      error: 'Links on this server expire within 24 hours. Choose an earlier time.',
    });
    expect(resolveShareExpiry('custom', { maxHours: 0, nowMs: NOW, custom: null })).toMatchObject({ ok: false });
  });

  it('generates a 32-character password that passes validation, and rejects short ones', () => {
    const password = generateSharePassword();
    expect(password).toMatch(/^[0-9a-f]{32}$/);
    expect(generateSharePassword()).not.toBe(password);
    expect(validateSharePassword(password)).toBeNull();
    expect(validateSharePassword('short')).toBe('Use at least 8 characters.');
  });
});

function link(overrides: Partial<ShareLink>): ShareLink {
  return {
    id: 'shr_1',
    item_id: 'itm_note',
    label: '',
    status: 'active',
    can_copy: true,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    download_count: 0,
    view_count: 0,
    password_protected: false,
    permission: 'read',
    ...overrides,
  } as ShareLink;
}

describe('getCachedActiveShareCount', () => {
  it('counts only active links from the item list, else from the Workspace list, else null', () => {
    const client = new QueryClient();
    expect(getCachedActiveShareCount(client, 'itm_note')).toBeNull();

    client.setQueryData(shareLinksQueryKeys.list(null, 'current'), {
      pages: [
        {
          items: [link({ id: 'a' }), link({ id: 'b', item_id: 'itm_other' }), link({ id: 'c', status: 'paused' })],
          has_more: false,
          next_cursor: null,
        },
      ],
      pageParams: [null],
    });
    expect(getCachedActiveShareCount(client, 'itm_note')).toBe(1);

    client.setQueryData(shareLinksQueryKeys.list('itm_note', 'current'), {
      pages: [{ items: [], has_more: false, next_cursor: null }],
      pageParams: [null],
    });
    expect(getCachedActiveShareCount(client, 'itm_note')).toBe(0);
  });
});

function impactApi(respond: () => Promise<{ status: number; data?: unknown; error?: unknown }>) {
  const POST = jest.fn(async () => {
    const r = await respond();
    return { response: new Response(null, { status: r.status }), data: r.data, error: r.error };
  });
  return { client: { POST } as unknown as OutpostApiClient, POST };
}

describe('checkTrashImpact', () => {
  it('warns with the server count, and clears when nothing is shared', async () => {
    const shared = impactApi(async () => ({ status: 200, data: { active_share_count: 2, affected_item_count: 1 } }));
    const check = await checkTrashImpact({ apiClient: shared.client, itemIds: ['itm_note'] });
    expect(check).toEqual({ kind: 'warn', source: 'server', activeShareCount: 2, affectedItemCount: 1 });
    expect(shared.POST).toHaveBeenCalledWith('/api/v1/drive/trash/impact', {
      signal: undefined,
      body: { item_ids: ['itm_note'] },
    });
    expect(formatTrashImpactWarning(check, 'Trip plan')?.message).toBe(
      'Moving “Trip plan” to Trash permanently revokes 2 active Share Links across 1 item. Anyone with the link loses access. Restoring from Trash keeps it private.',
    );

    const none = impactApi(async () => ({ status: 200, data: { active_share_count: 0, affected_item_count: 0 } }));
    expect(await checkTrashImpact({ apiClient: none.client, itemIds: ['itm_note'] })).toEqual({ kind: 'clear' });
  });

  it('falls back to the cached count when offline', async () => {
    const offline = impactApi(async () => {
      throw new TypeError('Network request failed');
    });
    const cached = await checkTrashImpact({ apiClient: offline.client, itemIds: ['itm_note'], cachedActiveShareCount: 1 });
    expect(cached).toEqual({ kind: 'warn', source: 'cached', activeShareCount: 1, affectedItemCount: null });
    expect(formatTrashImpactWarning(cached, 'Trip plan')?.title).toBe('Move to Trash and revoke Share Links?');

    expect(await checkTrashImpact({ apiClient: null, itemIds: ['itm_note'], cachedActiveShareCount: 0 })).toEqual({
      kind: 'clear',
    });
  });

  it('passes a cancelled check through instead of treating it as offline', async () => {
    const controller = new AbortController();
    const aborting = impactApi(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(
      checkTrashImpact({
        apiClient: aborting.client,
        itemIds: ['itm_note'],
        cachedActiveShareCount: 1,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('warns without a count when the server check fails, and reports gone items', async () => {
    const broken = impactApi(async () => ({ status: 503, error: { detail: 'down' } }));
    const check = await checkTrashImpact({ apiClient: broken.client, itemIds: ['itm_note'] });
    expect(check).toEqual({ kind: 'warn', source: 'unverified', activeShareCount: null, affectedItemCount: null });
    expect(formatTrashImpactWarning(check, '')?.message).toContain('Couldn’t check Share Links for “this item”');

    const gone = impactApi(async () => ({ status: 404, error: { detail: 'Item not found.' } }));
    expect(await checkTrashImpact({ apiClient: gone.client, itemIds: ['itm_gone'] })).toEqual({
      kind: 'gone',
      message: 'Item not found.',
    });
    expect(formatTrashImpactWarning({ kind: 'clear' }, 'x')).toBeNull();
  });
});
