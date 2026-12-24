import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthCredentialRecord, TerminalWipeEvent } from '../core/contracts';
import {
  CAPABILITY_MIN_SERVER_VERSION,
  MOBILE_CAPABILITIES,
  createCapabilityGate,
  formatCapabilityGateMessage,
  getCapabilityMinServerVersion,
  hasAllCapabilities,
  hasAnyCapability,
  hasCapability,
  mergeCapabilities,
  supportsUnifiedContacts,
} from './capabilities';
import {
  DEFAULT_APP_PROTOCOL_POLICY,
  DEFAULT_MIN_REQUIRED_SERVER_VERSION,
  applyProtocolCompatibilityToStore,
  evaluateProtocolCompatibility,
  resolveCompatibilityNotice,
  type AppProtocolPolicy,
  type ServerProtocolInfo,
} from './compatibility';
import { createAuthStore } from './store';

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');

function makeRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.com',
    clientId: 'outpost-mobile',
    familyId: 'oaf_01COMPAT',
    refreshToken: 'rt_compat',
    accessToken: 'at_compat',
    accessExpiresAt: new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

describe('protocol-revision compatibility (ADR-0037)', () => {
  const policy: AppProtocolPolicy = {
    protocolRevision: 4,
    minServerProtocolRevision: 2,
    warnServerProtocolRevision: 3,
    minRequiredServerVersion: '1.2.0',
  };

  it.each<{
    name: string;
    server: ServerProtocolInfo;
    expectedStatus: string;
    expectedBlocked: boolean;
    expectedWarnApp: boolean;
    expectedWarnServer: boolean;
  }>([
    {
      name: 'proceeds cleanly when app and server revisions are well within both windows',
      server: {
        mobileProtocolRevision: 4,
        minMobileProtocolRevision: 2,
        warnMobileProtocolRevision: 3,
        serverVersion: '1.4.0',
      },
      expectedStatus: 'compatible',
      expectedBlocked: false,
      expectedWarnApp: false,
      expectedWarnServer: false,
    },
    {
      name: 'proceeds cleanly at exact minimum boundaries when no warn threshold applies',
      server: {
        mobileProtocolRevision: 3,
        minMobileProtocolRevision: 4,
        warnMobileProtocolRevision: 4,
        serverVersion: '1.3.0',
      },
      expectedStatus: 'compatible',
      expectedBlocked: false,
      expectedWarnApp: false,
      expectedWarnServer: false,
    },
    {
      name: 'warns User to update soon when app revision is below server warn_mobile_protocol_revision',
      server: {
        mobileProtocolRevision: 6,
        minMobileProtocolRevision: 4,
        warnMobileProtocolRevision: 5,
        serverVersion: '1.6.0',
      },
      expectedStatus: 'warn_app_update_soon',
      expectedBlocked: false,
      expectedWarnApp: true,
      expectedWarnServer: false,
    },
    {
      name: 'flags Admin server update-soon warning when server revision is below app warnServerProtocolRevision',
      server: {
        mobileProtocolRevision: 2,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 2,
        serverVersion: '1.2.0',
      },
      expectedStatus: 'warn_server_update_soon',
      expectedBlocked: false,
      expectedWarnApp: false,
      expectedWarnServer: true,
    },
    {
      name: 'blocks as server_too_old when server protocol revision is below app minimum',
      server: {
        mobileProtocolRevision: 1,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 1,
        serverVersion: '1.0.2',
      },
      expectedStatus: 'server_too_old',
      expectedBlocked: true,
      expectedWarnApp: false,
      expectedWarnServer: false,
    },
    {
      name: 'blocks as server_too_old when a legacy server reports revision 0',
      server: {
        mobileProtocolRevision: 0,
        minMobileProtocolRevision: 0,
        warnMobileProtocolRevision: 0,
        serverVersion: '1.0.0',
      },
      expectedStatus: 'server_too_old',
      expectedBlocked: true,
      expectedWarnApp: false,
      expectedWarnServer: false,
    },
    {
      name: 'blocks as app_too_old when app protocol revision is below server min_mobile_protocol_revision',
      server: {
        mobileProtocolRevision: 7,
        minMobileProtocolRevision: 5,
        warnMobileProtocolRevision: 6,
        serverVersion: '1.7.0',
      },
      expectedStatus: 'app_too_old',
      expectedBlocked: true,
      expectedWarnApp: false,
      expectedWarnServer: false,
    },
  ])(
    '$name',
    ({ server, expectedStatus, expectedBlocked, expectedWarnApp, expectedWarnServer }) => {
      const result = evaluateProtocolCompatibility(server, policy);

      expect(result.status).toBe(expectedStatus);
      expect(result.blocked).toBe(expectedBlocked);
      expect(result.shouldWarnAppUpdateSoon).toBe(expectedWarnApp);
      expect(result.shouldWarnServerUpdateSoon).toBe(expectedWarnServer);
      expect(result.minRequiredServerVersion).toBe('1.2.0');
      expect(result.minMobileProtocolRevision).toBe(server.minMobileProtocolRevision);
      expect(result.serverVersion).toBe(server.serverVersion);
    },
  );

  it('uses DEFAULT_APP_PROTOCOL_POLICY with 1.0.4 floor when no custom policy is supplied', () => {
    expect(DEFAULT_MIN_REQUIRED_SERVER_VERSION).toBe('1.0.4');
    expect(DEFAULT_APP_PROTOCOL_POLICY.minRequiredServerVersion).toBe('1.0.4');

    const result = evaluateProtocolCompatibility({
      mobileProtocolRevision: DEFAULT_APP_PROTOCOL_POLICY.protocolRevision,
      minMobileProtocolRevision: DEFAULT_APP_PROTOCOL_POLICY.protocolRevision,
      warnMobileProtocolRevision: DEFAULT_APP_PROTOCOL_POLICY.protocolRevision,
      serverVersion: '1.0.4',
    });

    expect(result.status).toBe('compatible');
    expect(result.blocked).toBe(false);
    expect(result.minRequiredServerVersion).toBe('1.0.4');
  });

  it('shows Admin "Instance needs updating soon" notice only after sign-in when is_admin is true', () => {
    const serverWarn = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 2,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 2,
        serverVersion: '1.2.0',
      },
      policy,
    );

    // Pre-sign-in: no Admin notice
    expect(
      resolveCompatibilityNotice({
        compatibility: serverWarn,
        isSignedIn: false,
        isAdmin: true,
      }),
    ).toBeNull();

    // Signed-in regular User: no Admin notice
    expect(
      resolveCompatibilityNotice({
        compatibility: serverWarn,
        isSignedIn: true,
        isAdmin: false,
      }),
    ).toBeNull();

    // Signed-in with unknown isAdmin: wait until /api/v1/me confirms is_admin
    expect(
      resolveCompatibilityNotice({
        compatibility: serverWarn,
        isSignedIn: true,
        isAdmin: undefined,
      }),
    ).toBeNull();

    // Signed-in Admin: show notice
    const notice = resolveCompatibilityNotice({
      compatibility: serverWarn,
      isSignedIn: true,
      isAdmin: true,
    });
    expect(notice).not.toBeNull();
    expect(notice?.kind).toBe('server_update_soon');
    expect(notice?.title).toMatch(/Instance needs updating soon/i);
  });

  it('shows User "update soon" banner regardless of admin role', () => {
    const appWarn = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 6,
        minMobileProtocolRevision: 4,
        warnMobileProtocolRevision: 5,
        serverVersion: '1.6.0',
      },
      policy,
    );

    const notice = resolveCompatibilityNotice({
      compatibility: appWarn,
      isSignedIn: true,
      isAdmin: false,
    });
    expect(notice).not.toBeNull();
    expect(notice?.kind).toBe('app_update_soon');
    expect(notice?.title).toMatch(/update/i);
  });

  it('applies app_too_old to the auth store without revoking or wiping local credentials', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const fetchMock = jest.fn();
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    const appTooOld = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 7,
        minMobileProtocolRevision: 5,
        warnMobileProtocolRevision: 6,
        serverVersion: '1.7.0',
      },
      policy,
    );
    expect(appTooOld.preservesLocalData).toBe(true);

    applyProtocolCompatibilityToStore(store, appTooOld, {
      capabilities: ['mobile_oauth'],
    });

    expect(store.state).toEqual({
      status: 'app_too_old',
      instanceUrl: 'https://outpost.example.com',
      minMobileProtocolRevision: 5,
      serverVersion: '1.7.0',
    });
    expect(wipeEvents).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bridge.peekRecord()).toEqual(makeRecord());
    expect(await bridge.getSignInMarker()).toMatchObject({ signedIn: true });
  });

  it('updates signed-in store metadata with protocol status, capabilities, and isAdmin when compatible or warning', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    await store.initialize();

    const serverWarn = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 2,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 2,
        serverVersion: '1.2.0',
      },
      policy,
    );

    applyProtocolCompatibilityToStore(store, serverWarn, {
      capabilities: ['mobile_oauth', 'mobile_pairing'],
      isAdmin: true,
      userId: 'usr_admin',
    });

    expect(store.state).toEqual({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01COMPAT',
      userId: 'usr_admin',
      isAdmin: true,
      protocolStatus: 'warn_server_update_soon',
      capabilities: ['mobile_oauth', 'mobile_pairing'],
    });
  });
});

