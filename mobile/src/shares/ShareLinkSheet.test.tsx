import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert, Keyboard } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '@/theme';

import { ShareLinkSheet, type ShareLinkSheetActions } from './ShareLinkSheet';
import type { ShareLink } from './share-links';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

function shareLink(overrides: Partial<ShareLink> = {}): ShareLink {
  return {
    id: 'shr_1',
    item_id: 'itm_plan',
    item_name: 'Trip plan.md',
    label: 'Design review',
    status: 'active',
    can_copy: true,
    can_reveal_password: true,
    url: 'https://outpost.example.test/s/abc',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    download_count: 0,
    view_count: 0,
    password_protected: true,
    permission: 'read',
    ...overrides,
  } as ShareLink;
}

interface FakeServer {
  readonly client: OutpostApiClient;
  readonly calls: { method: string; path: string; body?: unknown; params?: unknown }[];
  links: ShareLink[];
}

function fakeServer(
  options: { links?: ShareLink[]; shareLinksEnabled?: boolean; maxHours?: number; pageSize?: number } = {},
): FakeServer {
  const server: FakeServer = {
    calls: [],
    links: options.links ?? [],
    client: null as unknown as OutpostApiClient,
  };
  const ok = (data: unknown, status = 200) => ({ response: new Response(null, { status }), data });
  (server as { client: OutpostApiClient }).client = {
    GET: jest.fn(async (path: string, init?: { params?: unknown }) => {
      server.calls.push({ method: 'GET', path, params: init?.params });
      if (path === '/api/v1/me/capabilities') {
        return ok({
          capabilities: [],
          features: { share_links: options.shareLinksEnabled ?? true },
          limits: { share_max_lifetime_hours: options.maxHours ?? 0 },
          drive: {},
        });
      }
      if (path === '/api/v1/shares') {
        const pageSize = options.pageSize ?? server.links.length;
        const cursor = (init?.params as { query?: { cursor?: string } } | undefined)?.query?.cursor;
        const start = cursor ? Number(cursor) : 0;
        const end = start + pageSize;
        const hasMore = end < server.links.length;
        return ok({ items: server.links.slice(start, end), has_more: hasMore, next_cursor: hasMore ? String(end) : null });
      }
      return { response: new Response(null, { status: 404 }), data: undefined };
    }),
    POST: jest.fn(async (path: string, init: { body: Record<string, unknown> }) => {
      server.calls.push({ method: 'POST', path, body: init.body });
      const created = shareLink({
        id: 'shr_new',
        label: (init.body.label as string) ?? '',
        password_protected: Boolean(init.body.password),
        url: 'https://outpost.example.test/s/new',
      });
      server.links = [...server.links, created];
      return ok(created, 201);
    }),
    PATCH: jest.fn(async (path: string, init: { params: { path: { id: string } }; body: Record<string, unknown> }) => {
      server.calls.push({ method: 'PATCH', path, body: init.body, params: init.params });
      const current = server.links.find((l) => l.id === init.params.path.id)!;
      const updated = {
        ...current,
        ...(typeof init.body.label === 'string' ? { label: init.body.label } : {}),
        password_protected: init.body.clear_password ? false : init.body.password ? true : current.password_protected,
      };
      server.links = server.links.map((l) => (l.id === updated.id ? updated : l));
      return ok(updated);
    }),
    DELETE: jest.fn(async (path: string, init: { params: { path: { id: string } } }) => {
      server.calls.push({ method: 'DELETE', path, params: init.params });
      server.links = server.links.filter((l) => l.id !== init.params.path.id);
      return { response: new Response(null, { status: 204 }), data: undefined };
    }),
  } as unknown as OutpostApiClient;
  return server;
}

function fakeActions(confirmAnswer = true) {
  const log: string[] = [];
  const actions: ShareLinkSheetActions = {
    copyText: jest.fn(async (text: string) => {
      log.push(`copy:${text}`);
    }),
    shareUrl: jest.fn(async (url: string) => {
      log.push(`share:${url}`);
    }),
    confirm: jest.fn(async () => confirmAnswer),
  };
  return { actions, log };
}

