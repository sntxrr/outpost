import type { OutpostApiClient } from '@outpost/api-client';

import {
  fetchMeCapabilities,
  isMobilePushEnabled,
  type InstanceFeatures,
  type MeCapabilities,
} from './me-capabilities';

function makeFeatures(overrides: Partial<InstanceFeatures> = {}): InstanceFeatures {
  return {
    app_passwords: true,
    calendar: true,
    calendar_subscriptions: true,
    contacts: true,
    dav: true,
    drive: true,
    drive_write: true,
    external_lookups: true,
    mail: true,
    previews: true,
    share_links: true,
    soft_quota: true,
    uploads: true,
    web_push: true,
    ...overrides,
  };
}

function makeCapabilitiesPayload(overrides: Partial<MeCapabilities> = {}): MeCapabilities {
  return {
    capabilities: ['mobile_oauth', 'mobile_push'],
    mobile_protocol_revision: 1,
    min_mobile_protocol_revision: 1,
    warn_mobile_protocol_revision: 1,
    features: makeFeatures({ mobile_push: true }),
    limits: {
      max_attachment_bytes: 25 * 1024 * 1024,
      max_upload_bytes: 100 * 1024 * 1024,
      share_max_lifetime_hours: 168,
    },
    ...overrides,
  } as MeCapabilities;
}

describe('me-capabilities', () => {
  it('exposes features.mobile_push from GET /api/v1/me/capabilities and treats absent or false as disabled', async () => {
    const enabledPayload = makeCapabilitiesPayload({
      features: makeFeatures({ mobile_push: true }),
    });
    const fakeClient = {
      GET: jest.fn().mockResolvedValue({
        response: new Response(null, { status: 200 }),
        data: enabledPayload,
      }),
    } as unknown as OutpostApiClient;

    const loaded = await fetchMeCapabilities(fakeClient);
    expect(loaded.features.mobile_push).toBe(true);
    expect(isMobilePushEnabled(loaded)).toBe(true);

    const disabled = makeCapabilitiesPayload({
      features: makeFeatures({ mobile_push: false }),
    });
    expect(isMobilePushEnabled(disabled)).toBe(false);

    const olderServer = makeCapabilitiesPayload({
      capabilities: ['mobile_oauth'],
      features: makeFeatures(),
    });
    expect(olderServer.features.mobile_push).toBeUndefined();
    expect(isMobilePushEnabled(olderServer)).toBe(false);
    expect(isMobilePushEnabled(null)).toBe(false);
    expect(isMobilePushEnabled(undefined)).toBe(false);
  });
});
