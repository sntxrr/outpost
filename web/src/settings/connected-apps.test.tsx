import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StepUpProvider } from '../account/step-up';
import type { components } from '../api/schema';
import {
  emptyMCPPermissions,
  readOnlyMCPPermissions,
  setPermissionCell,
  type MCPPermissions,
} from '../mcp/permissions';
import { buildMCPQuickSetupSnippets, resolveMCPEndpointURL } from '../mcp/setup-snippets';
import { ConnectedApps } from './connected-apps';
import {
  buildEditPermissionsPatch,
  createInitialTokenDraft,
  CreateMCPTokenDialog,
  EditMCPPermissionsDialog,
  formatOAuthOriginParts,
  MCP_RECONNECT_NOTE,
  MCPPermissionUpdatedNotice,
  MCPTokenCreatedDialog,
  summarizeAllowedIdentities,
  UserMCPDisableDialog,
  userMCPKey,
  type CreatedMCPToken,
  type MCPSendingIdentity,
  type UserMCPCredential,
  type UserMCPResource,
} from './connected-apps-mcp';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, hash, children }: { to: string; hash?: string; children: React.ReactNode }) => (
    <a href={hash ? `${to}#${hash}` : to}>{children}</a>
  ),
  useLocation: () => ({ href: '/settings/connected-apps' }),
}));

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value }: { value: string | number | Date }) => (
    <time dateTime={String(value)}>{String(value)}</time>
  ),
}));

const testUser = {
  id: 'usr_1',
  email: 'maya@example.test',
  display_name: 'Maya Lin',
  is_admin: false,
  status: 'active',
  totp_enabled: false,
  created_at: '2026-01-01T00:00:00Z',
} as components['schemas']['UserProfileResponse'];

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

function makeOAuthCredential(overrides: Partial<UserMCPCredential> = {}): UserMCPCredential {
  const perms = setPermissionCell(emptyMCPPermissions(), 'notes', 'read', true);
  return {
    id: 'mcc_1',
    kind: 'connection',
    name: 'Claude',
    client_id: 'https://claude.ai/oauth/client.json',
    client_name: 'Claude',
    registration_type: 'cimd',
    metadata_origin: 'claude.ai',
    redirect_host: 'claude.ai',
    permissions: perms,
    effective_permissions: perms,
    muted_by_admin: false,
    allowed_identity_ids: [],
    created_at: '2026-06-01T10:00:00Z',
    updated_at: '2026-06-01T10:00:00Z',
    reconnect_by: '2026-08-30T10:00:00Z',
    expired: false,
    ...overrides,
  };
}

function makeTokenCredential(overrides: Partial<UserMCPCredential> = {}): UserMCPCredential {
  const perms = setPermissionCell(emptyMCPPermissions(), 'tasks', 'read', true);
  return {
    id: 'mct_1',
    kind: 'token',
    name: 'Hermes Daemon',
    permissions: perms,
    effective_permissions: perms,
    muted_by_admin: false,
    allowed_identity_ids: [],
    created_at: '2026-06-02T12:00:00Z',
    updated_at: '2026-06-02T12:00:00Z',
    expires_at: '2026-09-01T12:00:00Z',
    expired: false,
    ...overrides,
  };
}

function makeUserMCPResource(overrides: Partial<UserMCPResource> = {}): UserMCPResource {
  return {
    instance_enabled: true,
    enabled: false,
    endpoint_url: 'https://outpost.example.test/mcp',
    access_tokens_enabled: true,
    admin_ceiling: makeCeiling(),
    admin_ceiling_empty: false,
    active_connections: 0,
    active_access_tokens: 0,
    items: [],
    connections: [],
    access_tokens: [],
    sending_identities: sendingIdentities,
    ...overrides,
  };
}

