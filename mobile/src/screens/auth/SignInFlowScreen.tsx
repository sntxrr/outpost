import {
  AlertCircle,
  ArrowRight,
  Globe,
  Lock,
  QrCode,
  ShieldAlert,
} from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  discoverInstance,
  normalizeInstanceAddress,
  signInWithBrowserOAuth,
  type AppProtocolPolicy,
  type BrowserOAuthResult,
  type DiscoverInstanceOptions,
  type InstanceDiscoveryResult,
  type MobilePairingExchangeResult,
  type OutpostAuthStore,
  type SignInRefusedReason,
  type SignInWithBrowserOAuthOptions,
} from '@/auth';
import type { AuthCredentialRecord } from '@/core';
import { OutpostMark } from '@/navigation';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

import { CompatibilityBanner } from './CompatibilityBanner';
import { AppTooOldScreen, ServerTooOldScreen } from './CompatibilityBlockScreen';
import {
  QrPairingScannerScreen,
  type ScannerCameraProps,
} from './QrPairingScannerScreen';
import { UnreadableCredentialsScreen } from './UnreadableCredentialsScreen';

type ReadyDiscovery = Extract<InstanceDiscoveryResult, { status: 'ready' }>;
type ServerTooOldInfo = {
  readonly instanceUrl: string;
  readonly serverVersion?: string;
  readonly requiredServerVersion: string;
  readonly message: string;
};
type AppTooOldInfo = {
  readonly instanceUrl?: string;
  readonly serverVersion?: string;
  readonly minMobileProtocolRevision?: number;
  readonly message?: string;
};

type DiscoveryErrorInfo = {
  readonly status: 'insecure_http' | 'invalid_url' | 'unreachable' | 'untrusted_cert' | 'not_outpost';
  readonly title: string;
  readonly message: string;
  readonly suggestedHttpsUrl?: string;
};

type FlowStep =
  | { readonly kind: 'address' }
  | { readonly kind: 'choose_method'; readonly discovery: ReadyDiscovery }
  | { readonly kind: 'qr_scanner'; readonly returnTo: 'address' | ReadyDiscovery }
  | { readonly kind: 'server_too_old'; readonly info: ServerTooOldInfo }
  | { readonly kind: 'app_too_old'; readonly info: AppTooOldInfo }
  | { readonly kind: 'unreadable_credentials' };

export interface SignInFlowScreenProps {
  readonly store?: OutpostAuthStore;
  readonly initialAddress?: string;
  readonly initialMode?: 'address' | 'qr_scanner' | 'unreadable_credentials';
  readonly protocolPolicy?: AppProtocolPolicy;
  readonly discoverImpl?: (
    rawInput: string,
    options?: DiscoverInstanceOptions,
  ) => Promise<InstanceDiscoveryResult>;
  readonly browserOAuthImpl?: (
    options: SignInWithBrowserOAuthOptions,
  ) => Promise<BrowserOAuthResult>;
  readonly redeemQrImpl?: (rawQrData: string) => Promise<MobilePairingExchangeResult>;
  readonly CameraComponent?: React.ComponentType<ScannerCameraProps>;
  readonly cameraPermissionGranted?: boolean;
  readonly onSignedIn?: (record: AuthCredentialRecord) => void;
}

function discoveryErrorTitle(
  status: DiscoveryErrorInfo['status'],
  refusedReason?: SignInRefusedReason,
): string {
  switch (status) {
    case 'insecure_http':
      return refusedReason === 'untrusted_proxy'
        ? 'Reverse proxy not trusted'
        : 'HTTPS address required';
    case 'invalid_url':
      return 'Invalid Instance address';
    case 'untrusted_cert':
      return 'Untrusted HTTPS certificate';
    case 'unreachable':
      return 'Cannot reach Instance';
    case 'not_outpost':
      return 'Not an Outpost Instance';
  }
}

/**
 * Full Flat Architectural mobile sign-in flow:
 * 1. Instance address entry + HTTPS-only `/api/v1/meta` discovery
 * 2. Protocol compatibility blocks (`server_too_old`, `app_too_old`) & User warnings
 * 3. Capability-gated sign-in choice (System Browser PKCE + in-app Mobile Pairing QR)
 * 4. Unreadable-credential "please sign in again" recovery screen
 */
