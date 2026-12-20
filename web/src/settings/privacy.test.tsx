import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { capabilitiesQuery, preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { formatContactFieldValue } from '../contacts/contact-card';
import { PrivacySettings } from './privacy';

function renderPrivacy({
  userEnabled = true,
  instanceAllowed = true,
}: {
  userEnabled?: boolean;
  instanceAllowed?: boolean;
}): string {
  const client = new QueryClient();
  client.setQueryData(preferencesQuery('user-1').queryKey, {
    etag: '"prefs-1"',
    external_lookups_enabled: userEnabled,
  } as components['schemas']['Preferences']);
  client.setQueryData(capabilitiesQuery('user-1').queryKey, {
    capabilities: ['external_lookups_preference'],
    features: {
      external_lookups: instanceAllowed,
      mail: true,
      web_push: true,
      share_links: true,
      ai: false,
      drive_write: true,
      calendar_subscriptions: true,
      soft_quota: false,
    },
  } as unknown as components['schemas']['CapabilityOutputBody']);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PrivacySettings userID="user-1" />
    </QueryClientProvider>,
  );
}

describe('PrivacySettings', () => {
  it('renders Allow optional external lookups checked by default when allowed', () => {
    const html = renderPrivacy({ userEnabled: true, instanceAllowed: true });
    expect(html).toContain('data-testid="privacy-settings"');
    expect(html).toContain('id="external-lookups"');
    expect(html).toContain('Allow optional external lookups');
    expect(html).toContain('role="switch"');
    expect(html).toContain('checked=""');
    expect(html).not.toContain('Disabled by your Admin');
  });

  it('renders unchecked when the user turns external_lookups_enabled off', () => {
    const html = renderPrivacy({ userEnabled: false, instanceAllowed: true });
    expect(html).toContain('Allow optional external lookups');
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('disabled=""');
  });

  it('shows Admin-disabled state clearly when features.external_lookups is false', () => {
    const html = renderPrivacy({ userEnabled: true, instanceAllowed: false });
    expect(html).toContain('data-admin-disabled="true"');
    expect(html).toContain('Disabled by your Admin');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('checked=""');
  });

  it('gates Contact address OpenStreetMap links on externalLookupsAllowed', () => {
    const addressDetail = {
      kind: 'ADR',
      line: 1,
      label: 'Home',
      value: '',
      address: { street: '123 Main St', city: 'Portland', region: 'OR', postal: '97201', country: 'USA' },
    } as components['schemas']['Detail'];

    const enabledMarkup = renderToStaticMarkup(<>{formatContactFieldValue(addressDetail, 'Dana', undefined, true).node}</>);
    expect(enabledMarkup).toContain('https://www.openstreetmap.org/search?query=');

    const disabledMarkup = renderToStaticMarkup(<>{formatContactFieldValue(addressDetail, 'Dana', undefined, false).node}</>);
    expect(disabledMarkup).not.toContain('openstreetmap.org');
    expect(disabledMarkup).toContain('123 Main St');
  });
});
