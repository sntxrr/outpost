import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StepUpProvider } from '../account/step-up';
import {
  emptyMCPPermissions,
  isAllZeroPermissions,
  readOnlyMCPPermissions,
  setPermissionCell,
  type MCPPermissions,
} from '../mcp/permissions';
import {
  consentPageTitle,
  describeClientIdentity,
  describeRefusal,
  formatSafeClientURI,
  initializeMCPConsentDraft,
  OAuthConsentPage,
  OAuthConsentView,
  validateCallbackRedirectURL,
  validateMCPConsentSubmission,
  type MCPSendingIdentity,
  type OAuthConsentResource,
  type UserProfile,
} from './consent';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ href: '/oauth/consent?approval=test-approval' }),
}));

const regularUser = {
  id: 'usr_1',
  email: 'maya@example.test',
  display_name: 'Maya Lin',
  is_admin: false,
  status: 'active',
  totp_enabled: false,
  created_at: '2026-01-01T00:00:00Z',
} as UserProfile;

const adminUser = {
  ...regularUser,
  id: 'usr_admin',
  email: 'admin@example.test',
  display_name: 'Admin User',
  is_admin: true,
} as UserProfile;

const sendingIdentities: MCPSendingIdentity[] = [
  { id: 'sid_1', email: 'maya@example.test', display_name: 'Maya Lin', is_primary: true },
  { id: 'sid_2', email: 'maya+work@example.test', display_name: 'Maya Work', is_primary: false },
];

function makeCeiling(): MCPPermissions {
  let perms = readOnlyMCPPermissions();
  perms = setPermissionCell(perms, 'notes', 'write', true);
  perms = setPermissionCell(perms, 'mail', 'send', true);
  return perms;
}

function makeMCPConsent(overrides: Partial<OAuthConsentResource> = {}): OAuthConsentResource {
  return {
    purpose: 'mcp',
    client_id: 'https://claude.ai/oauth/client-metadata.json',
    client_name: 'Claude',
    client_name_source: 'publisher_supplied',
    client_uri: 'https://claude.ai',
    registration_type: 'cimd',
    metadata_origin: 'https://claude.ai',
    verified_origin: true,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    redirect_host: 'claude.ai',
    redirect_loopback: false,
    scopes: [{ scope: 'mcp', label: 'Access your Workspace through MCP' }],
    requires_step_up: true,
    step_up_satisfied: false,
    expires_at: '2026-12-14T00:10:00Z',
    instance_mcp_enabled: true,
    user_mcp_enabled: true,
    admin_ceiling: makeCeiling(),
    admin_ceiling_empty: false,
    selected_permissions: emptyMCPPermissions(),
    allowed_identity_ids: [],
    display_name: 'Claude',
    sending_identities: sendingIdentities,
    ...overrides,
  };
}

function makeNativeConsent(overrides: Partial<OAuthConsentResource> = {}): OAuthConsentResource {
  return {
    purpose: 'api',
    client_id: 'outpost-desktop',
    client_name: 'Outpost Desktop',
    client_name_source: 'builtin',
    registration_type: 'builtin',
    verified_origin: false,
    redirect_uri: 'http://127.0.0.1:49152/oauth/callback',
    redirect_host: '127.0.0.1',
    redirect_loopback: true,
    scopes: [
      { scope: 'workspace:read', label: 'Read your Workspace' },
      { scope: 'offline_access', label: 'Keep access after you close the browser' },
    ],
    requires_step_up: false,
    step_up_satisfied: false,
    expires_at: '2026-12-14T00:05:00Z',
    instance_mcp_enabled: false,
    user_mcp_enabled: false,
    admin_ceiling: emptyMCPPermissions(),
    admin_ceiling_empty: true,
    selected_permissions: emptyMCPPermissions(),
    allowed_identity_ids: [],
    sending_identities: [],
    ...overrides,
  };
}

