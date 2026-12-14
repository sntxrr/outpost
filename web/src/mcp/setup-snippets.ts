export type MCPQuickSetupClientID =
  | 'claude-ai'
  | 'claude-code'
  | 'chatgpt'
  | 'codex'
  | 'antigravity'
  | 'hermes'
  | 'openclaw'
  | 'pi';

export type MCPQuickSetupClient = {
  readonly id: MCPQuickSetupClientID;
  readonly label: string;
  readonly authLabel: 'OAuth 2.1' | 'OAuth 2.1 or Access token' | 'Access token';
  readonly instructions: string;
  readonly snippetLabel: string;
  readonly snippet: string;
};

const FALLBACK_ENDPOINT = 'https://outpost.example.com/mcp';

/**
 * Resolves the canonical `/mcp` endpoint URL for display and quick-setup
 * snippets. If the API returned a relative path (`/mcp`), prepends `fallbackOrigin`.
 */
export function resolveMCPEndpointURL(endpointURL?: string, fallbackOrigin?: string): string {
  const trimmed = (endpointURL ?? '').trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.replace(/\/+$/, '');
  }
  const origin = (fallbackOrigin ?? '').trim().replace(/\/+$/, '');
  if (trimmed.startsWith('/')) {
    return origin ? `${origin}${trimmed}` : trimmed;
  }
  if (trimmed) {
    return trimmed;
  }
  return origin ? `${origin}/mcp` : FALLBACK_ENDPOINT;
}

function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteTOMLString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Builds tabbed quick-setup configuration snippets for all supported MCP
 * clients using the Instance's canonical `/mcp` endpoint URL.
 */
export function buildMCPQuickSetupSnippets(endpointURL: string): readonly MCPQuickSetupClient[] {
  const url = resolveMCPEndpointURL(endpointURL);
  const quotedShellURL = quoteShellArg(url);
  const quotedTOMLURL = quoteTOMLString(url);

  return [
    {
      id: 'claude-ai',
      label: 'Claude.ai',
      authLabel: 'OAuth 2.1',
      instructions:
        'Open Claude.ai → Settings → Connectors → Add custom connector, paste your Outpost MCP endpoint URL, and sign in to authorize.',
      snippetLabel: 'Claude.ai connector URL',
      snippet: url,
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      authLabel: 'OAuth 2.1',
      instructions:
        'Register Outpost as a remote Streamable HTTP MCP server, then run /mcp in Claude Code to complete OAuth sign-in.',
      snippetLabel: 'Claude Code CLI command',
      snippet: `claude mcp add --transport http outpost ${quotedShellURL}`,
    },
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      authLabel: 'OAuth 2.1',
      instructions:
        'Open ChatGPT → Settings → Apps & Connectors → Create connector, paste your Outpost MCP endpoint URL, and choose OAuth authentication.',
      snippetLabel: 'ChatGPT connector URL',
      snippet: url,
    },
    {
      id: 'codex',
      label: 'Codex',
      authLabel: 'OAuth 2.1 or Access token',
      instructions:
        'Add Outpost to ~/.codex/config.toml (or run codex mcp add outpost --url …). Codex uses OAuth by default, or uncomment bearer_token_env_var for an MCP Access Token.',
      snippetLabel: 'Codex config.toml snippet',
      snippet: [
        '[mcp_servers.outpost]',
        `url = ${quotedTOMLURL}`,
        '# Optional: use an MCP Access Token instead of OAuth:',
        '# bearer_token_env_var = "OUTPOST_MCP_TOKEN"',
      ].join('\n'),
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      authLabel: 'OAuth 2.1 or Access token',
      instructions:
        'Add Outpost to your Antigravity mcp_config.json file to connect with OAuth 2.1. To use a static MCP Access Token instead, add "headers": { "Authorization": "Bearer op_mcp_…" }.',
      snippetLabel: 'Antigravity mcp_config.json snippet',
      snippet: JSON.stringify(
        {
          mcpServers: {
            outpost: {
              serverUrl: url,
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'hermes',
      label: 'Hermes Agent',
      authLabel: 'OAuth 2.1 or Access token',
      instructions:
        'Add Outpost to Hermes Agent’s config.yaml. Hermes supports Outpost OAuth 2.1 (CIMD) out of the box; uncomment headers to use a static MCP Access Token for headless runs.',
      snippetLabel: 'Hermes Agent config.yaml snippet',
      snippet: [
        'mcp_servers:',
        '  outpost:',
        `    url: ${quotedTOMLURL}`,
        '    # Optional: use an MCP Access Token instead of OAuth:',
        '    # headers:',
        '    #   Authorization: "Bearer ${OUTPOST_MCP_TOKEN}"',
      ].join('\n'),
    },
    {
      id: 'openclaw',
      label: 'OpenClaw',
      authLabel: 'Access token',
      instructions:
        'Create an MCP Access Token above, store it in OUTPOST_MCP_TOKEN, and add Outpost as a Streamable HTTP MCP server in OpenClaw.',
      snippetLabel: 'OpenClaw MCP server JSON',
      snippet: JSON.stringify(
        {
          mcpServers: {
            outpost: {
              transport: 'streamable-http',
              url,
              headers: {
                Authorization: 'Bearer ${OUTPOST_MCP_TOKEN}',
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'pi',
      label: 'Pi',
      authLabel: 'OAuth 2.1 or Access token',
      instructions:
        'Add Outpost to Pi’s MCP configuration to connect with OAuth 2.1. For headless runs with an MCP Access Token, add "headers": { "Authorization": "Bearer op_mcp_…" }.',
      snippetLabel: 'Pi MCP server JSON',
      snippet: JSON.stringify(
        {
          mcpServers: {
            outpost: {
              url,
            },
          },
        },
        null,
        2,
      ),
    },
  ] as const;
}
