import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  UNREADABLE_CREDENTIALS_MESSAGE,
  createAuthStore,
  createMemoryAuthStoreBridge,
  evaluateProtocolCompatibility,
  type AppProtocolPolicy,
  type BrowserOAuthResult,
  type DiscoverInstanceOptions,
  type InstanceDiscoveryResult,
  type MobilePairingExchangeResult,
} from '@/auth';
import { ThemeProvider } from '@/theme';

import {
  AppTooOldScreen,
  CompatibilityBanner,
  QrPairingScannerScreen,
  ServerTooOldScreen,
  SignInFlowScreen,
  SignedInCompatibilityBanner,
  UnreadableCredentialsScreen,
  type ScannerCameraProps,
} from './index';

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

async function renderWithTheme(ui: React.ReactElement, mode: 'light' | 'dark' = 'light') {
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

function makeFakeCamera(scannedPayload: string) {
  return function FakeCamera({ onBarcodeScanned }: ScannerCameraProps) {
    return (
      <View testID="fake-camera-view">
        <Pressable
          testID="fake-camera-scan-trigger"
          onPress={() => onBarcodeScanned({ data: scannedPayload })}
        >
          <Text>Simulate QR scan</Text>
        </Pressable>
      </View>
    );
  };
}

describe('Auth screens (Flat Architectural)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refuses http:// on the Instance address screen with a clear plain-English explanation', async () => {
    const discoverMock = jest.fn();
    await renderWithTheme(
      <SignInFlowScreen
        discoverImpl={discoverMock as unknown as (
          raw: string,
          opts?: DiscoverInstanceOptions,
        ) => Promise<InstanceDiscoveryResult>}
      />,
    );

    const input = screen.getByTestId('auth-instance-input');
    await fireEvent.changeText(input, 'http://outpost.local');
    await fireEvent.press(screen.getByTestId('auth-continue-button'));

    await waitFor(() => {
      expect(screen.getByTestId('auth-discovery-error')).toBeTruthy();
    });
    expect(screen.getByTestId('auth-discovery-error-title').props.children).toMatch(/HTTPS/i);
    expect(screen.getByTestId('auth-discovery-error-message').props.children).toMatch(/https:\/\//i);
    expect(discoverMock).not.toHaveBeenCalled();
  });

  it('shows untrusted certificate and unreachable feedback cleanly on discovery errors', async () => {
    const discoverImpl = jest
      .fn<Promise<InstanceDiscoveryResult>, [string]>()
      .mockResolvedValueOnce({
        status: 'untrusted_cert',
        instanceUrl: 'https://selfsigned.example.com',
        message: 'This Instance’s HTTPS certificate is not trusted by this device.',
      })
      .mockResolvedValueOnce({
        status: 'unreachable',
        instanceUrl: 'https://offline.example.com',
        message: 'Could not reach this Instance.',
      });

    await renderWithTheme(<SignInFlowScreen discoverImpl={discoverImpl} />);

    await fireEvent.changeText(screen.getByTestId('auth-instance-input'), 'selfsigned.example.com');
    await fireEvent.press(screen.getByTestId('auth-continue-button'));

    await waitFor(() => {
      expect(screen.getByTestId('auth-discovery-error-title').props.children).toMatch(
        /certificate/i,
      );
    });

    await fireEvent.changeText(screen.getByTestId('auth-instance-input'), 'offline.example.com');
    await fireEvent.press(screen.getByTestId('auth-continue-button'));

    await waitFor(() => {
      expect(screen.getByTestId('auth-discovery-error-title').props.children).toMatch(/reach/i);
    });
  });

  it('transitions to ServerTooOldScreen naming the required minimum Outpost server version', async () => {
    const policy: AppProtocolPolicy = {
      protocolRevision: 3,
      minServerProtocolRevision: 2,
      warnServerProtocolRevision: 3,
      minRequiredServerVersion: '1.3.0',
    };
    const compatibility = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 1,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 1,
        serverVersion: '1.0.2',
      },
      policy,
    );

    const discoverImpl = jest.fn<Promise<InstanceDiscoveryResult>, [string]>().mockResolvedValue({
      status: 'server_too_old',
      instanceUrl: 'https://old.example.com',
      meta: {
        instanceName: 'Old Instance',
        serverVersion: '1.0.2',
        apiVersion: '1',
        mobileProtocolRevision: 1,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 1,
        capabilities: [],
        initialized: true,
        loginModes: ['built_in'],
        oidcAvailable: false,
        issuer: 'https://old.example.com',
        oauth: {
          authorizationEndpoint: 'https://old.example.com/api/v1/oauth/authorize',
          tokenEndpoint: 'https://old.example.com/api/v1/oauth/token',
          revocationEndpoint: 'https://old.example.com/api/v1/oauth/revoke',
        },
      },
      compatibility,
      requiredServerVersion: '1.3.0',
      serverVersion: '1.0.2',
      message:
        'This Instance is running Outpost 1.0.2, which is too old. Ask your Admin to update to Outpost 1.3.0 or later.',
    });

    await renderWithTheme(<SignInFlowScreen discoverImpl={discoverImpl} />);

    await fireEvent.changeText(screen.getByTestId('auth-instance-input'), 'old.example.com');
    await fireEvent.press(screen.getByTestId('auth-continue-button'));

    await waitFor(() => {
      expect(screen.getByTestId('auth-server-too-old-screen')).toBeTruthy();
    });
    expect(screen.getByText('Outpost 1.3.0 or later')).toBeTruthy();
    expect(screen.getByText('Outpost 1.0.2')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('auth-change-instance-button'));
    expect(screen.getByTestId('auth-instance-input')).toBeTruthy();
  });

  it('shows AppTooOldScreen reassuring the User that local data is preserved without wiping', async () => {
    const onOpenStore = jest.fn();
    const onRetry = jest.fn();

    await renderWithTheme(
      <AppTooOldScreen
        instanceUrl="https://new.example.com"
        serverVersion="2.0.0"
        onOpenStore={onOpenStore}
        onRetry={onRetry}
      />,
      'dark',
    );

    expect(screen.getByTestId('auth-app-too-old-screen')).toBeTruthy();
    expect(screen.getByText(/Your local data stays safe/i)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-open-store-button'));
    expect(onOpenStore).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('auth-retry-compatibility-button'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows User "Update Outpost soon" banner and Admin-only "Instance needs updating soon" notice', async () => {
    const policy: AppProtocolPolicy = {
      protocolRevision: 4,
      minServerProtocolRevision: 2,
      warnServerProtocolRevision: 3,
      minRequiredServerVersion: '1.2.0',
    };

    const appWarn = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 6,
        minMobileProtocolRevision: 4,
        warnMobileProtocolRevision: 5,
        serverVersion: '1.6.0',
      },
      policy,
    );

    const { rerender } = await renderWithTheme(
      <CompatibilityBanner compatibility={appWarn} isSignedIn isAdmin={false} />,
    );
    expect(screen.getByTestId('auth-compatibility-banner-app_update_soon')).toBeTruthy();
    expect(screen.getByText(/Update Outpost soon/i)).toBeTruthy();

    const serverWarn = evaluateProtocolCompatibility(
      {
        mobileProtocolRevision: 2,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 2,
        serverVersion: '1.2.0',
      },
      policy,
    );

    // Non-admin does NOT see the Admin server notice
    await rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <CompatibilityBanner compatibility={serverWarn} isSignedIn isAdmin={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('auth-compatibility-banner-server_update_soon')).toBeNull();

    // Signed-in Admin DOES see the Admin server notice
    await rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <CompatibilityBanner compatibility={serverWarn} isSignedIn isAdmin />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('auth-compatibility-banner-server_update_soon')).toBeTruthy();
    expect(screen.getByText(/Instance needs updating soon/i)).toBeTruthy();
  });

  it('renders ready sign-in choices (Browser PKCE + Mobile Pairing QR) and completes Browser PKCE sign-in', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const onSignedIn = jest.fn();

    const compatibility = evaluateProtocolCompatibility({
      mobileProtocolRevision: 1,
      minMobileProtocolRevision: 1,
      warnMobileProtocolRevision: 2,
      serverVersion: '1.1.0',
    });

    const discoverImpl = jest.fn<Promise<InstanceDiscoveryResult>, [string]>().mockResolvedValue({
      status: 'ready',
      instanceUrl: 'https://outpost.example.com',
      meta: {
        instanceName: 'Studio Outpost',
        serverVersion: '1.1.0',
        apiVersion: '1',
        mobileProtocolRevision: 1,
        minMobileProtocolRevision: 1,
        warnMobileProtocolRevision: 2,
        capabilities: ['mobile_oauth', 'mobile_pairing'],
        initialized: true,
        loginModes: ['built_in'],
        oidcAvailable: false,
        issuer: 'https://outpost.example.com',
        oauth: {
          authorizationEndpoint: 'https://outpost.example.com/api/v1/oauth/authorize',
          tokenEndpoint: 'https://outpost.example.com/api/v1/oauth/token',
          revocationEndpoint: 'https://outpost.example.com/api/v1/oauth/revoke',
        },
      },
      compatibility,
      capabilities: {
        list: ['mobile_oauth', 'mobile_pairing'],
        has: (cap) => cap === 'mobile_oauth' || cap === 'mobile_pairing',
        hasAll: () => true,
        hasAny: () => true,
        canUseBrowserOAuth: () => true,
        canUseMobilePairing: () => true,
        canUseUnifiedDevices: () => false,
      },
    });

    const browserOAuthImpl = jest
      .fn<Promise<BrowserOAuthResult>, [unknown]>()
      .mockResolvedValue({
        status: 'signed_in',
        record: {
          instanceUrl: 'https://outpost.example.com',
          clientId: 'outpost-mobile',
          familyId: 'oaf_01UI',
          refreshToken: 'rt_ui',
          accessToken: 'at_ui',
          accessExpiresAt: new Date(BASE_TIME_MS + 900 * 1000).toISOString(),
          pendingAttemptId: null,
        },
      });

    await renderWithTheme(
      <SignInFlowScreen
        store={store}
        discoverImpl={discoverImpl}
        browserOAuthImpl={browserOAuthImpl}
        onSignedIn={onSignedIn}
      />,
    );

    await fireEvent.changeText(screen.getByTestId('auth-instance-input'), 'outpost.example.com');
    await fireEvent.press(screen.getByTestId('auth-continue-button'));

    await waitFor(() => {
      expect(screen.getByTestId('auth-method-choice-screen')).toBeTruthy();
    });
    expect(screen.getByTestId('auth-discovered-instance-name').props.children).toBe('Studio Outpost');
    expect(screen.getByTestId('auth-discovered-instance-url').props.children).toBe(
      'https://outpost.example.com',
    );
    expect(screen.getByTestId('auth-compatibility-banner-app_update_soon')).toBeTruthy();
    expect(screen.getByTestId('auth-browser-signin-button')).toBeTruthy();
    expect(screen.getByTestId('auth-open-qr-scanner-button')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('auth-browser-signin-button'));

    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(browserOAuthImpl).toHaveBeenCalledTimes(1);
  });

  it('redeems a scanned Mobile Pairing QR code directly over HTTPS and shows permission prompt when camera is denied', async () => {
    const requestPermission = jest.fn().mockResolvedValue({ granted: true });

    const { rerender } = await renderWithTheme(
      <QrPairingScannerScreen
        permissionGranted={false}
        onRequestPermission={requestPermission}
        onBack={jest.fn()}
      />,
    );

    expect(screen.getByTestId('auth-qr-permission-prompt')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-qr-grant-camera-button'));
    expect(requestPermission).toHaveBeenCalledTimes(1);

    const payload = JSON.stringify({
      version: 1,
      instance_url: 'https://outpost.example.com',
      code: 'op_pair_scan_123',
      expires_at: new Date(BASE_TIME_MS + 60_000).toISOString(),
    });
    const redeemQrImpl = jest
      .fn<Promise<MobilePairingExchangeResult>, [string]>()
      .mockResolvedValue({
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.com',
        record: {
          instanceUrl: 'https://outpost.example.com',
          clientId: 'outpost-mobile',
          familyId: 'oaf_01QR',
          refreshToken: 'rt_qr',
          accessToken: 'at_qr',
          accessExpiresAt: new Date(BASE_TIME_MS + 900 * 1000).toISOString(),
          pendingAttemptId: null,
        },
      });
    const onSignedIn = jest.fn();

    await rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <QrPairingScannerScreen
            permissionGranted
            CameraComponent={makeFakeCamera(payload)}
            redeemQrImpl={redeemQrImpl}
            onSignedIn={onSignedIn}
            onBack={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-qr-scanner-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('fake-camera-scan-trigger'));

    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(redeemQrImpl).toHaveBeenCalledWith(payload);
  });

  it('renders UnreadableCredentialsScreen with clean "please sign in again" copy', async () => {
    const onSignInAgain = jest.fn();
    await renderWithTheme(<UnreadableCredentialsScreen onSignInAgain={onSignInAgain} />);

    expect(screen.getByTestId('auth-unreadable-credentials-screen')).toBeTruthy();
    expect(screen.getByText('Please sign in again')).toBeTruthy();
    expect(screen.getByText(UNREADABLE_CREDENTIALS_MESSAGE)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-sign-in-again-button'));
    expect(onSignInAgain).toHaveBeenCalledTimes(1);
  });

  it('renders standalone ServerTooOldScreen with server version details', async () => {
    const onChangeInstance = jest.fn();
    await renderWithTheme(
      <ServerTooOldScreen
        instanceUrl="https://old.example.com"
        serverVersion="1.0.2"
        requiredServerVersion="1.2.0"
        onChangeInstance={onChangeInstance}
      />,
    );

    expect(screen.getByTestId('auth-server-too-old-screen')).toBeTruthy();
    expect(screen.getByText('Outpost 1.2.0 or later')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-change-instance-button'));
    expect(onChangeInstance).toHaveBeenCalledTimes(1);
  });

  it('recovers cleanly with Scan again when QR redemption throws unexpectedly', async () => {
    const payload = JSON.stringify({
      version: 1,
      instance_url: 'https://outpost.example.com',
      code: 'op_pair_throw',
      expires_at: new Date(BASE_TIME_MS + 60_000).toISOString(),
    });
    const redeemQrImpl = jest.fn().mockRejectedValueOnce(new Error('Unexpected TLS crash'));

    await renderWithTheme(
      <QrPairingScannerScreen
        permissionGranted
        CameraComponent={makeFakeCamera(payload)}
        redeemQrImpl={redeemQrImpl}
        onBack={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('fake-camera-scan-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('auth-qr-error')).toBeTruthy();
    });
    expect(screen.getByTestId('auth-qr-scan-again-button')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-qr-scan-again-button'));
    expect(screen.queryByTestId('auth-qr-error')).toBeNull();
  });

  it('renders SignedInCompatibilityBanner for signed-in Admins only on server warnings', async () => {
    const { rerender } = await renderWithTheme(
      <SignedInCompatibilityBanner
        sessionState={{
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.com',
          familyId: 'oaf_1',
          isAdmin: false,
          protocolStatus: 'warn_server_update_soon',
          capabilities: [],
        }}
      />,
    );
    expect(screen.queryByTestId('auth-compatibility-banner-server_update_soon')).toBeNull();

    await rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SignedInCompatibilityBanner
            sessionState={{
              status: 'signed_in',
              instanceUrl: 'https://outpost.example.com',
              familyId: 'oaf_1',
              isAdmin: true,
              protocolStatus: 'warn_server_update_soon',
              capabilities: [],
            }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('auth-compatibility-banner-server_update_soon')).toBeTruthy();
  });
});