function renderConsentView(consent: OAuthConsentResource, user: UserProfile = regularUser): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={user}>
        <OAuthConsentView user={user} approval="test-approval" consent={consent} onRefresh={() => {}} />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('OAuth consent helpers', () => {
  it('validates callback redirect URLs and blocks unsafe schemes', () => {
    expect(validateCallbackRedirectURL('https://claude.ai/cb?code=abc&iss=https%3A%2F%2Foutpost.test'))
      .toBe('https://claude.ai/cb?code=abc&iss=https%3A%2F%2Foutpost.test');
    expect(validateCallbackRedirectURL('http://127.0.0.1:49152/oauth/callback?code=abc'))
      .toBe('http://127.0.0.1:49152/oauth/callback?code=abc');
    expect(validateCallbackRedirectURL('http://[::1]:49152/oauth/callback?code=abc'))
      .toBe('http://[::1]:49152/oauth/callback?code=abc');
    expect(validateCallbackRedirectURL('com.tumbleweedlabs.outpost:/oauth/callback?code=abc'))
      .toBe('com.tumbleweedlabs.outpost:/oauth/callback?code=abc');
    expect(validateCallbackRedirectURL('com.tumbleweedlabs.outpost.dev:/oauth/callback?code=abc&state=s1'))
      .toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback?code=abc&state=s1');

    expect(() => validateCallbackRedirectURL('com.evil.outpost:/oauth/callback?code=abc')).toThrow();
    expect(() => validateCallbackRedirectURL('javascript:alert(1)')).toThrow();
    expect(() => validateCallbackRedirectURL('data:text/html,hi')).toThrow();
    expect(() => validateCallbackRedirectURL('not-a-url')).toThrow();
  });

  it('sanitizes optional client_uri values to https only', () => {
    expect(formatSafeClientURI('https://claude.ai/docs')).toBe('https://claude.ai/docs');
    expect(formatSafeClientURI('http://claude.ai')).toBeNull();
    expect(formatSafeClientURI('javascript:alert(1)')).toBeNull();
    expect(formatSafeClientURI('')).toBeNull();
    expect(formatSafeClientURI(undefined)).toBeNull();
  });

  it('honors verified_origin for CIMD, DCR, and built-in clients and keeps unverified names out of page headings', () => {
    const cimdConsent = makeMCPConsent();
    const cimd = describeClientIdentity(cimdConsent);
    expect(cimd).toEqual({
      badgeTone: 'verified',
      badgeLabel: 'Verified metadata origin',
      originText: 'https://claude.ai',
      nameSourceLabel: 'Publisher-supplied name',
      displayName: 'Claude',
    });
    expect(consentPageTitle(cimdConsent, cimd)).toBe('Authorize Claude');

    // A stored CIMD client with verified_origin=false or missing metadata_origin must not show a Verified badge.
    const unverifiedCIMDConsent = makeMCPConsent({ verified_origin: false, metadata_origin: '' });
    const unverifiedCIMD = describeClientIdentity(unverifiedCIMDConsent);
    expect(unverifiedCIMD).toEqual({
      badgeTone: 'unverified',
      badgeLabel: 'Self-reported (unverified)',
      originText: null,
      nameSourceLabel: null,
      displayName: 'Claude',
    });
    expect(consentPageTitle(unverifiedCIMDConsent, unverifiedCIMD)).toBe('Authorize an AI assistant');

    // DCR clients keep self-reported names out of the primary heading and avoid duplicate unverified labels.
    const dcrConsent = makeMCPConsent({
      client_id: 'dcr_abc123',
      client_name: 'Claude',
      client_name_source: 'self_reported',
      registration_type: 'dcr',
      metadata_origin: '',
      verified_origin: false,
    });
    const dcr = describeClientIdentity(dcrConsent);
    expect(dcr).toEqual({
      badgeTone: 'unverified',
      badgeLabel: 'Self-reported (unverified)',
      originText: null,
      nameSourceLabel: null,
      displayName: 'Claude',
    });
    expect(consentPageTitle(dcrConsent, dcr)).toBe('Authorize an AI assistant');

    // Built-in client with metadata_origin set but verified_origin=false must not claim a Verified origin.
    const builtinConsent = makeNativeConsent({ metadata_origin: 'https://assistant.example.test', verified_origin: false });
    const builtin = describeClientIdentity(builtinConsent);
    expect(builtin).toEqual({
      badgeTone: 'builtin',
      badgeLabel: 'Built-in Outpost app',
      originText: null,
      nameSourceLabel: null,
      displayName: 'Outpost Desktop',
    });
    expect(consentPageTitle(builtinConsent, builtin)).toBe('Authorize Outpost Desktop');
  });

  it('initializes fresh MCP approvals all-unchecked and restores saved drafts after OIDC Step-up', () => {
    const fresh = initializeMCPConsentDraft(makeMCPConsent());
    expect(isAllZeroPermissions(fresh.permissions)).toBe(true);
    expect(fresh.identityMode).toBe('any');
    expect(fresh.selectedIdentityIDs).toEqual([]);
    expect(fresh.displayName).toBe('Claude');

    let savedPerms = setPermissionCell(emptyMCPPermissions(), 'mail', 'read', true);
    savedPerms = setPermissionCell(savedPerms, 'mail', 'send', true);
    savedPerms = setPermissionCell(savedPerms, 'notes', 'read', true);

    const restored = initializeMCPConsentDraft(makeMCPConsent({
      selected_permissions: savedPerms,
      allowed_identity_ids: ['sid_2', 'sid_deleted'],
      display_name: 'Claude via OIDC',
      step_up_satisfied: true,
    }));
    expect(restored.permissions.mail.read).toBe(true);
    expect(restored.permissions.mail.send).toBe(true);
    expect(restored.permissions.notes.read).toBe(true);
    expect(restored.identityMode).toBe('selected');
    expect(restored.selectedIdentityIDs).toEqual(['sid_2']);
    expect(restored.removedSavedCount).toBe(1);
    expect(restored.displayName).toBe('Claude via OIDC');
  });

  it('validates MCP submissions against Admin ceiling intersection and Allowed From addresses', () => {
    const consent = makeMCPConsent();

    const emptyDraft = initializeMCPConsentDraft(consent);
    expect(validateMCPConsentSubmission(consent, emptyDraft)).toEqual({
      error: 'Select at least one permission before allowing access.',
      field: 'permissions',
    });

    // Only Admin-disabled permissions selected -> effective intersection is empty -> rejected.
    const ceilingBlocked = {
      ...emptyDraft,
      permissions: setPermissionCell(emptyMCPPermissions(), 'drive', 'delete', true),
    };
    expect(validateMCPConsentSubmission(consent, ceilingBlocked)).toEqual({
      error: 'Select at least one permission before allowing access.',
      field: 'permissions',
    });

    // Mail: Send with restricted mode and no selected Sending Identity -> rejected.
    const mailSendPerms = setPermissionCell(emptyMCPPermissions(), 'mail', 'send', true);
    expect(
      validateMCPConsentSubmission(consent, {
        ...emptyDraft,
        permissions: mailSendPerms,
        identityMode: 'selected',
        selectedIdentityIDs: [],
      }),
    ).toEqual({
      error: 'Select at least one Allowed From address, or switch to Any Sending Identity.',
      field: 'identities',
    });

    // Mail: Send with selected Sending Identity -> succeeds and sends identity allowlist.
    const validSend = validateMCPConsentSubmission(consent, {
      ...emptyDraft,
      permissions: mailSendPerms,
      identityMode: 'selected',
      selectedIdentityIDs: ['sid_2'],
      displayName: '  Claude Desktop  ',
    });
    expect(validSend.error).toBeUndefined();
    expect(validSend.body).toEqual({
      decision: 'allow',
      permissions: mailSendPerms,
      allowed_identity_ids: ['sid_2'],
      display_name: 'Claude Desktop',
    });

    // When Mail: Send is unchecked, allowed_identity_ids is cleared to [].
    const readOnlyPerms = setPermissionCell(emptyMCPPermissions(), 'notes', 'read', true);
    const validRead = validateMCPConsentSubmission(consent, {
      ...emptyDraft,
      permissions: readOnlyPerms,
      identityMode: 'selected',
      selectedIdentityIDs: ['sid_2'],
      displayName: 'Notes Reader',
    });
    expect(validRead.body).toEqual({
      decision: 'allow',
      permissions: readOnlyPerms,
      allowed_identity_ids: [],
      display_name: 'Notes Reader',
    });
  });

  it('produces clear refusal descriptions for User-off and Admin all-zero states', () => {
    expect(describeRefusal('user_mcp_disabled', false).actionLink?.to).toBe('/settings/connected-apps');
    expect(describeRefusal('admin_ceiling_empty', false).actionLink).toBeNull();
    expect(describeRefusal('admin_ceiling_empty', true).actionLink?.to).toBe('/admin/ai');
  });
});

