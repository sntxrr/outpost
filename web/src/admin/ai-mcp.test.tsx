import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StepUpProvider } from '../account/step-up';
import type { components } from '../api/schema';
import {
  emptyMCPPermissions,
  readOnlyMCPPermissions,
  setPermissionCell,
  type MCPAdminResource,
} from '../mcp/permissions';
import {
  AdminAIMCPCard,
  AdminAIMCPCardContent,
  buildMCPRegistrationPatch,
  createMCPRegistrationDraft,
  DisableAccessTokensConfirmDialog,
  DisableMCPConfirmDialog,
  formatMCPCountsSummary,
  hasMCPRegistrationChanges,
  isMCPFieldLocked,
  PurgeMCPConfirmDialog,
} from './ai-mcp';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useLocation: () => '/admin/ai',
}));

const DEFAULT_CIMD_ALLOWLIST = [
  'claude.ai',
  'chatgpt.com',
  'antigravity.google',
  'pi.dev',
  'https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json',
];

const DEFAULT_REDIRECT_ALLOWLIST = [
  'claude.ai',
  'chatgpt.com',
  'antigravity.google',
  'antigravity.google.com',
];

function makeMCPResource(overrides: Partial<MCPAdminResource> = {}): MCPAdminResource {
  const base: MCPAdminResource = {
    enabled: false,
    db_enabled: false,
    access_tokens_enabled: true,
    ceiling: emptyMCPPermissions(),
    ceiling_empty: true,
    max_tier: '',
    cimd_mode: 'allowlisted',
    dcr_mode: 'off',
    cimd_allowlist: [...DEFAULT_CIMD_ALLOWLIST],
    redirect_host_allowlist: [...DEFAULT_REDIRECT_ALLOWLIST],
    default_cimd_allowlist: [...DEFAULT_CIMD_ALLOWLIST],
    default_redirect_host_allowlist: [...DEFAULT_REDIRECT_ALLOWLIST],
    loopback_redirects_allowed: true,
    provenance: {
      enabled: { source: 'default', locked: false, managed_by_config: false },
      allow_mail_send: { source: 'default', locked: false, managed_by_config: false },
      max_tier: { source: 'default', locked: false, managed_by_config: false },
    },
    managed_fields: [],
    counts: {
      active_connections: 0,
      active_access_tokens: 0,
      enabled_users: 0,
      affected_users: 0,
    },
    https_proxy_warning: false,
  };
  return {
    ...base,
    ...overrides,
    provenance: {
      ...base.provenance,
      ...overrides.provenance,
    },
    counts: {
      ...base.counts,
      ...overrides.counts,
    },
  };
}

const adminUser = {
  id: 'admin-1',
  email: 'admin@example.test',
  is_admin: true,
  totp_enabled: false,
} as components['schemas']['UserProfileResponse'];

