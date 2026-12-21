import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { profileQuery } from '../api/queries';
import type { components } from '../api/schema';
import {
  ADMIN_MOBILE_PUSH_UPDATED_EVENT,
  parseAdminMobilePushUpdatedEvent,
  subscribeAdminMobilePushUpdated,
} from './events';
import { adminMobilePushKey } from './mobile-push-queries';
import {
  MobilePushSection,
  mobilePushStatusLabel,
  mobilePushStatusTone,
  PUSH_RELAY_TERMS_URL,
  validateContactEmail,
  type MobilePushSectionProps,
  type MobilePushState,
} from './mobile-push-section';

vi.mock('../account/step-up', () => ({
  useStepUp: () => async <T,>(fn: () => Promise<T>) => fn(),
}));

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value }: { value: string | number | Date }) => (
    <time dateTime={String(value)}>{String(value)}</time>
  ),
}));

function renderSection(props: MobilePushSectionProps, adminEmail?: string): string {
  const client = new QueryClient();
  if (adminEmail !== undefined) {
    const profile: components['schemas']['UserProfileResponse'] = {
      id: 'admin-1',
      username: 'maya',
      email: adminEmail,
      display_name: 'Maya Lin',
      is_admin: true,
      status: 'active',
      totp_enabled: false,
      workspace_id: 'ws-1',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    client.setQueryData(profileQuery.queryKey, profile);
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MobilePushSection {...props} />
    </QueryClientProvider>,
  );
}

const baseDisabled: MobilePushState = {
  status: 'disabled',
  managed_by_config: false,
  contact_email: '',
  relay_instance_id: null,
  using_custom_relay: false,
  last_heartbeat_at: null,
  notices: [],
};

describe('MobilePushSection helpers', () => {
  it('validates optional contact email properly', () => {
    expect(validateContactEmail('')).toBeNull();
    expect(validateContactEmail('   ')).toBeNull();
    expect(validateContactEmail('admin@example.com')).toBeNull();
    expect(validateContactEmail('not-an-email')).toContain('valid email');
    expect(validateContactEmail(`${'a'.repeat(245)}@example.com`)).toContain('254');
  });

  it('resolves status labels and tones for all four states', () => {
    expect(mobilePushStatusLabel({ status: 'disabled', managed_by_config: false })).toBe('Disabled');
    expect(mobilePushStatusTone({ status: 'disabled', managed_by_config: false })).toBe('neutral');

    expect(mobilePushStatusLabel({ status: 'enabled', managed_by_config: false })).toBe('Enabled');
    expect(mobilePushStatusTone({ status: 'enabled', managed_by_config: false })).toBe('ok');

    expect(mobilePushStatusLabel({ status: 'revoked', managed_by_config: false })).toBe('Revoked');
    expect(mobilePushStatusTone({ status: 'revoked', managed_by_config: false })).toBe('danger');

    expect(mobilePushStatusLabel({ status: 'enabled', managed_by_config: true })).toBe('Managed by config');
    expect(mobilePushStatusLabel({ status: 'revoked', managed_by_config: true })).toBe('Revoked');
  });
});

describe('MobilePushSection rendering', () => {
  it('renders Disabled state with pre-filled optional contact email, full verbatim privacy notice, terms link, and one-click Enable button', () => {
    const html = renderSection({ state: baseDisabled }, 'maya@example.com');

    expect(html).toContain('id="mobile-push"');
    expect(html).toContain('data-testid="admin-mobile-push-section"');
    expect(html).toContain('data-status="disabled"');
    expect(html).toContain('Mobile push notifications');
    expect(html).toContain('Disabled');
    expect(html).toContain('data-testid="mobile-push-contact-email-input"');
    expect(html).toContain('value="maya@example.com"');
    expect(html).toContain('data-testid="mobile-push-enable-button"');
    expect(html).toContain('Enable mobile push');
    expect(html).not.toContain('data-testid="mobile-push-switch"');
    expect(html).not.toContain('data-testid="mobile-push-prototype-preview"');

    // Privacy notice must list every stored field verbatim (including platform and app_id),
    // never-stored/logged items, and link to docs/push-relay-terms.md.
    expect(html).toContain('data-testid="mobile-push-privacy-notice"');
    expect(html).toContain('Opaque Instance ID');
    expect(html).toContain('Ed25519 public signing key');
    expect(html).toContain('Optional contact email');
    expect(html).toContain('Outpost version');
    expect(html).toContain('last-seen time');
    expect(html).toContain('aggregate counters');
    expect(html).toContain('<code>platform</code>');
    expect(html).toContain('<code>app_id</code>');
    expect(html).toContain('device public key');
    expect(html).toContain('Never stored or logged');
    expect(html).toContain('Notification content');
    expect(html).toContain('User identities');
    expect(html).toContain('Instance URLs');
    expect(html).toContain('Raw device push tokens');
    expect(html).toContain('Client IP addresses');
    expect(html).toContain(`href="${PUSH_RELAY_TERMS_URL}"`);
  });

  it('renders Enabled state with Disable switch, contact email summary, and plain-text operator notice banner', () => {
    const html = renderSection({
      state: {
        status: 'enabled',
        managed_by_config: false,
        contact_email: 'ops@example.com',
        relay_instance_id: 'rly_abc123',
        last_heartbeat_at: '2026-12-20T19:00:00.000Z',
        notices: [
          {
            id: 'n1',
            text: 'Maintenance window <script>alert(1)</script> Sunday 03:00 UTC.',
            published_at: '2026-12-19T12:00:00.000Z',
          },
        ],
      },
    });

    expect(html).toContain('data-status="enabled"');
    expect(html).toContain('Enabled');
    expect(html).toContain('data-testid="mobile-push-switch"');
    expect(html).toContain('checked=""');
    expect(html).not.toContain('data-testid="mobile-push-enable-button"');
    expect(html).toContain('ops@example.com');
    expect(html).toContain('data-testid="mobile-push-operator-notices"');
    // Plain-text notice escapes HTML safely.
    expect(html).toContain('Maintenance window &lt;script&gt;alert(1)&lt;/script&gt; Sunday 03:00 UTC.');
  });

  it('caps rendered operator notices to five items', () => {
    const notices = Array.from({ length: 7 }, (_, i) => ({
      id: `n-${i}`,
      text: `Notice number ${i + 1}`,
      published_at: '2026-12-19T12:00:00.000Z',
    }));
    const html = renderSection({
      state: {
        ...baseDisabled,
        status: 'enabled',
        relay_instance_id: 'rly_abc123',
        notices,
      },
    });

    expect(html).toContain('Notice number 1');
    expect(html).toContain('Notice number 5');
    expect(html).not.toContain('Notice number 6');
  });

  it('renders Revoked state with non-dismissible alert banner and no interactive toggle or enable button', () => {
    const html = renderSection({
      state: {
        status: 'revoked',
        managed_by_config: false,
        contact_email: 'ops@example.com',
        relay_instance_id: 'rly_abc123',
        revoked_at: '2026-12-20T18:00:00.000Z',
        revoked_reason: 'Abuse report verified.',
        notices: [],
      },
    });

    expect(html).toContain('data-status="revoked"');
    expect(html).toContain('Revoked');
    expect(html).toContain('data-testid="mobile-push-revoked-banner"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Abuse report verified.');
    expect(html).not.toContain('data-testid="mobile-push-switch"');
    expect(html).not.toContain('data-testid="mobile-push-enable-button"');

    // Generic relay wire message does not append a redundant "Reason:" suffix.
    const genericHtml = renderSection({
      state: {
        status: 'revoked',
        managed_by_config: false,
        contact_email: '',
        relay_instance_id: 'rly_abc123',
        revoked_at: '2026-12-20T18:00:00.000Z',
        revoked_reason: 'instance has been revoked',
        notices: [],
      },
    });
    expect(genericHtml).not.toContain('Reason:');
  });

  it('renders Managed by config state as read-only without enable button or switch', () => {
    const html = renderSection({
      state: {
        status: 'enabled',
        managed_by_config: true,
        contact_email: '',
        relay_instance_id: 'rly_cfg123',
        notices: [],
      },
    });

    expect(html).toContain('data-status="managed_by_config"');
    expect(html).toContain('Managed by config');
    expect(html).toContain('Not shared');
    expect(html).not.toContain('data-testid="mobile-push-switch"');
    expect(html).not.toContain('data-testid="mobile-push-enable-button"');
  });

  it('renders live cached AdminStatus via userID without any prototype preview control', () => {
    const client = new QueryClient();
    client.setQueryData(adminMobilePushKey('admin-1'), {
      status: 'enabled',
      managed_by_config: false,
      locked: false,
      contact_email: 'live-ops@example.com',
      contact_email_locked: false,
      relay_instance_id: 'rly_live123',
      using_custom_relay: true,
      last_heartbeat_at: '2026-12-20T19:00:00.000Z',
      notices: [],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MobilePushSection userID="admin-1" />
      </QueryClientProvider>,
    );

    expect(html).toContain('data-status="enabled"');
    expect(html).toContain('live-ops@example.com');
    expect(html).toContain('Custom relay configured');
    expect(html).toContain('data-testid="mobile-push-switch"');
    expect(html).not.toContain('data-testid="mobile-push-prototype-preview"');
  });

  it('locks the contact email field during enrollment when contact_email_locked is true', () => {
    const html = renderSection({
      state: {
        ...baseDisabled,
        contact_email: 'cfg-ops@example.com',
        contact_email_locked: true,
      },
    }, 'maya@example.com');

    expect(html).toContain('value="cfg-ops@example.com"');
    expect(html).not.toContain('value="maya@example.com"');
    expect(html).toContain('Managed by config');
    expect(html).toMatch(/disabled=""[^>]*data-testid="mobile-push-contact-email-input"|data-testid="mobile-push-contact-email-input"[^>]*disabled=""/);
  });

  it('includes the #mobile-push section anchor even while loading live state', () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MobilePushSection userID="admin-loading" />
      </QueryClientProvider>,
    );

    expect(html).toContain('id="mobile-push"');
    expect(html).toContain('data-testid="admin-mobile-push-section"');
  });
});