describe('OAuthConsentView distinct rendering edge cases', () => {
  it('hides Admin settings link from regular Users on all-zero ceiling refusal and opens settings links in a new tab', () => {
    const userHTML = renderConsentView(makeMCPConsent({
      admin_ceiling: emptyMCPPermissions(),
      admin_ceiling_empty: true,
      refusal_reason: 'admin_ceiling_empty',
    }), regularUser);
    expect(userHTML).not.toContain('href="/admin/ai"');

    const adminHTML = renderConsentView(makeMCPConsent({
      admin_ceiling: emptyMCPPermissions(),
      admin_ceiling_empty: true,
      refusal_reason: 'admin_ceiling_empty',
    }), adminUser);
    expect(adminHTML).toContain('href="/admin/ai"');
    expect(adminHTML).toContain('target="_blank"');
  });

  it('renders removed-identities warning when saved Allowed From addresses were deleted before reload', () => {
    const perms = setPermissionCell(emptyMCPPermissions(), 'mail', 'send', true);
    const html = renderConsentView(makeMCPConsent({
      selected_permissions: perms,
      allowed_identity_ids: ['sid_deleted'],
      step_up_satisfied: true,
    }));
    expect(html).toContain('data-testid="mcp-identities-removed-note"');
    expect(html).toContain('Previously selected From address is no longer available.');
  });

  it('renders Admin Step-up notice for native apps requesting admin scope', () => {
    const html = renderConsentView(makeNativeConsent({
      scopes: [
        { scope: 'workspace:read', label: 'Read your Workspace' },
        { scope: 'admin', label: 'Act on your behalf as an Instance Admin' },
      ],
      requires_step_up: true,
      step_up_satisfied: false,
    }), adminUser);
    expect(html).toContain('Admin access requires confirming your identity');
  });

  it('renders first-party outpost-mobile confirmation with device name, Allow, Cancel, and no checkboxes', () => {
    const mobileConsent = makeNativeConsent({
      client_id: 'outpost-mobile',
      client_name: 'Outpost Mobile',
      redirect_uri: 'com.tumbleweedlabs.outpost.dev:/oauth/callback',
      redirect_host: '',
      redirect_loopback: false,
      device_name: "Maya's iPhone 16",
      scopes: [
        { scope: 'workspace:read', label: 'Read your Workspace' },
        { scope: 'workspace:write', label: 'Edit your Workspace' },
        { scope: 'offline_access', label: 'Keep access after you close the browser' },
      ],
    });
    const html = renderConsentView(mobileConsent);
    expect(html).toContain('data-testid="oauth-consent-mobile"');
    expect(html).not.toContain('data-testid="oauth-consent-native"');
    expect(html).not.toContain('data-testid="oauth-native-scopes"');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('Sign in to Outpost Mobile');
    expect(html).toContain('data-testid="oauth-mobile-device-name"');
    expect(html).toContain('data-device-form-factor="phone"');
    expect(html).toContain('Maya&#x27;s iPhone 16');
    expect(html).toContain('Only allow this if you just started signing in from the Outpost app on this device.');
    expect(html).toContain('>Allow</button>');
    expect(html).toContain('>Cancel</button>');

    const tabletHTML = renderConsentView({ ...mobileConsent, device_name: 'Android Tablet' });
    expect(tabletHTML).toContain('data-device-form-factor="tablet"');
    expect(tabletHTML).toContain('Android Tablet');

    const fallbackHTML = renderConsentView({ ...mobileConsent, device_name: '   ' });
    expect(fallbackHTML).toContain('Mobile device');
    expect(fallbackHTML).toContain('data-device-form-factor="phone"');
  });

  it('renders Outpost Drive consent with drive:read and drive:write scope labels and loopback caution', () => {
    const driveConsent = makeNativeConsent({
      client_id: 'outpost-drive',
      client_name: 'Outpost Drive',
      redirect_uri: 'http://[::1]:49322/oauth/callback',
      redirect_host: '::1',
      redirect_loopback: true,
      scopes: [
        { scope: 'drive:read', label: 'Read your Drive files, folders, and Share Links' },
        { scope: 'drive:write', label: 'Create, edit, organize, share, and move Drive files to Trash' },
        { scope: 'offline_access', label: 'Keep access after you close the browser' },
      ],
    });
    const html = renderConsentView(driveConsent);
    expect(html).toContain('data-testid="oauth-consent-native"');
    expect(html).not.toContain('data-testid="oauth-consent-mobile"');
    expect(html).toContain('Authorize Outpost Drive');
    expect(html).toContain('Built-in Outpost app');
    expect(html).toContain('data-testid="oauth-loopback-caution"');
    expect(html).toContain('Read your Drive files, folders, and Share Links');
    expect(html).toContain('Create, edit, organize, share, and move Drive files to Trash');
    expect(html).toContain('Keep access after you close the browser');
    expect(html).toContain('http://[::1]:49322/oauth/callback');
  });

  it('renders expired state when approval query parameter is missing', () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <OAuthConsentPage user={regularUser} approval={undefined} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="oauth-consent-expired"');
    expect(html).toContain('href="/mail"');
  });
});
