import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MailAccount } from './mail';
import { MailAuthFilterRow } from './mail-account-details';

function makeAccount(): MailAccount {
  return {
    id: 'mac_1',
    name: 'DreamHost',
    email: 'andrew@example.test',
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    state: 'ready',
    imap_host: 'imap.dreamhost.com',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'andrew@example.test',
    has_pinned_cert: false,
    has_smtp: true,
    saves_sent_mail: false,
    local_copy_window: '90d',
    search_all_mail: false,
    include_in_all_inboxes: true,
    plain_text_default: false,
    smtp_max_message_bytes: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    etag: 'W/"mac_1:1"',
    auth_filter: {
      status: 'learned',
      learned_hostname: 'inbound.mailchannels.net',
      learned_at: '2026-12-16T12:00:00Z',
      agreement_count: 10,
      agreed_domain_count: 3,
    },
  };
}

describe('MailAuthFilterRow', () => {
  it('renders the single learned filter hostname and a Reset button', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MailAuthFilterRow userID="usr_1" account={makeAccount()} hostname="inbound.mailchannels.net" />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="mail-auth-filter-row"');
    expect(html).toContain('Sender checks');
    expect(html).toContain('<code>inbound.mailchannels.net</code>');
    expect(html).toContain('(learned)');
    expect(html).toContain('data-testid="mail-auth-filter-reset"');
    expect(html).toContain('>Reset</button>');
  });
});
