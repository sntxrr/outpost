import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { formatOptionalExternalCallsError, General } from './general';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className }: { to: string; children: React.ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

vi.mock('../account/step-up', () => ({
  useStepUp: () => async <T,>(fn: () => Promise<T>) => fn(),
}));

type GeneralSetting = components['schemas']['GeneralSetting'];

function makeSetting(key: string, value: unknown, opts: Partial<GeneralSetting> = {}): GeneralSetting {
  return {
    key,
    value,
    source: 'default',
    locked: false,
    managed_by_config: false,
    restart_required: false,
    ...opts,
  };
}

function renderGeneral(settings: GeneralSetting[]): string {
  const client = new QueryClient();
  client.setQueryData(['admin', 'general', 'admin-1'], { settings });
  client.setQueryData(['admin', 'mobile-push', 'admin-1'], {
    status: 'disabled',
    managed_by_config: false,
    locked: false,
    contact_email: '',
    contact_email_locked: false,
    using_custom_relay: false,
    notices: [],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <General userID="admin-1" />
    </QueryClientProvider>,
  );
}

describe('Admin General Privacy & optional external calls', () => {
  it('renders external lookups switch and enabled one-click Disable optional external calls action when any optional call is on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', true),
      makeSetting('mail.dkim_dns_verification', true),
      makeSetting('web_push.enabled', true),
    ]);

    expect(html).toContain('data-testid="admin-general-privacy"');
    expect(html).toContain('data-testid="admin-general-notifications"');
    expect(html).toContain('data-testid="admin-mobile-push-section"');
    expect(html).toContain('data-testid="external-lookups-enabled-row"');
    expect(html).toContain('data-testid="external-lookups-switch"');
    expect(html).toContain('data-testid="disable-optional-external-calls-row"');
    expect(html).toContain('data-testid="disable-optional-external-calls-button"');
    expect(html).toContain('Disable optional external calls');
    expect(html).toContain('Web Push, and mobile push together.');
    expect(html).not.toMatch(/data-testid="disable-optional-external-calls-button"[^>]*disabled/);
  });

  it('enables the one-click action when only mobile_push.enabled is on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', false),
      makeSetting('mail.dkim_dns_verification', false),
      makeSetting('web_push.enabled', false),
      makeSetting('mobile_push.enabled', true),
    ]);

    expect(html).toContain('Turns off optional external lookups, DKIM DNS checks, Web Push, and mobile push together.');
    expect(html).not.toMatch(/data-testid="disable-optional-external-calls-button"[^>]*disabled/);
  });

  it('disables the one-click action when all optional external calls are already off', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', false),
      makeSetting('mail.dkim_dns_verification', false),
      makeSetting('web_push.enabled', false),
      makeSetting('mobile_push.enabled', false),
    ]);

    expect(html).toContain('All optional external calls are off.');
    expect(html).toMatch(/disabled=""[^>]*data-testid="disable-optional-external-calls-button"|data-testid="disable-optional-external-calls-button"[^>]*disabled=""/);
  });

  it('names config-locked settings up front and disables the one-click action when an optional call is locked on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', true, { locked: true, managed_by_config: true }),
      makeSetting('mail.dkim_dns_verification', true),
      makeSetting('web_push.enabled', true),
      makeSetting('mobile_push.enabled', true, { locked: true, managed_by_config: true }),
    ]);

    expect(html).toContain('Managed by config');
    expect(html).not.toContain('data-testid="external-lookups-switch"');
    expect(html).toContain('Locked on by server config: Optional external lookups, Mobile push notifications.');
    expect(html).toMatch(/disabled=""[^>]*data-testid="disable-optional-external-calls-button"|data-testid="disable-optional-external-calls-button"[^>]*disabled=""/);
  });

  it('formats 409 managed_by_config into a plain-English explanation naming the setting when present', () => {
    const specificErr = new APIError(409, 'managed_by_config', 'setting is managed by config: external_lookups.enabled', undefined, {
      code: 'managed_by_config',
      detail: 'setting is managed by config: external_lookups.enabled',
    });
    const specificMsg = formatOptionalExternalCallsError(specificErr);
    expect(specificMsg).toContain('Optional external lookups');
    expect(specificMsg).toContain('managed by config');
    expect(specificMsg).toContain('config file or environment');

    const mobilePushErr = new APIError(409, 'managed_by_config', 'setting is managed by config: mobile_push.enabled', undefined, {
      code: 'managed_by_config',
      detail: 'setting is managed by config: mobile_push.enabled',
    });
    const mobilePushMsg = formatOptionalExternalCallsError(mobilePushErr);
    expect(mobilePushMsg).toContain('Mobile push notifications');
    expect(mobilePushMsg).toContain('managed by config');

    const genericErr = new APIError(409, 'managed_by_config', 'setting is managed by config');
    const genericMsg = formatOptionalExternalCallsError(genericErr);
    expect(genericMsg).toContain('managed by config');
    expect(genericMsg).toContain('config file or environment');
  });
});