function renderConnectedApps(resource: UserMCPResource): string {
  const client = new QueryClient();
  client.setQueryData(userMCPKey(testUser.id), resource);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={testUser}>
        <ConnectedApps userID={testUser.id} />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('MCP quick-setup helpers, OAuth origin formatting, and identity patch invariants', () => {
  it('resolves endpoint URLs cleanly and generates OAuth-safe snippets for all 8 supported clients', () => {
    expect(resolveMCPEndpointURL('https://mail.example.com/mcp/')).toBe('https://mail.example.com/mcp');
    expect(resolveMCPEndpointURL('/mcp', 'https://local.test/')).toBe('https://local.test/mcp');
    expect(resolveMCPEndpointURL('', 'https://local.test')).toBe('https://local.test/mcp');

    const snippets = buildMCPQuickSetupSnippets('https://outpost.example.test/mcp');
    expect(snippets.map((client) => client.label)).toEqual([
      'Claude.ai',
      'Claude Code',
      'ChatGPT',
      'Codex',
      'Antigravity',
      'Hermes Agent',
      'OpenClaw',
      'Pi',
    ]);
    for (const client of snippets) {
      expect(client.snippet).toContain('https://outpost.example.test/mcp');
    }

    // OAuth-first JSON snippets must not ship active placeholder Bearer headers that break OAuth with 401.
    const byID = new Map(snippets.map((client) => [client.id, client]));
    expect(byID.get('antigravity')!.snippet).not.toContain('Authorization');
    expect(byID.get('pi')!.snippet).not.toContain('Authorization');
    expect(byID.get('hermes')!.snippet).toContain('#   Authorization:');
    // Headless Access-token-only client (OpenClaw) keeps the live Bearer header placeholder.
    expect(byID.get('openclaw')!.snippet).toContain('"Authorization": "Bearer ${OUTPOST_MCP_TOKEN}"');
  });

  it('formats redirect host, verified domain, and original/claimed name when renamed', () => {
    expect(formatOAuthOriginParts(makeOAuthCredential())).toEqual([
      'Redirect: claude.ai',
      'Verified domain: claude.ai',
    ]);
    expect(formatOAuthOriginParts(makeOAuthCredential({ name: 'Work Claude' }))).toEqual([
      'Redirect: claude.ai',
      'Originally Claude (claude.ai)',
    ]);
    expect(
      formatOAuthOriginParts(
        makeOAuthCredential({
          name: 'Renamed Local CLI',
          client_name: 'My DCR Client',
          registration_type: 'dcr',
          metadata_origin: '',
          redirect_host: '127.0.0.1',
        }),
      ),
    ).toEqual([
      'Redirect: 127.0.0.1',
      'Claimed name: My DCR Client',
    ]);
    expect(formatOAuthOriginParts(makeTokenCredential())).toEqual([]);
  });

  it('never silently widens removed Sending Identities to Any when saving unrelated permission edits', () => {
    const perms = setPermissionCell(emptyMCPPermissions(), 'calendar', 'read', true);

    // Untouched identity restriction omits allowed_identity_ids so deleted IDs stay restricted on the backend.
    const untouched = buildEditPermissionsPatch({
      permissions: perms,
      identitiesDirty: false,
      showMailSendSelector: true,
      identityMode: 'selected',
      selectedIDs: [],
    });
    expect(untouched.error).toBeUndefined();
    expect(untouched.body).toEqual({ permissions: perms });
    expect('allowed_identity_ids' in untouched.body!).toBe(false);

    // Explicitly switching to "selected" with 0 checked while Mail: Send is on is rejected.
    const invalidSelected = buildEditPermissionsPatch({
      permissions: perms,
      identitiesDirty: true,
      showMailSendSelector: true,
      identityMode: 'selected',
      selectedIDs: [],
    });
    expect(invalidSelected.error).toContain('Select at least one Sending Identity');

    // Explicitly switching to "any" sends allowed_identity_ids: [].
    const explicitAny = buildEditPermissionsPatch({
      permissions: perms,
      identitiesDirty: true,
      showMailSendSelector: true,
      identityMode: 'any',
      selectedIDs: [],
    });
    expect(explicitAny.body).toEqual({ permissions: perms, allowed_identity_ids: [] });

    // Explicitly picking an identity sends that ID list.
    const explicitOne = buildEditPermissionsPatch({
      permissions: perms,
      identitiesDirty: true,
      showMailSendSelector: true,
      identityMode: 'selected',
      selectedIDs: ['sid_2'],
    });
    expect(explicitOne.body).toEqual({ permissions: perms, allowed_identity_ids: ['sid_2'] });
  });

  it('summarizes active and removed Sending Identity restrictions accurately on credential rows', () => {
    expect(summarizeAllowedIdentities([], sendingIdentities)).toBeNull();
    expect(summarizeAllowedIdentities(['sid_2'], sendingIdentities)).toBe('From: maya+work@example.test');
    expect(summarizeAllowedIdentities(['sid_deleted'], sendingIdentities)).toBe(
      'From: removed address (sending blocked)',
    );
    expect(summarizeAllowedIdentities(['sid_1', 'sid_deleted'], sendingIdentities)).toBe(
      'From: maya@example.test (+1 removed)',
    );
  });
});

describe('User Settings -> Connected apps MCP section', () => {
  it('hides Section 1 completely while Instance MCP is off', () => {
    const html = renderConnectedApps(makeUserMCPResource({ instance_enabled: false }));
    expect(html).not.toContain('data-testid="user-mcp-settings"');
    expect(html).not.toContain('Let AI assistants connect to my Workspace');
    expect(html).toContain('data-testid="app-password-settings"');
  });

  it('renders Section 1 above App passwords with Workspace toggle off by default', () => {
    const html = renderConnectedApps(makeUserMCPResource({ instance_enabled: true, enabled: false }));
    const mcpIdx = html.indexOf('data-testid="user-mcp-settings"');
    const appPwIdx = html.indexOf('data-testid="app-password-settings"');
    expect(mcpIdx).toBeGreaterThan(-1);
    expect(appPwIdx).toBeGreaterThan(mcpIdx);
    expect(html).toContain('AI assistants (MCP)');
    expect(html).toContain('Let AI assistants connect to my Workspace');
    expect(html).toContain('role="switch"');
    expect(html).not.toContain('data-testid="user-mcp-enabled-body"');
  });

  it('auto-expands quick setup with all 8 client tabs when User MCP is on with zero credentials', () => {
    const html = renderConnectedApps(
      makeUserMCPResource({
        instance_enabled: true,
        enabled: true,
        admin_ceiling_empty: true,
        items: [],
      }),
    );
    expect(html).toContain('data-testid="user-mcp-enabled-body"');
    expect(html).toContain('data-testid="user-mcp-empty-ceiling"');
    expect(html).toContain('data-testid="mcp-create-token-btn"');
    expect(html).toContain('data-testid="mcp-empty-list"');
    expect(html).toContain('<details class="mcp-setup-disclosure" open="" data-testid="mcp-quick-setup">');
    expect(html).toContain('https://outpost.example.test/mcp');
    for (const label of ['Claude.ai', 'Claude Code', 'ChatGPT', 'Codex', 'Antigravity', 'Hermes Agent', 'OpenClaw', 'Pi']) {
      expect(html).toContain(label);
    }
  });

  it('hides Create access token button when Admin disables MCP Access Tokens', () => {
    const html = renderConnectedApps(
      makeUserMCPResource({
        instance_enabled: true,
        enabled: true,
        access_tokens_enabled: false,
      }),
    );
    expect(html).not.toContain('data-testid="mcp-create-token-btn"');
    expect(html).toContain('data-testid="mcp-access-tokens-disabled-note"');
  });

  it('renders unified OAuth + token rows with badges, origin metadata, amber muted indicator, timestamps, and collapsed quick setup', () => {
    const ceiling = setPermissionCell(readOnlyMCPPermissions(), 'mail', 'send', true);
    let mutedGrants = setPermissionCell(emptyMCPPermissions(), 'notes', 'read', true);
    mutedGrants = setPermissionCell(mutedGrants, 'drive', 'write', true); // disabled by Admin ceiling

    const oauthConn = makeOAuthCredential({
      name: 'Personal Claude',
      client_name: 'Claude',
      metadata_origin: 'claude.ai',
      redirect_host: 'claude.ai',
      permissions: mutedGrants,
      effective_permissions: setPermissionCell(emptyMCPPermissions(), 'notes', 'read', true),
      muted_by_admin: true,
      last_used_at: '2026-06-03T12:00:00Z',
    });

    const token = makeTokenCredential({
      name: 'OpenClaw Bot',
      permissions: setPermissionCell(emptyMCPPermissions(), 'mail', 'send', true),
      effective_permissions: setPermissionCell(emptyMCPPermissions(), 'mail', 'send', true),
      allowed_identity_ids: ['sid_2'],
      expires_at: undefined,
    });

    const html = renderConnectedApps(
      makeUserMCPResource({
        instance_enabled: true,
        enabled: true,
        admin_ceiling: ceiling,
        active_connections: 1,
        active_access_tokens: 1,
        items: [oauthConn, token],
      }),
    );

    // Quick setup collapses into <details> (no open attribute) once >=1 credential exists.
    expect(html).toContain('<details class="mcp-setup-disclosure" data-testid="mcp-quick-setup">');

    // Unified .account-list shows both OAuth and Access token rows.
    expect(html).toContain('class="account-list" data-testid="mcp-credential-list"');
    expect(html).toContain('Personal Claude');
    expect(html).toContain('>OAuth<');
    expect(html).toContain('Redirect: claude.ai · Originally Claude (claude.ai)');
    expect(html).toContain('data-testid="mcp-muted-indicator"');
    expect(html).toContain('Some permissions disabled by Admin');
    expect(html).toContain('Notes: Read');
    expect(html).toContain('Reconnect by');
    expect(html).toContain('Last used');

    expect(html).toContain('OpenClaw Bot');
    expect(html).toContain('>Access token<');
    expect(html).toContain('Email: Send · From: maya+work@example.test');
    expect(html).toContain('No expiration');
    expect(html).toContain('Never used');
  });
});

describe('User MCP native <dialog> modals', () => {
  it('renders native disable confirmation dialog with counts, explicit restores-nothing warning, and stale-counts note', () => {
    const html = renderToStaticMarkup(
      <UserMCPDisableDialog
        activeConnections={2}
        activeAccessTokens={3}
        countsStale
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('<dialog');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).toContain('Active MCP Connections:</strong> 2');
    expect(html).toContain('Active MCP Access Tokens:</strong> 3');
    expect(html).toContain('Turning MCP back on restores nothing');
    expect(html).toContain('data-testid="user-mcp-stale-counts-note"');
  });

  it('opens Edit permissions in Only selected mode with removed-address notice when all saved identities were deleted', () => {
    let perms = setPermissionCell(emptyMCPPermissions(), 'mail', 'read', true);
    perms = setPermissionCell(perms, 'mail', 'send', true);
    perms = setPermissionCell(perms, 'drive', 'delete', true); // muted by Admin

    const html = renderToStaticMarkup(
      <EditMCPPermissionsDialog
        item={makeOAuthCredential({ permissions: perms, allowed_identity_ids: ['sid_removed'] })}
        adminCeiling={makeCeiling()}
        sendingIdentities={sendingIdentities}
        onSave={() => {}}
        close={() => {}}
        pending={false}
        error={null}
      />,
    );
    expect(html).toContain('<dialog');
    expect(html).not.toContain('role="dialog"');
    expect(html).toContain('data-testid="mcp-edit-matrix"');
    expect(html).toContain('Disabled by Admin');
    expect(html).toContain('data-testid="mcp-mail-mutation-warning"');
    expect(html).toContain('data-testid="mcp-sending-identity-selector"');
    expect(html).toContain('data-testid="mcp-identities-selected"');
    // "Only selected" radio stays checked (never silently flipped to "Any").
    const selectedRadio = html.match(/<input[^>]*data-testid="mcp-identities-selected"[^>]*>/);
    expect(selectedRadio?.[0]).toContain('checked=""');
    expect(html).toContain('data-testid="mcp-identities-removed-note"');
    expect(html).toContain('data-testid="mcp-outbox-reminder"');
    expect(html).toContain('Mail Outbox');
    expect(html).toContain('data-testid="mcp-edit-permissions-help"');
    expect(html).toContain('reconnect or start a new chat to see newly allowed tools');
  });

  it('renders the post-edit reconnect note in Connected apps with a dismiss action', () => {
    const html = renderToStaticMarkup(
      <MCPPermissionUpdatedNotice name="Personal Claude" onDismiss={() => {}} />,
    );
    expect(html).toContain('data-testid="mcp-permissions-updated-note"');
    expect(html).toContain('Updated permissions for Personal Claude.');
    expect(html).toContain(MCP_RECONNECT_NOTE);
    expect(html).toContain('data-testid="mcp-permissions-updated-dismiss"');
  });

  it('renders Create access token dialog with 90d default expiry, all-unchecked matrix, Allow Read-only helper, and copy-once reveal dialog', () => {
    const draft = createInitialTokenDraft();
    expect(draft.expiry).toBe('90d');

    const createHtml = renderToStaticMarkup(
      <CreateMCPTokenDialog
        draft={draft}
        adminCeiling={makeCeiling()}
        sendingIdentities={sendingIdentities}
        onDraftChange={() => {}}
        onSubmit={() => {}}
        close={() => {}}
        pending={false}
        error={null}
      />,
    );
    expect(createHtml).toContain('<dialog');
    expect(createHtml).toContain('data-testid="mcp-create-matrix"');
    expect(createHtml).toContain('data-testid="mcp-allow-readonly"');
    expect(createHtml).toContain('value="30d"');
    expect(createHtml).toContain('value="90d" selected=""');
    expect(createHtml).toContain('value="365d"');
    expect(createHtml).toContain('value="none"');
    expect(createHtml).not.toContain('data-testid="mcp-sending-identity-selector"');

    const created: CreatedMCPToken = {
      id: 'mct_new',
      kind: 'token',
      label: 'Pi CLI',
      permissions: readOnlyMCPPermissions(),
      effective_permissions: readOnlyMCPPermissions(),
      muted_by_admin: false,
      allowed_identity_ids: [],
      created_at: '2026-06-03T00:00:00Z',
      updated_at: '2026-06-03T00:00:00Z',
      expired: false,
      etag: '"etag-1"',
      token: 'op_mcp_0123456789abcdef01234567_secretValueForOneTimeReveal123456789012345',
    };
    const revealHtml = renderToStaticMarkup(<MCPTokenCreatedDialog created={created} close={() => {}} />);
    expect(revealHtml).toContain('<dialog');
    expect(revealHtml).toContain('Access token created');
    expect(revealHtml).toContain('op_mcp_0123456789abcdef01234567_secretValueForOneTimeReveal123456789012345');
    expect(revealHtml).toContain('shown only once');
  });
});