function renderMCPCard(resource: MCPAdminResource): string {
  const client = new QueryClient();
  client.setQueryData(['admin', 'ai', 'mcp', 'admin-1'], resource);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={adminUser}>
        <AdminAIMCPCard userID="admin-1" />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('Admin AI MCP card states', () => {
  it('renders clean setup-intro off state with Turn on MCP when MCP is off', () => {
    const html = renderMCPCard(makeMCPResource());
    expect(html).toContain('data-testid="admin-ai-mcp"');
    expect(html).toContain('AI assistants (MCP)');
    expect(html).toContain('data-testid="admin-mcp-off"');
    expect(html).toContain('data-testid="admin-mcp-turn-on"');
    expect(html).toContain('Turn on MCP');
    expect(html).not.toContain('data-testid="admin-mcp-on"');
    expect(html).not.toContain('data-testid="admin-mcp-matrix"');
    expect(html).not.toContain('data-testid="admin-mcp-https-warning"');
  });

  it('renders Managed by config off state with optional Purge stored credentials when config hides credentials', () => {
    const lockedOffNoCreds = makeMCPResource({
      enabled: false,
      managed_fields: ['enabled'],
      provenance: {
        enabled: { source: 'env', locked: true, managed_by_config: true },
        allow_mail_send: { source: 'default', locked: false, managed_by_config: false },
        max_tier: { source: 'default', locked: false, managed_by_config: false },
      },
    });
    const htmlNoCreds = renderMCPCard(lockedOffNoCreds);
    expect(htmlNoCreds).toContain('Managed by config');
    expect(htmlNoCreds).not.toContain('data-testid="admin-mcp-turn-on"');
    expect(htmlNoCreds).not.toContain('data-testid="admin-mcp-purge-btn"');

    const lockedOffWithCreds = makeMCPResource({
      ...lockedOffNoCreds,
      counts: { active_connections: 2, active_access_tokens: 1, enabled_users: 2, affected_users: 2 },
    });
    const htmlWithCreds = renderMCPCard(lockedOffWithCreds);
    expect(htmlWithCreds).toContain('data-testid="admin-mcp-purge-btn"');
    expect(htmlWithCreds).toContain('Purge stored credentials');
  });

  it('renders on state with all-zero ceiling notice, Allow Read-only, matrix, tokens toggle, and Advanced client registration', () => {
    const resource = makeMCPResource({
      enabled: true,
      db_enabled: true,
      ceiling: emptyMCPPermissions(),
      ceiling_empty: true,
      counts: { active_connections: 3, active_access_tokens: 2, enabled_users: 4, affected_users: 4 },
    });
    const html = renderMCPCard(resource);

    expect(html).toContain('data-testid="admin-mcp-on"');
    expect(html).toContain('data-testid="admin-mcp-status"');
    expect(html).toContain('MCP is on');
    expect(html).toContain('3 active connections · 2 access tokens · 4 Users enabled');
    expect(html).toContain('data-testid="admin-mcp-turn-off"');

    // All-zero ceiling notice with one-click Allow Read-only.
    expect(html).toContain('data-testid="admin-mcp-empty-ceiling"');
    expect(html).toContain('data-testid="admin-mcp-allow-readonly"');
    // Only one Allow Read-only button is rendered at a time to avoid duplicate controls.
    expect(html.match(/Allow Read-only/g)).toHaveLength(1);

    // 6-row permission matrix + explicit Save changes bar.
    expect(html).toContain('data-testid="admin-mcp-matrix"');
    expect(html).toContain('data-testid="admin-mcp-ceiling-save"');
    const saveBtn = html.match(/<button[^>]*data-testid="admin-mcp-ceiling-save"[^>]*>/);
    expect(saveBtn?.[0]).toContain('disabled=""');
    expect(html).not.toContain('data-testid="admin-mcp-ceiling-reset"');

    // Top-level MCP Access Tokens toggle.
    expect(html).toContain('data-testid="admin-mcp-access-tokens"');
    expect(html).toContain('data-testid="admin-mcp-access-tokens-toggle"');
    expect(html).toContain('role="switch"');

    // Expandable Advanced: Client registration <details>.
    expect(html).toContain('<details class="admin-mcp-advanced" data-testid="admin-mcp-advanced">');
    expect(html).toContain('<summary>Advanced: Client registration</summary>');
    expect(html).toContain('data-testid="admin_mcp_cimd_mode"');
    expect(html).toContain('data-testid="admin_mcp_dcr_mode"');
    expect(html).toContain('data-testid="admin-mcp-loopback-note"');
    expect(html).toContain('http://127.0.0.1');
    expect(html).toContain('data-testid="admin-mcp-cimd-allowlist"');
    expect(html).toContain('data-testid="admin-mcp-redirect-allowlist"');
    expect(html).toContain('https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json');
    expect(html).toContain('antigravity.google.com');
  });

  it('hides all-zero notice when ceiling is populated and renders matrix toolbar Allow Read-only', () => {
    const resource = makeMCPResource({
      enabled: true,
      db_enabled: true,
      ceiling: setPermissionCell(readOnlyMCPPermissions(), 'notes', 'write', true),
      ceiling_empty: false,
    });
    const html = renderMCPCard(resource);
    expect(html).not.toContain('data-testid="admin-mcp-empty-ceiling"');
    expect(html).toContain('data-testid="mcp-allow-readonly"');
  });

  it('renders Managed by config lock badges for enabled, allow_mail_send, and max_tier and inline HTTPS warning', () => {
    const resource = makeMCPResource({
      enabled: true,
      db_enabled: false,
      max_tier: 'read',
      ceiling: readOnlyMCPPermissions(),
      ceiling_empty: false,
      managed_fields: ['enabled', 'allow_mail_send', 'max_tier'],
      provenance: {
        enabled: { source: 'env', locked: true, managed_by_config: true },
        allow_mail_send: { source: 'toml', locked: true, managed_by_config: true },
        max_tier: { source: 'env', locked: true, managed_by_config: true },
      },
      https_proxy_warning: true,
      https_proxy_warning_message: 'Configure OUTPOST_TRUSTED_PROXIES for HTTPS reverse proxy.',
    });
    const html = renderMCPCard(resource);

    expect(html).toContain('data-testid="mcp-lock-enabled"');
    expect(html).toContain('data-testid="mcp-lock-max-tier"');
    expect(html).toContain('data-testid="mcp-lock-allow-mail-send"');
    expect(html.match(/Managed by config/g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).not.toContain('data-testid="admin-mcp-turn-off"');
    expect(html).toContain('data-testid="admin-mcp-https-warning"');
    expect(html).toContain('Configure OUTPOST_TRUSTED_PROXIES for HTTPS reverse proxy.');
  });

  it('shows non-config max_tier cap without Managed by config badge', () => {
    const resource = makeMCPResource({
      enabled: true,
      db_enabled: true,
      max_tier: 'none',
      ceiling: emptyMCPPermissions(),
      ceiling_empty: true,
    });
    const html = renderMCPCard(resource);
    expect(html).toContain('data-testid="mcp-lock-max-tier"');
    expect(html).toContain('Max tier capped at <strong>None</strong>');
    expect(html).toContain('Max tier is set to None.');
    expect(html).not.toContain('Managed by config');
  });
});

describe('Native <dialog> confirmation modals (modern-web-guidance)', () => {
  it('renders Instance MCP turn-off confirmation with live connection, token, and affected User counts and no redundant ARIA', () => {
    const html = renderToStaticMarkup(
      <DisableMCPConfirmDialog
        counts={{ active_connections: 5, active_access_tokens: 3, enabled_users: 4, affected_users: 4 }}
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="admin-mcp-disable-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).not.toContain('data-testid="admin-mcp-stale-counts-note"');
    expect(html).toContain('Active MCP Connections:</strong> 5');
    expect(html).toContain('Active MCP Access Tokens:</strong> 3');
    expect(html).toContain('Affected Users:</strong> 4');
    expect(html).toContain('Mail Outbox');
  });

  it('renders stale-counts warning when live count refresh fails before opening confirmation dialog', () => {
    const disableHtml = renderToStaticMarkup(
      <DisableMCPConfirmDialog
        counts={{ active_connections: 1, active_access_tokens: 0, enabled_users: 1, affected_users: 1 }}
        countsStale
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(disableHtml).toContain('data-testid="admin-mcp-stale-counts-note"');

    const tokensHtml = renderToStaticMarkup(
      <DisableAccessTokensConfirmDialog
        activeAccessTokens={2}
        countsStale
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(tokensHtml).toContain('data-testid="admin-mcp-stale-counts-note"');
  });

  it('renders MCP Access Tokens turn-off confirmation with live active token count and no redundant ARIA', () => {
    const html = renderToStaticMarkup(
      <DisableAccessTokensConfirmDialog activeAccessTokens={7} onConfirm={() => {}} close={() => {}} />,
    );
    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="admin-mcp-disable-tokens-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).toContain('Active MCP Access Tokens:</strong> 7');
  });

  it('renders Purge stored credentials confirmation dialog with stored counts', () => {
    const html = renderToStaticMarkup(
      <PurgeMCPConfirmDialog
        counts={{ active_connections: 2, active_access_tokens: 1, enabled_users: 1, affected_users: 2 }}
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('data-testid="admin-mcp-purge-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).toContain('Stored MCP Connections:</strong> 2');
    expect(html).toContain('Stored MCP Access Tokens:</strong> 1');
    expect(html).toContain('Affected Users:</strong> 2');
  });
});

describe('Admin MCP registration patch builder and helpers', () => {
  it('builds minimal registration patches and never combines allowlist replacement with restore_default flags', () => {
    const resource = makeMCPResource({ enabled: true });
    const baseDraft = createMCPRegistrationDraft(resource);
    expect(hasMCPRegistrationChanges(resource, baseDraft)).toBe(false);
    expect(buildMCPRegistrationPatch(resource, baseDraft)).toBeNull();

    // Changing only DCR mode emits only dcr_mode.
    const dcrDraft = { ...baseDraft, dcrMode: 'allowlisted' as const };
    expect(buildMCPRegistrationPatch(resource, dcrDraft)).toEqual({ dcr_mode: 'allowlisted' });

    // Editing CIMD allowlist emits cimd_allowlist without restore flag.
    const addedCIMD = { ...baseDraft, cimdAllowlist: [...DEFAULT_CIMD_ALLOWLIST, 'agent.example.com'] };
    expect(buildMCPRegistrationPatch(resource, addedCIMD)).toEqual({
      cimd_allowlist: [...DEFAULT_CIMD_ALLOWLIST, 'agent.example.com'],
    });

    // Restoring defaults emits ONLY restore_default_* (never both fields together).
    const restored = {
      ...baseDraft,
      cimdAllowlist: [...DEFAULT_CIMD_ALLOWLIST],
      restoreDefaultCIMD: true,
      redirectHostAllowlist: [...DEFAULT_REDIRECT_ALLOWLIST],
      restoreDefaultRedirect: true,
    };
    expect(buildMCPRegistrationPatch(resource, restored)).toEqual({
      restore_default_cimd_allowlist: true,
      restore_default_redirect_host_allowlist: true,
    });
  });

  it('formats counts with singular/plural grammar and detects config locks from provenance and managed_fields', () => {
    expect(
      formatMCPCountsSummary({ active_connections: 1, active_access_tokens: 1, enabled_users: 1, affected_users: 1 }),
    ).toBe('1 active connection · 1 access token · 1 User enabled');
    expect(
      formatMCPCountsSummary({ active_connections: 0, active_access_tokens: 2, enabled_users: 3, affected_users: 3 }),
    ).toBe('0 active connections · 2 access tokens · 3 Users enabled');

    const lockedResource = makeMCPResource({
      managed_fields: ['max_tier'],
      provenance: {
        enabled: { source: 'default', locked: false, managed_by_config: false },
        allow_mail_send: { source: 'toml', locked: true, managed_by_config: true },
        max_tier: { source: 'env', locked: true, managed_by_config: true },
      },
    });
    expect(isMCPFieldLocked(lockedResource, 'enabled')).toBe(false);
    expect(isMCPFieldLocked(lockedResource, 'allow_mail_send')).toBe(true);
    expect(isMCPFieldLocked(lockedResource, 'max_tier')).toBe(true);
  });

  it('renders loopback disabled note when both CIMD and DCR are off', () => {
    const resource = makeMCPResource({
      enabled: true,
      cimd_mode: 'off',
      dcr_mode: 'off',
      loopback_redirects_allowed: false,
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <StepUpProvider user={adminUser}>
          <AdminAIMCPCardContent
            resource={resource}
            onUpdated={() => {}}
            refreshLiveResource={async () => resource}
          />
        </StepUpProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('Loopback redirects are disabled while both CIMD and DCR are off.');
  });
});
