import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { components } from '../api/schema';
import { StepUpProvider } from '../account/step-up';
import { MobilePairingDialog } from './security';

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ title, testID, children }: { title: string; testID: string; children: React.ReactNode }) => (
    <div role="dialog" data-testid={testID} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));

const testUser = {
  id: 'usr_1',
  email: 'admin@example.test',
  display_name: 'Admin',
  is_admin: true,
  totp_enabled: false,
} as components['schemas']['UserProfileResponse'];

function renderPairingDialog(nowMs: number, expiresAt: string): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={testUser}>
        <MobilePairingDialog
          userID={testUser.id}
          initialPairing={{
            version: 1,
            instance_url: 'https://outpost.example.test',
            code: 'pair-code-store-links-test',
            expires_at: expiresAt,
          }}
          initialDeadlineMs={Date.parse(expiresAt)}
          close={() => {}}
          finalFocus={{ current: null }}
          now={() => nowMs}
        />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('MobilePairingDialog store links', () => {
  it('renders App Store and Google Play download links beside the active pairing QR code', () => {
    const baseMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const html = renderPairingDialog(baseMs, new Date(baseMs + 120_000).toISOString());

    expect(html).toContain('data-testid="mobile-pairing-qr"');
    expect(html).toContain('data-testid="mobile-pairing-stores"');
    expect(html).toContain('data-testid="mobile-pairing-app-store"');
    expect(html).toContain('href="https://apps.apple.com/app/id6850414235"');
    expect(html).toContain('App Store');
    expect(html).toContain('data-testid="mobile-pairing-google-play"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost"');
    expect(html).toContain('Google Play');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('keeps App Store and Google Play download links available when the pairing code expires', () => {
    const baseMs = Date.UTC(2026, 11, 20, 12, 5, 0);
    const html = renderPairingDialog(baseMs, new Date(baseMs - 60_000).toISOString());

    expect(html).toContain('data-testid="mobile-pairing-expired"');
    expect(html).toContain('href="https://apps.apple.com/app/id6850414235"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost"');
  });
});
