import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import {
  CAPABILITY_MIN_SERVER_VERSION,
  MOBILE_CAPABILITIES,
} from '../auth';
import { ThemeProvider } from '../theme';
import { CapabilityGateNotice } from './CapabilityGateNotice';
import { RootProviders } from './root-providers';
import type { AuthSessionProvider } from './contracts';

function makeSignedInSession(capabilities: readonly string[]): AuthSessionProvider {
  return {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.test',
      familyId: 'oaf_cap',
      userId: 'usr_1',
      isAdmin: false,
      protocolStatus: 'compatible',
      capabilities,
    },
    getAccessToken: () => 'tok_test',
    refreshSession: async () => ({ status: 'transient_error', error: new Error('unused') }),
    signOut: async () => undefined,
  };
}

describe('CapabilityGateNotice (ADR-0037)', () => {
  it('renders "Needs Outpost server X or later" and blocks child control when capability is missing', async () => {
    const expectedVersion = CAPABILITY_MIN_SERVER_VERSION[MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES];

    await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
        <CapabilityGateNotice
          capability={MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES}
          capabilities={[MOBILE_CAPABILITIES.MOBILE_OAUTH]}
          featureLabel="Synced swipe actions"
        >
          <Text testID="gated-control">Swipe Picker</Text>
        </CapabilityGateNotice>
      </ThemeProvider>,
    );

    expect(screen.queryByTestId('gated-control')).toBeNull();
    const notice = screen.getByTestId('capability-gate-notice-mail_swipe_preferences');
    expect(notice).toBeTruthy();
    expect(screen.getByText('Synced swipe actions')).toBeTruthy();
    expect(screen.getByText(`Needs Outpost server ${expectedVersion} or later`)).toBeTruthy();
  });

  it('renders children directly when capability is present', async () => {
    await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
        <CapabilityGateNotice
          capability={MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS}
          capabilities={[MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS]}
        >
          <Text testID="color-picker-control">Color Swatches</Text>
        </CapabilityGateNotice>
      </ThemeProvider>,
    );

    expect(screen.getByTestId('color-picker-control')).toBeTruthy();
    expect(screen.queryByTestId('capability-gate-notice-address_book_colors')).toBeNull();
  });

  it('reads signed-in capabilities from CoreRuntime when capabilities prop is omitted', async () => {
    const missingView = await render(
      <RootProviders authSession={makeSignedInSession([MOBILE_CAPABILITIES.MOBILE_OAUTH])}>
        <CapabilityGateNotice
          capability={MOBILE_CAPABILITIES.UNIFIED_CONTACTS}
          minServerVersion="1.2.0"
        >
          <Text testID="unified-contacts-control">All Contacts</Text>
        </CapabilityGateNotice>
      </RootProviders>,
    );

    expect(screen.queryByTestId('unified-contacts-control')).toBeNull();
    expect(screen.getByText('Needs Outpost server 1.2.0 or later')).toBeTruthy();
    await missingView.unmount();

    await render(
      <RootProviders authSession={makeSignedInSession([MOBILE_CAPABILITIES.UNIFIED_CONTACTS])}>
        <CapabilityGateNotice capability={MOBILE_CAPABILITIES.UNIFIED_CONTACTS}>
          <Text testID="unified-contacts-control">All Contacts</Text>
        </CapabilityGateNotice>
      </RootProviders>,
    );

    expect(screen.getByTestId('unified-contacts-control')).toBeTruthy();
  });

  it('renders standalone inline notice without children when a caller replaces a control directly', async () => {
    await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="dark" initialSurface="inset">
        <CapabilityGateNotice
          capability={MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY}
          minServerVersion="1.2.0"
          variant="inline"
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('capability-gate-notice-mail_draft_idempotency')).toBeTruthy();
    expect(screen.getByText('Needs Outpost server 1.2.0 or later')).toBeTruthy();
  });
});