describe('named capability gating (ADR-0037)', () => {
  it('gates features solely on named capabilities rather than version strings', () => {
    const gate = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.MOBILE_PAIRING,
      '  unified_devices  ',
      '',
    ]);

    expect(gate.has(MOBILE_CAPABILITIES.MOBILE_OAUTH)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.MOBILE_PAIRING)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.UNIFIED_DEVICES)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.MOBILE_REFRESH_RETRY_72H)).toBe(false);
    expect(gate.has('wave1_mail_views')).toBe(false);
    expect(gate.canUseBrowserOAuth()).toBe(true);
    expect(gate.canUseMobilePairing()).toBe(true);
    expect(gate.canUseUnifiedDevices()).toBe(true);
    expect(gate.list).toEqual(['mobile_oauth', 'mobile_pairing', 'unified_devices']);
  });

  it('supports hasCapability, hasAllCapabilities, and hasAnyCapability on arrays or empty inputs', () => {
    const caps = ['mobile_oauth', 'mobile_pairing'];

    expect(hasCapability(caps, 'mobile_pairing')).toBe(true);
    expect(hasCapability(null, 'mobile_pairing')).toBe(false);
    expect(hasAllCapabilities(caps, ['mobile_oauth', 'mobile_pairing'])).toBe(true);
    expect(hasAllCapabilities(caps, ['mobile_oauth', 'unified_devices'])).toBe(false);
    expect(hasAnyCapability(caps, ['unified_devices', 'mobile_pairing'])).toBe(true);
    expect(hasAnyCapability(caps, ['unified_devices', 'future_feature'])).toBe(false);
  });

  it('prefers authenticated /api/v1/me/capabilities over discovery /api/v1/meta when available', () => {
    expect(
      mergeCapabilities(['mobile_oauth'], ['mobile_oauth', 'mobile_pairing', 'unified_devices']),
    ).toEqual(['mobile_oauth', 'mobile_pairing', 'unified_devices']);

    expect(mergeCapabilities(['mobile_oauth', 'mobile_pairing'], undefined)).toEqual([
      'mobile_oauth',
      'mobile_pairing',
    ]);
  });

  it('registers all five Wave 1 capability constants and maps each to a minimum Outpost server version', () => {
    const wave1Capabilities = [
      MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
      MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
      MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES,
      MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
      MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
    ] as const;

    expect(wave1Capabilities).toEqual([
      'mail_draft_idempotency',
      'mail_invitation_idempotency',
      'mail_swipe_preferences',
      'unified_contacts',
      'address_book_colors',
    ]);

    for (const cap of wave1Capabilities) {
      const minVersion = getCapabilityMinServerVersion(cap);
      expect(minVersion).toBeTruthy();
      expect(CAPABILITY_MIN_SERVER_VERSION[cap]).toBe(minVersion);
      expect(formatCapabilityGateMessage(cap)).toBe(`Needs Outpost server ${minVersion} or later`);
    }

    expect(formatCapabilityGateMessage('mail_swipe_preferences', '1.3.0')).toBe(
      'Needs Outpost server 1.3.0 or later',
    );
    expect(getCapabilityMinServerVersion('unregistered_future_cap')).toBeNull();
    expect(formatCapabilityGateMessage('unregistered_future_cap')).toBe(
      'Needs a newer Outpost server',
    );

    const gate = createCapabilityGate([
      MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
      MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
    ]);
    expect(gate.has(MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY)).toBe(false);
    expect(gate.has(MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES)).toBe(false);
    expect(gate.has(MOBILE_CAPABILITIES.UNIFIED_CONTACTS)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS)).toBe(false);

    expect(supportsUnifiedContacts([])).toBe(true);
    expect(supportsUnifiedContacts([MOBILE_CAPABILITIES.UNIFIED_CONTACTS])).toBe(true);
    expect(supportsUnifiedContacts([MOBILE_CAPABILITIES.MOBILE_OAUTH])).toBe(false);
  });

  it('registers Wave 2 calendar_response_idempotency mapped to Outpost 1.0.4', () => {
    expect(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY).toBe(
      'calendar_response_idempotency',
    );
    expect(
      CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
    ).toBe('1.0.4');
    expect(
      getCapabilityMinServerVersion(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
    ).toBe('1.0.4');
    expect(
      formatCapabilityGateMessage(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
    ).toBe('Needs Outpost server 1.0.4 or later');

    const withCap = createCapabilityGate([MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]);
    expect(withCap.has(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY)).toBe(true);

    const withoutCap = createCapabilityGate([MOBILE_CAPABILITIES.MOBILE_OAUTH]);
    expect(withoutCap.has(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY)).toBe(false);
  });

  it('registers calendar_guest_status mapped to Outpost 1.0.4', () => {
    expect(MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS).toBe('calendar_guest_status');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS]).toBe(
      '1.0.4',
    );
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS)).toBe(
      'Needs Outpost server 1.0.4 or later',
    );
    const gate = createCapabilityGate([MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS]);
    expect(gate.has(MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS)).toBe(true);
  });

  it('registers notes_recent_view mapped to Outpost 1.0.4', () => {
    expect(MOBILE_CAPABILITIES.NOTES_RECENT_VIEW).toBe('notes_recent_view');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.NOTES_RECENT_VIEW]).toBe('1.0.4');
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.NOTES_RECENT_VIEW)).toBe(
      'Needs Outpost server 1.0.4 or later',
    );
    const withCap = createCapabilityGate([MOBILE_CAPABILITIES.NOTES_RECENT_VIEW]);
    expect(withCap.has(MOBILE_CAPABILITIES.NOTES_RECENT_VIEW)).toBe(true);
    const withoutCap = createCapabilityGate([MOBILE_CAPABILITIES.MOBILE_OAUTH]);
    expect(withoutCap.has(MOBILE_CAPABILITIES.NOTES_RECENT_VIEW)).toBe(false);
  });

  it('registers Wave 3 drive_folder_summary, external_lookups_preference, notes_batch_content, and task_waiting_on_email mapped to Outpost 1.0.4', () => {
    const wave3Capabilities = [
      MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY,
      MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE,
      MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT,
      MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL,
    ] as const;
    expect(wave3Capabilities).toEqual([
      'drive_folder_summary',
      'external_lookups_preference',
      'notes_batch_content',
      'task_waiting_on_email',
    ]);

    for (const cap of wave3Capabilities) {
      expect(CAPABILITY_MIN_SERVER_VERSION[cap]).toBe('1.0.4');
      expect(formatCapabilityGateMessage(cap)).toBe('Needs Outpost server 1.0.4 or later');
    }

    const gate = createCapabilityGate([
      MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE,
      MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT,
      MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL,
    ]);
    expect(gate.has(MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL)).toBe(true);
    expect(gate.has(MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY)).toBe(false);
  });

  it('registers Wave 4 mobile_push and aligns all Waves 0-4 CAPABILITY_MIN_SERVER_VERSION entries to 1.0.4', () => {
    expect(MOBILE_CAPABILITIES.MOBILE_PUSH).toBe('mobile_push');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.MOBILE_PUSH]).toBe('1.0.4');
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.MOBILE_PUSH)).toBe(
      'Needs Outpost server 1.0.4 or later',
    );

    const postWave4Capabilities = new Set<string>([
      MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG,
      MOBILE_CAPABILITIES.SCRATCHPAD_APPEND,
      MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
      MOBILE_CAPABILITIES.CALENDAR_TRASH,
      MOBILE_CAPABILITIES.POP3_TRASH_USAGE,
      MOBILE_CAPABILITIES.DRIVE_OAUTH,
      MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST,
      MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS,
      MOBILE_CAPABILITIES.DRIVE_DEVICE_ATTRIBUTION,
      MOBILE_CAPABILITIES.DRIVE_CONTENT_SHA256,
    ]);
    for (const cap of Object.values(MOBILE_CAPABILITIES)) {
      if (postWave4Capabilities.has(cap)) {
        continue;
      }
      expect(CAPABILITY_MIN_SERVER_VERSION[cap]).toBe('1.0.4');
    }

    const withPush = createCapabilityGate([MOBILE_CAPABILITIES.MOBILE_PUSH]);
    expect(withPush.has(MOBILE_CAPABILITIES.MOBILE_PUSH)).toBe(true);

    const withoutPush = createCapabilityGate([MOBILE_CAPABILITIES.MOBILE_OAUTH]);
    expect(withoutPush.has(MOBILE_CAPABILITIES.MOBILE_PUSH)).toBe(false);
  });

  it('registers Wave 5 drive_write_etag and scratchpad_append mapped to Outpost 1.0.5', () => {
    const wave5Capabilities = [
      MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG,
      MOBILE_CAPABILITIES.SCRATCHPAD_APPEND,
    ] as const;
    expect(wave5Capabilities).toEqual(['drive_write_etag', 'scratchpad_append']);

    for (const cap of wave5Capabilities) {
      expect(CAPABILITY_MIN_SERVER_VERSION[cap]).toBe('1.0.5');
      expect(getCapabilityMinServerVersion(cap)).toBe('1.0.5');
      expect(formatCapabilityGateMessage(cap)).toBe('Needs Outpost server 1.0.5 or later');
    }

    const withWave5 = createCapabilityGate(wave5Capabilities);
    expect(withWave5.has(MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG)).toBe(true);
    expect(withWave5.has(MOBILE_CAPABILITIES.SCRATCHPAD_APPEND)).toBe(true);

    const onFloorServer = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.MOBILE_PUSH,
    ]);
    expect(onFloorServer.has(MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG)).toBe(false);
    expect(onFloorServer.has(MOBILE_CAPABILITIES.SCRATCHPAD_APPEND)).toBe(false);
  });

  it('registers Spec #1276 address_book_trash mapped to Outpost 1.0.5', () => {
    expect(MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH).toBe('address_book_trash');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH]).toBe('1.0.5');
    expect(getCapabilityMinServerVersion(MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH)).toBe('1.0.5');
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH)).toBe(
      'Needs Outpost server 1.0.5 or later',
    );

    const withCap = createCapabilityGate([MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH]);
    expect(withCap.has(MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH)).toBe(true);

    const withoutCap = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
    ]);
    expect(withoutCap.has(MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH)).toBe(false);
  });

  it('registers Spec #1276 calendar_trash mapped to Outpost 1.0.5', () => {
    expect(MOBILE_CAPABILITIES.CALENDAR_TRASH).toBe('calendar_trash');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.CALENDAR_TRASH]).toBe('1.0.5');
    expect(getCapabilityMinServerVersion(MOBILE_CAPABILITIES.CALENDAR_TRASH)).toBe('1.0.5');
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.CALENDAR_TRASH)).toBe(
      'Needs Outpost server 1.0.5 or later',
    );

    const withCap = createCapabilityGate([MOBILE_CAPABILITIES.CALENDAR_TRASH]);
    expect(withCap.has(MOBILE_CAPABILITIES.CALENDAR_TRASH)).toBe(true);

    const withoutCap = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS,
    ]);
    expect(withoutCap.has(MOBILE_CAPABILITIES.CALENDAR_TRASH)).toBe(false);
  });

  it('registers Spec #1276 pop3_trash_usage mapped to Outpost 1.0.5', () => {
    expect(MOBILE_CAPABILITIES.POP3_TRASH_USAGE).toBe('pop3_trash_usage');
    expect(CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.POP3_TRASH_USAGE]).toBe('1.0.5');
    expect(getCapabilityMinServerVersion(MOBILE_CAPABILITIES.POP3_TRASH_USAGE)).toBe('1.0.5');
    expect(formatCapabilityGateMessage(MOBILE_CAPABILITIES.POP3_TRASH_USAGE)).toBe(
      'Needs Outpost server 1.0.5 or later',
    );

    const withCap = createCapabilityGate([MOBILE_CAPABILITIES.POP3_TRASH_USAGE]);
    expect(withCap.has(MOBILE_CAPABILITIES.POP3_TRASH_USAGE)).toBe(true);

    const withoutCap = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES,
    ]);
    expect(withoutCap.has(MOBILE_CAPABILITIES.POP3_TRASH_USAGE)).toBe(false);
  });

  it('registers Outpost Drive Wave 1 capabilities mapped to Outpost 1.1.0', () => {
    const driveWave1Capabilities = [
      MOBILE_CAPABILITIES.DRIVE_OAUTH,
      MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST,
      MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS,
      MOBILE_CAPABILITIES.DRIVE_DEVICE_ATTRIBUTION,
      MOBILE_CAPABILITIES.DRIVE_CONTENT_SHA256,
    ] as const;
    expect(driveWave1Capabilities).toEqual([
      'drive_oauth',
      'drive_recursive_list',
      'drive_mutation_preconditions',
      'drive_device_attribution',
      'drive_content_sha256',
    ]);
    for (const cap of driveWave1Capabilities) {
      expect(CAPABILITY_MIN_SERVER_VERSION[cap]).toBe('1.1.0');
      expect(getCapabilityMinServerVersion(cap)).toBe('1.1.0');
      expect(formatCapabilityGateMessage(cap)).toBe('Needs Outpost server 1.1.0 or later');
    }

    const withRecursive = createCapabilityGate([MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST]);
    expect(withRecursive.has(MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST)).toBe(true);

    const withoutRecursive = createCapabilityGate([
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
      MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY,
    ]);
    expect(withoutRecursive.has(MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST)).toBe(false);
  });
});