export function SignInFlowScreen({
  store,
  initialAddress = '',
  initialMode = 'address',
  protocolPolicy,
  discoverImpl = discoverInstance,
  browserOAuthImpl = signInWithBrowserOAuth,
  redeemQrImpl,
  CameraComponent,
  cameraPermissionGranted,
  onSignedIn,
}: SignInFlowScreenProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const [address, setAddress] = useState(initialAddress);
  const [step, setStep] = useState<FlowStep>(() => {
    if (initialMode === 'qr_scanner') {
      return { kind: 'qr_scanner', returnTo: 'address' };
    }
    if (initialMode === 'unreadable_credentials') {
      return { kind: 'unreadable_credentials' };
    }
    return { kind: 'address' };
  });
  const [probing, setProbing] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<DiscoveryErrorInfo | null>(null);
  const [browserSigningIn, setBrowserSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const runDiscovery = useCallback(
    async (rawInput: string) => {
      setDiscoveryError(null);
      setAuthError(null);

      // Always validate HTTPS-only address locally before issuing any network probe.
      const normalized = normalizeInstanceAddress(rawInput);
      if (!normalized.ok) {
        setDiscoveryError({
          status: normalized.kind,
          title: discoveryErrorTitle(normalized.kind),
          message: normalized.message,
        });
        return;
      }

      setProbing(true);
      try {
        const result = await discoverImpl(normalized.normalizedUrl, {
          policy: protocolPolicy,
        });
        switch (result.status) {
          case 'ready':
            setAddress(result.instanceUrl);
            setStep({ kind: 'choose_method', discovery: result });
            return;
          case 'server_too_old':
            setStep({
              kind: 'server_too_old',
              info: {
                instanceUrl: result.instanceUrl,
                serverVersion: result.serverVersion,
                requiredServerVersion: result.requiredServerVersion,
                message: result.message,
              },
            });
            return;
          case 'app_too_old':
            setStep({
              kind: 'app_too_old',
              info: {
                instanceUrl: result.instanceUrl,
                serverVersion: result.serverVersion,
                minMobileProtocolRevision: result.minMobileProtocolRevision,
                message: result.message,
              },
            });
            return;
          case 'insecure_http':
            setDiscoveryError({
              status: result.status,
              title: discoveryErrorTitle(result.status, result.refusedReason),
              message: result.message,
              ...(result.suggestedHttpsUrl ? { suggestedHttpsUrl: result.suggestedHttpsUrl } : {}),
            });
            return;
          default:
            setDiscoveryError({
              status: result.status,
              title: discoveryErrorTitle(result.status),
              message: result.message,
            });
            return;
        }
      } finally {
        setProbing(false);
      }
    },
    [discoverImpl, protocolPolicy],
  );

  const handleBrowserSignIn = useCallback(
    async (discovery: ReadyDiscovery) => {
      if (!store) {
        setAuthError('Auth store is not configured yet.');
        return;
      }
      setBrowserSigningIn(true);
      setAuthError(null);
      try {
        const protocolStatus =
          discovery.compatibility.status === 'server_too_old' ||
          discovery.compatibility.status === 'app_too_old'
            ? 'compatible'
            : discovery.compatibility.status;

        const result = await browserOAuthImpl({
          instanceUrl: discovery.instanceUrl,
          expectedIssuer: discovery.meta.issuer,
          store,
          protocolRevision: protocolPolicy?.protocolRevision,
          sessionMetadata: {
            protocolStatus,
            capabilities: discovery.meta.capabilities,
          },
        });

        if (result.status === 'signed_in') {
          onSignedIn?.(result.record);
          return;
        }
        if (result.status === 'app_too_old') {
          setStep({
            kind: 'app_too_old',
            info: {
              instanceUrl: discovery.instanceUrl,
              serverVersion: result.serverVersion ?? discovery.meta.serverVersion,
              minMobileProtocolRevision: result.minMobileProtocolRevision,
              message: result.message,
            },
          });
          return;
        }
        if (result.status === 'cancelled') {
          return;
        }
        setAuthError(result.message);
      } finally {
        setBrowserSigningIn(false);
      }
    },
    [browserOAuthImpl, onSignedIn, protocolPolicy?.protocolRevision, store],
  );

  if (step.kind === 'unreadable_credentials') {
    return (
      <UnreadableCredentialsScreen
        onSignInAgain={() => {
          setDiscoveryError(null);
          setAuthError(null);
          setStep({ kind: 'address' });
        }}
      />
    );
  }

  if (step.kind === 'server_too_old') {
    return (
      <ServerTooOldScreen
        instanceUrl={step.info.instanceUrl}
        serverVersion={step.info.serverVersion}
        requiredServerVersion={step.info.requiredServerVersion}
        message={step.info.message}
        onRetry={() => void runDiscovery(step.info.instanceUrl)}
        onChangeInstance={() => {
          setDiscoveryError(null);
          setStep({ kind: 'address' });
        }}
      />
    );
  }

  if (step.kind === 'app_too_old') {
    return (
      <AppTooOldScreen
        instanceUrl={step.info.instanceUrl}
        serverVersion={step.info.serverVersion}
        minMobileProtocolRevision={step.info.minMobileProtocolRevision}
        message={step.info.message}
        onRetry={
          step.info.instanceUrl
            ? () => void runDiscovery(step.info.instanceUrl!)
            : undefined
        }
        onChangeInstance={() => {
          setDiscoveryError(null);
          setStep({ kind: 'address' });
        }}
      />
    );
  }

  if (step.kind === 'qr_scanner') {
    return (
      <QrPairingScannerScreen
        store={store}
        protocolPolicy={protocolPolicy}
        permissionGranted={cameraPermissionGranted}
        CameraComponent={CameraComponent}
        redeemQrImpl={redeemQrImpl}
        onSignedIn={(result: Extract<MobilePairingExchangeResult, { status: 'signed_in' }>) => {
          onSignedIn?.(result.record);
        }}
        onServerTooOld={(result) => {
          setStep({
            kind: 'server_too_old',
            info: {
              instanceUrl: result.instanceUrl,
              serverVersion: result.serverVersion,
              requiredServerVersion: result.requiredServerVersion,
              message: result.message,
            },
          });
        }}
        onAppTooOld={(result) => {
          setStep({
            kind: 'app_too_old',
            info: {
              instanceUrl: result.instanceUrl,
              serverVersion: result.serverVersion,
              minMobileProtocolRevision: result.minMobileProtocolRevision,
              message: result.message,
            },
          });
        }}
        onBack={() => {
          if (step.returnTo === 'address') {
            setStep({ kind: 'address' });
          } else {
            setStep({ kind: 'choose_method', discovery: step.returnTo });
          }
        }}
      />
    );
  }

  if (step.kind === 'choose_method') {
    const { discovery } = step;
    const canUseBrowserOAuth = discovery.capabilities.canUseBrowserOAuth();
    const canUseMobilePairing = discovery.capabilities.canUseMobilePairing();

    return (
      <ScrollView
        testID="auth-method-choice-screen"
        style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
        contentContainerStyle={{
          paddingTop: insets.top + spacing.xxl,
          paddingBottom: insets.bottom + spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.column}>
          <View style={[styles.headerBlock, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
            <OutpostMark size={26} />
            <Text
              testID="auth-discovered-instance-name"
              style={[typography.display, { color: colors.textPrimary, marginTop: spacing.xs }]}
            >
              {discovery.meta.instanceName}
            </Text>
            <View style={styles.instanceLine}>
              <Lock size={13} color={colors.statusOk} strokeWidth={2} />
              <Text
                testID="auth-discovered-instance-url"
                numberOfLines={1}
                style={[typography.mono, { color: colors.textSecondary }]}
              >
                {discovery.instanceUrl}
              </Text>
            </View>
          </View>

          <HairlineDivider style={{ marginTop: spacing.lg }} />

          <CompatibilityBanner
            compatibility={discovery.compatibility}
            isSignedIn={false}
          />

          {!discovery.meta.initialized ? (
            <View
              testID="auth-uninitialized-notice"
              style={[
                styles.noticeBlock,
                {
                  backgroundColor: colors.bgSubtle,
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.md,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.statusWarn }]}>
                This Instance has not finished initial Admin setup yet. Complete setup in a web
                browser before signing in on mobile.
              </Text>
            </View>
          ) : null}

          <View
            style={[
              styles.actions,
              { paddingHorizontal: spacing.lg, paddingTop: spacing.lg, gap: spacing.sm },
            ]}
          >
            {canUseBrowserOAuth ? (
              <Pressable
                testID="auth-browser-signin-button"
                disabled={browserSigningIn || !discovery.meta.initialized}
                onPress={() => void handleBrowserSignIn(discovery)}
                accessibilityRole="button"
                accessibilityLabel="Sign in with browser"
                style={({ pressed }) => [
                  styles.primaryButton,
                  {
                    backgroundColor:
                      browserSigningIn || !discovery.meta.initialized
                        ? colors.bgSubtle
                        : pressed
                          ? colors.accentHover
                          : colors.accent,
                  },
                ]}
              >
                {browserSigningIn ? (
                  <ActivityIndicator size="small" color={colors.textPrimary} />
                ) : (
                  <Globe size={17} color={colors.accentFg} strokeWidth={2} />
                )}
                <Text
                  style={[
                    typography.bodySemibold,
                    {
                      color:
                        browserSigningIn || !discovery.meta.initialized
                          ? colors.textMuted
                          : colors.accentFg,
                    },
                  ]}
                >
                  {browserSigningIn ? 'Opening browser…' : 'Sign in with browser'}
                </Text>
              </Pressable>
            ) : null}

            {canUseMobilePairing ? (
              <Pressable
                testID="auth-open-qr-scanner-button"
                disabled={browserSigningIn || !discovery.meta.initialized}
                onPress={() => setStep({ kind: 'qr_scanner', returnTo: discovery })}
                accessibilityRole="button"
                accessibilityLabel="Scan Mobile Pairing QR code"
                style={({ pressed }) => [
                  styles.secondaryButton,
                  {
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                  },
                ]}
              >
                <QrCode size={17} color={colors.textPrimary} strokeWidth={1.9} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Scan Mobile Pairing QR code
                </Text>
              </Pressable>
            ) : null}

            {authError ? (
              <View
                testID="auth-method-error"
                accessibilityRole="alert"
                style={[
                  styles.errorInline,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.statusErr,
                    padding: spacing.md,
                  },
                ]}
              >
                <Text style={[typography.secondary, { color: colors.statusErr }]}>
                  {authError}
                </Text>
              </View>
            ) : null}
          </View>

          <HairlineDivider style={{ marginVertical: spacing.lg }} />

          <View style={[styles.footerRow, { paddingHorizontal: spacing.lg }]}>
            <Text style={[typography.secondary, { color: colors.textMuted }]}>
              Sign-in runs in your device browser so passwords, TOTP, and OIDC stay private.
            </Text>
            <Pressable
              testID="auth-change-instance-button"
              onPress={() => {
                setAuthError(null);
                setDiscoveryError(null);
                setStep({ kind: 'address' });
              }}
              accessibilityRole="button"
              accessibilityLabel="Use a different Instance"
              style={styles.textLinkButton}
            >
              <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                Change Instance
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        testID="auth-address-screen"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingTop: insets.top + spacing.xxl,
          paddingBottom: insets.bottom + spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.column}>
          <View style={[styles.headerBlock, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
            <OutpostMark size={28} />
            <Text
              style={[typography.display, { color: colors.textPrimary, marginTop: spacing.xs }]}
            >
              Connect to your Outpost Instance
            </Text>
            <Text style={[typography.body, { color: colors.textSecondary }]}>
              Enter the HTTPS address of your self-hosted Outpost Instance. Plain HTTP addresses are
              never allowed.
            </Text>
          </View>

          <HairlineDivider style={{ marginVertical: spacing.lg }} />

          <View style={[styles.formSection, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              Instance address
            </Text>
            <TextInput
              testID="auth-instance-input"
              value={address}
              onChangeText={(next) => {
                setAddress(next);
                if (discoveryError) {
                  setDiscoveryError(null);
                }
              }}
              onSubmitEditing={() => void runDiscovery(address)}
              placeholder="outpost.example.com"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              editable={!probing}
              accessibilityLabel="Outpost Instance address"
              style={[
                styles.input,
                typography.mono,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgSubtle,
                  borderColor: discoveryError ? colors.statusErr : colors.borderStrong,
                },
              ]}
            />

            <Pressable
              testID="auth-continue-button"
              disabled={probing}
              onPress={() => void runDiscovery(address)}
              accessibilityRole="button"
              accessibilityLabel="Continue to Instance"
              style={({ pressed }) => [
                styles.primaryButton,
                {
                  backgroundColor: probing
                    ? colors.bgSubtle
                    : pressed
                      ? colors.accentHover
                      : colors.accent,
                },
              ]}
            >
              {probing ? (
                <ActivityIndicator size="small" color={colors.textPrimary} />
              ) : (
                <>
                  <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                    Continue
                  </Text>
                  <ArrowRight size={16} color={colors.accentFg} strokeWidth={2} />
                </>
              )}
            </Pressable>

            {discoveryError ? (
              <View
                testID="auth-discovery-error"
                accessibilityRole="alert"
                style={[
                  styles.errorBox,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderLeftColor:
                      discoveryError.status === 'insecure_http' ||
                      discoveryError.status === 'untrusted_cert'
                        ? colors.statusWarn
                        : colors.statusErr,
                    padding: spacing.md,
                    gap: spacing.xs,
                  },
                ]}
              >
                <View style={styles.errorHeaderRow}>
                  {discoveryError.status === 'insecure_http' ||
                  discoveryError.status === 'untrusted_cert' ? (
                    <ShieldAlert size={16} color={colors.statusWarn} strokeWidth={2} />
                  ) : (
                    <AlertCircle size={16} color={colors.statusErr} strokeWidth={2} />
                  )}
                  <Text
                    testID="auth-discovery-error-title"
                    style={[typography.bodySemibold, { color: colors.textPrimary }]}
                  >
                    {discoveryError.title}
                  </Text>
                </View>
                <Text
                  testID="auth-discovery-error-message"
                  style={[typography.secondary, { color: colors.textSecondary }]}
                >
                  {discoveryError.message}
                </Text>
                {discoveryError.suggestedHttpsUrl ? (
                  <Pressable
                    testID="auth-use-suggested-https-button"
                    onPress={() => {
                      const suggested = discoveryError.suggestedHttpsUrl!;
                      setAddress(suggested);
                      void runDiscovery(suggested);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Connect using ${discoveryError.suggestedHttpsUrl}`}
                    style={styles.textLinkButton}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                      {`Use ${discoveryError.suggestedHttpsUrl}`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>

          <HairlineDivider style={{ marginVertical: spacing.xl }} />

          <View style={[styles.pairingShortcut, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              Already signed in on the web?
            </Text>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              Open User Settings → Security → Connect mobile app and scan the QR code to pair
              without typing your address.
            </Text>
            <Pressable
              testID="auth-direct-qr-button"
              onPress={() => setStep({ kind: 'qr_scanner', returnTo: 'address' })}
              accessibilityRole="button"
              accessibilityLabel="Scan Mobile Pairing QR code"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <QrCode size={17} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Scan Mobile Pairing QR code
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  column: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
  },
  headerBlock: {
    width: '100%',
  },
  instanceLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  formSection: {
    width: '100%',
  },
  input: {
    minHeight: 46,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  primaryButton: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  secondaryButton: {
    minHeight: 46,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  errorBox: {
    borderLeftWidth: 3,
    marginTop: 4,
  },
  errorHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  errorInline: {
    borderWidth: 1,
  },
  noticeBlock: {
    width: '100%',
  },
  actions: {
    width: '100%',
  },
  footerRow: {
    gap: 8,
  },
  textLinkButton: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  pairingShortcut: {
    width: '100%',
  },
});