async function renderSheet(
  server: FakeServer,
  actions?: ShareLinkSheetActions,
  target: { id: string; name: string; inTrash?: boolean } = { id: 'itm_plan', name: 'Trip plan.md' },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  return render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <ThemeProvider initialMode="light">
        <QueryClientProvider client={client}>
          <ShareLinkSheet visible onDismiss={jest.fn()} target={target} apiClient={server.client} actions={actions} />
        </QueryClientProvider>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('ShareLinkSheet', () => {
  it('creates a password-protected link, shows the password once, then copies and shares the link', async () => {
    const server = fakeServer();
    const { actions, log } = fakeActions();
    await renderSheet(server, actions);

    await screen.findByTestId('share-link-sheet-empty');
    await fireEvent.press(screen.getByTestId('share-link-sheet-new'));
    await fireEvent.changeText(screen.getByTestId('share-link-sheet-label'), '  Design review  ');
    await fireEvent.press(screen.getByTestId('share-link-sheet-expiry-7d'));
    await fireEvent(screen.getByTestId('share-link-sheet-password-toggle'), 'valueChange', true);
    await fireEvent.press(screen.getByTestId('share-link-sheet-generate'));
    const generated = screen.getByTestId('share-link-sheet-password').props.value as string;
    expect(generated).toMatch(/^[0-9a-f]{32}$/);

    await fireEvent.press(screen.getByTestId('share-link-sheet-submit'));

    await screen.findByTestId('share-link-sheet-password-once');
    const post = server.calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/api/v1/shares');
    expect(post?.body).toMatchObject({ item_id: 'itm_plan', label: 'Design review', password: generated });
    expect(typeof (post?.body as { expires_at?: unknown }).expires_at).toBe('string');
    expect(screen.getByTestId('share-link-sheet-password-value')).toHaveTextContent(generated);

    await fireEvent.press(screen.getByTestId('share-link-sheet-copy-password'));
    await fireEvent.press(screen.getByTestId('share-link-sheet-copy-and-share'));
    await waitFor(() =>
      expect(log).toEqual([
        `copy:${generated}`,
        'copy:https://outpost.example.test/s/new',
        'share:https://outpost.example.test/s/new',
      ]),
    );

    // Leaving the "Link ready" view drops the password for good.
    await fireEvent.press(screen.getByTestId('share-link-sheet-done'));
    expect(screen.queryByText(generated)).toBeNull();
  });

  it('loads further pages of Share Links on request', async () => {
    const links = ['shr_a', 'shr_b', 'shr_c'].map((id) => shareLink({ id, label: `Link ${id}` }));
    const server = fakeServer({ links, pageSize: 2 });
    await renderSheet(server, fakeActions().actions);

    await screen.findByTestId('share-link-sheet-row-shr_b');
    expect(screen.queryByTestId('share-link-sheet-row-shr_c')).toBeNull();
    await fireEvent.press(screen.getByTestId('share-link-sheet-load-more'));
    await screen.findByTestId('share-link-sheet-row-shr_c');
    expect(screen.queryByTestId('share-link-sheet-load-more')).toBeNull();
  });

  it('rejects a short password without calling the server', async () => {
    const server = fakeServer();
    await renderSheet(server, fakeActions().actions);
    await screen.findByTestId('share-link-sheet-empty');
    await fireEvent.press(screen.getByTestId('share-link-sheet-new'));
    await fireEvent(screen.getByTestId('share-link-sheet-password-toggle'), 'valueChange', true);
    await fireEvent.changeText(screen.getByTestId('share-link-sheet-password'), 'short');
    await fireEvent.press(screen.getByTestId('share-link-sheet-submit'));
    expect(screen.getByTestId('share-link-sheet-error')).toHaveTextContent('Use at least 8 characters.');
    expect(server.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('manages an existing link without ever offering to reveal its password', async () => {
    const server = fakeServer({ links: [shareLink()] });
    const { actions, log } = fakeActions(true);
    await renderSheet(server, actions);

    await screen.findByTestId('share-link-sheet-row-shr_1');
    expect(screen.queryByText(/reveal/i)).toBeNull();
    expect(screen.getByText(/Password protected/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('share-link-sheet-copy-shr_1'));
    await fireEvent.press(screen.getByTestId('share-link-sheet-share-shr_1'));
    await waitFor(() =>
      expect(log).toEqual(['copy:https://outpost.example.test/s/abc', 'share:https://outpost.example.test/s/abc']),
    );

    // Change password: a new one is shown once after saving.
    await fireEvent.press(screen.getByTestId('share-link-sheet-password-shr_1'));
    await fireEvent.changeText(screen.getByTestId('share-link-sheet-new-password'), 'correct horse battery');
    await fireEvent.press(screen.getByTestId('share-link-sheet-submit-password'));
    await screen.findByTestId('share-link-sheet-password-once');
    expect(server.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ password: 'correct horse battery' });
    await fireEvent.press(screen.getByTestId('share-link-sheet-done'));

    // Remove password after confirming.
    await fireEvent.press(await screen.findByTestId('share-link-sheet-remove-password-shr_1'));
    await waitFor(() =>
      expect(server.calls.filter((c) => c.method === 'PATCH').at(-1)?.body).toEqual({ clear_password: true }),
    );

    // Edit the label.
    await fireEvent.press(await screen.findByTestId('share-link-sheet-edit-shr_1'));
    await fireEvent.changeText(screen.getByTestId('share-link-sheet-label'), 'Client preview');
    await fireEvent.press(screen.getByTestId('share-link-sheet-submit'));
    await waitFor(() =>
      expect(server.calls.filter((c) => c.method === 'PATCH').at(-1)?.body).toEqual({ label: 'Client preview' }),
    );

    // Revoke after confirming.
    await fireEvent.press(await screen.findByTestId('share-link-sheet-revoke-shr_1'));
    await waitFor(() => expect(server.calls.some((c) => c.method === 'DELETE')).toBe(true));
    await screen.findByTestId('share-link-sheet-empty');
  });

  it('does nothing when the User cancels Revoke', async () => {
    const server = fakeServer({ links: [shareLink()] });
    const { actions } = fakeActions(false);
    await renderSheet(server, actions);
    await fireEvent.press(await screen.findByTestId('share-link-sheet-revoke-shr_1'));
    await waitFor(() => expect(actions.confirm).toHaveBeenCalledTimes(1));
    expect(server.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('only offers expiry presets within the server limit', async () => {
    const server = fakeServer({ maxHours: 24 });
    await renderSheet(server, fakeActions().actions);
    await screen.findByTestId('share-link-sheet-empty');
    await fireEvent.press(screen.getByTestId('share-link-sheet-new'));
    await waitFor(() => expect(screen.getByText('Longest allowed (24 hours)')).toBeTruthy());
    expect(screen.queryByTestId('share-link-sheet-expiry-7d')).toBeNull();
    expect(screen.getByTestId('share-link-sheet-expiry-24h')).toBeTruthy();
  });

  it('stays hidden for items in Trash and when the Admin turned Share Links off', async () => {
    const trashed = fakeServer();
    await renderSheet(trashed, fakeActions().actions, { id: 'itm_plan', name: 'Trip plan.md', inTrash: true });
    expect(screen.queryByTestId('share-link-sheet')).toBeNull();
    expect(trashed.calls.some((c) => c.path === '/api/v1/shares')).toBe(false);
    await screen.unmount();

    const disabled = fakeServer({ shareLinksEnabled: false });
    await renderSheet(disabled, fakeActions().actions);
    await waitFor(() => expect(disabled.calls.some((c) => c.path === '/api/v1/me/capabilities')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('share-link-sheet')).toBeNull());
    await screen.unmount();
  });

  it('uses shared ConfirmSheet (never Alert.alert) for Remove password and Revoke, with explicit sheet height detents', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const keyboardDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
    try {
      const server = fakeServer({ links: [shareLink()] });
      // Omit `actions` so default behavior runs (in-sheet ConfirmSheet, never Alert.alert).
      const view = await renderSheet(server);

      await screen.findByTestId('share-link-sheet-row-shr_1');
      // Sheet surface has explicit height driven by SwipeDismissSheet detents.
      const sheetSurface = screen.getByTestId('share-link-sheet-sheet');
      const flattened = Object.assign(
        {},
        ...(Array.isArray(sheetSurface.props.style)
          ? sheetSurface.props.style.flat().filter(Boolean)
          : [sheetSurface.props.style]),
      ) as Record<string, unknown>;
      expect(typeof flattened.height).toBe('number');
      expect(Number(flattened.height)).toBeGreaterThan(0);

      // Remove password -> dismisses keyboard, opens inline ConfirmSheet without double bottom safe-area inset, never Alert.alert.
      await fireEvent.press(screen.getByTestId('share-link-sheet-remove-password-shr_1'));
      expect(await screen.findByTestId('share-link-sheet-confirm')).toBeTruthy();
      expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
      const confirmSurface = screen.getByTestId('share-link-sheet-confirm-sheet');
      const confirmStyle = Object.assign(
        {},
        ...(Array.isArray(confirmSurface.props.style)
          ? confirmSurface.props.style.flat().filter(Boolean)
          : [confirmSurface.props.style]),
      ) as Record<string, unknown>;
      // Outer ShareLinkSheet already applied METRICS.insets.bottom (34); inner ConfirmSheet must not double-pad it.
      expect(Number(confirmStyle.paddingBottom)).toBeLessThan(METRICS.insets.bottom);
      expect(screen.getByText('Remove password?')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('share-link-sheet-confirm-cancel'));
      await waitFor(() => expect(screen.queryByTestId('share-link-sheet-confirm')).toBeNull());
      expect(server.calls.some((c) => c.method === 'PATCH')).toBe(false);

      // Remove password -> ConfirmSheet -> Confirm clears password.
      await fireEvent.press(screen.getByTestId('share-link-sheet-remove-password-shr_1'));
      await fireEvent.press(await screen.findByTestId('share-link-sheet-confirm-confirm'));
      await waitFor(() =>
        expect(server.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ clear_password: true }),
      );
      expect(alertSpy).not.toHaveBeenCalled();

      // Revoke -> ConfirmSheet -> Confirm deletes share link.
      await fireEvent.press(await screen.findByTestId('share-link-sheet-revoke-shr_1'));
      expect(await screen.findByTestId('share-link-sheet-confirm')).toBeTruthy();
      expect(screen.getByText('Revoke Share Link?')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('share-link-sheet-confirm-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.method === 'DELETE')).toBe(true));
      await screen.findByTestId('share-link-sheet-empty');
      expect(alertSpy).not.toHaveBeenCalled();

      await view.unmount();
    } finally {
      keyboardDismissSpy.mockRestore();
      alertSpy.mockRestore();
    }
  });
});