describe('Admin SSE mobile_push.updated parsing and subscription', () => {
  it('parses valid mobile_push.updated payloads and ignores malformed or unrelated frames', () => {
    expect(parseAdminMobilePushUpdatedEvent('not-json')).toBeNull();
    expect(parseAdminMobilePushUpdatedEvent(JSON.stringify({ status: 'bogus', notices: [] }))).toBeNull();
    expect(
      parseAdminMobilePushUpdatedEvent(JSON.stringify({ status: 'enabled', notices: [{ id: 123, text: 'bad', published_at: '' }] })),
    ).toBeNull();

    const valid = parseAdminMobilePushUpdatedEvent(JSON.stringify({
      status: 'revoked',
      managed_by_config: false,
      locked: false,
      contact_email: 'ops@example.com',
      contact_email_locked: false,
      using_custom_relay: false,
      revoked_at: '2026-12-20T18:00:00Z',
      revoked_reason: 'Rate limit abuse',
      notices: [],
    }));
    expect(valid).toMatchObject({
      status: 'revoked',
      revoked_reason: 'Rate limit abuse',
    });

    const received: unknown[] = [];
    let reconnectedCount = 0;
    const stop = subscribeAdminMobilePushUpdated(
      {
        onUpdated: (payload) => received.push(payload),
        onReconnected: () => { reconnectedCount++; },
      },
      async (conn) => {
        conn.onOpen();
        conn.onEvent({ event: 'job.updated', data: '{"ignored":true}' });
        conn.onEvent({
          event: ADMIN_MOBILE_PUSH_UPDATED_EVENT,
          data: JSON.stringify({
            status: 'enabled',
            managed_by_config: false,
            locked: false,
            contact_email: '',
            contact_email_locked: false,
            using_custom_relay: false,
            notices: [{ id: 'n1', text: 'Planned maintenance', published_at: '2026-12-20T00:00:00Z' }],
          }),
        });
        conn.onEvent({ event: ADMIN_MOBILE_PUSH_UPDATED_EVENT, data: 'not-valid-json' });
        await new Promise<void>((resolve) => {
          conn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    );

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ status: 'enabled', notices: [{ id: 'n1', text: 'Planned maintenance' }] });
    expect(reconnectedCount).toBe(0);
    stop();
  });
});
