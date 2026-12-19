import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { ArrowLeft, Camera, QrCode, RefreshCw } from 'lucide-react-native';
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  redeemMobilePairingQr,
  type AppProtocolPolicy,
  type MobilePairingExchangeResult,
  type OutpostAuthStore,
} from '@/auth';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

export interface ScannerCameraProps {
  readonly onBarcodeScanned: (result: Pick<BarcodeScanningResult, 'data'>) => void;
}

export interface QrPairingScannerScreenProps {
  readonly store?: OutpostAuthStore;
  readonly protocolPolicy?: AppProtocolPolicy;
  readonly onSignedIn?: (result: Extract<MobilePairingExchangeResult, { status: 'signed_in' }>) => void;
  readonly onServerTooOld?: (
    result: Extract<MobilePairingExchangeResult, { status: 'server_too_old' }>,
  ) => void;
  readonly onAppTooOld?: (result: Extract<MobilePairingExchangeResult, { status: 'app_too_old' }>) => void;
  readonly onBack: () => void;
  /** Optional override for deterministic render tests (bypasses native camera permission hook). */
  readonly permissionGranted?: boolean;
  readonly onRequestPermission?: () => Promise<unknown> | void;
  /** Optional custom camera component for Jest render tests. */
  readonly CameraComponent?: React.ComponentType<ScannerCameraProps>;
  /** Optional custom QR redemption implementation for Jest render tests. */
  readonly redeemQrImpl?: (rawQrData: string) => Promise<MobilePairingExchangeResult>;
}

function DefaultCameraView({ onBarcodeScanned }: ScannerCameraProps) {
  return (
    <CameraView
      style={StyleSheet.absoluteFill}
      facing="back"
      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
      onBarcodeScanned={(event) => {
        onBarcodeScanned({ data: event.data });
      }}
    />
  );
}

/**
 * In-app QR camera scanner for Mobile Pairing (#1037 / #1043).
 *
 * Reads the versioned JSON payload directly inside Outpost and redeems it over
 * HTTPS via `POST /api/v1/auth/mobile-pairing/exchange` without OS-routed links.
 */
export function QrPairingScannerScreen({
  store,
  protocolPolicy,
  onSignedIn,
  onServerTooOld,
  onAppTooOld,
  onBack,
  permissionGranted,
  onRequestPermission,
  CameraComponent = DefaultCameraView,
  redeemQrImpl,
}: QrPairingScannerScreenProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const [cameraPermission, requestNativePermission] = useCameraPermissions();
  const isGranted =
    permissionGranted !== undefined ? permissionGranted : Boolean(cameraPermission?.granted);

  const [submitting, setSubmitting] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const scanLockedRef = useRef(false);

  const handleRequestPermission = useCallback(() => {
    if (onRequestPermission) {
      void onRequestPermission();
      return;
    }
    void requestNativePermission();
  }, [onRequestPermission, requestNativePermission]);

  const handleScanAgain = useCallback(() => {
    scanLockedRef.current = false;
    setScanError(null);
  }, []);

  const handleBarcodeScanned = useCallback(
    async ({ data }: Pick<BarcodeScanningResult, 'data'>) => {
      if (scanLockedRef.current || !data) {
        return;
      }
      scanLockedRef.current = true;
      setSubmitting(true);
      setScanError(null);

      try {
        let result: MobilePairingExchangeResult;
        if (redeemQrImpl) {
          result = await redeemQrImpl(data);
        } else if (store) {
          result = await redeemMobilePairingQr({
            rawQrData: data,
            store,
            protocolPolicy,
          });
        } else {
          setScanError('Auth store is not configured yet.');
          return;
        }

        if (result.status === 'signed_in') {
          onSignedIn?.(result);
          return;
        }
        if (result.status === 'server_too_old') {
          if (onServerTooOld) {
            onServerTooOld(result);
            return;
          }
          setScanError(result.message);
          return;
        }
        if (result.status === 'app_too_old') {
          if (onAppTooOld) {
            onAppTooOld(result);
            return;
          }
          setScanError(result.message);
          return;
        }
        setScanError(result.message);
      } catch (error) {
        setScanError(
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Could not redeem that Mobile Pairing QR code. Please try scanning again.',
        );
      } finally {
        setSubmitting(false);
      }
    },
    [onAppTooOld, onServerTooOld, onSignedIn, protocolPolicy, redeemQrImpl, store],
  );

  const topBar = (
    <View style={{ paddingTop: insets.top, backgroundColor: colors.bgCanvas }}>
      <View style={[styles.topBar, { paddingHorizontal: spacing.md }]}>
        <Pressable
          testID="auth-qr-back-button"
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back to sign in"
          style={styles.backButton}
        >
          <ArrowLeft size={18} color={colors.textPrimary} strokeWidth={1.9} />
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Back</Text>
        </Pressable>
        <Text style={[typography.heading, { color: colors.textPrimary }]}>
          Scan Mobile Pairing QR
        </Text>
        <View style={styles.topBarSpacer} />
      </View>
      <HairlineDivider />
    </View>
  );

  if (!isGranted) {
    return (
      <View
        testID="auth-qr-permission-prompt"
        style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
      >
        {topBar}
        <View style={[styles.permissionBody, { padding: spacing.lg, gap: spacing.md }]}>
          <Camera size={24} color={colors.accentText} strokeWidth={1.85} />
          <Text style={[typography.title, { color: colors.textPrimary }]}>
            Camera access needed
          </Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>
            Outpost uses the camera to scan Mobile Pairing QR codes from User Settings → Security on
            the web. The pairing code stays inside Outpost and is redeemed directly over HTTPS.
          </Text>
          <Pressable
            testID="auth-qr-grant-camera-button"
            onPress={handleRequestPermission}
            accessibilityRole="button"
            accessibilityLabel="Allow camera access"
            style={({ pressed }) => [
              styles.primaryButton,
              {
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
              Allow camera access
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View
      testID="auth-qr-scanner-screen"
      style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
    >
      {topBar}

      <View style={styles.cameraContainer}>
        <CameraComponent onBarcodeScanned={(e) => void handleBarcodeScanned(e)} />
        <View pointerEvents="none" style={styles.reticleOverlay}>
          <View
            style={[
              styles.reticleFrame,
              {
                borderColor: scanError ? colors.statusErr : colors.accent,
              },
            ]}
          />
        </View>
      </View>

      <HairlineDivider />

      <View
        style={[
          styles.footer,
          {
            backgroundColor: colors.bgCanvas,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.md,
            paddingBottom: insets.bottom + spacing.lg,
            gap: spacing.sm,
          },
        ]}
      >
        {submitting ? (
          <View testID="auth-qr-redeeming" style={styles.statusRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              Pairing with your Instance over HTTPS…
            </Text>
          </View>
        ) : scanError ? (
          <View testID="auth-qr-error" style={{ gap: spacing.sm }}>
            <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>{scanError}</Text>
            <Pressable
              testID="auth-qr-scan-again-button"
              onPress={handleScanAgain}
              accessibilityRole="button"
              accessibilityLabel="Scan another QR code"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <RefreshCw size={15} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Scan again
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.statusRow}>
            <QrCode size={17} color={colors.textSecondary} strokeWidth={1.85} />
            <Text style={[typography.secondary, { color: colors.textSecondary, flex: 1 }]}>
              Point at the QR code under User Settings → Security → Connect mobile app.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  topBar: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  backButton: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingRight: 8,
  },
  topBarSpacer: {
    width: 48,
  },
  permissionBody: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
  },
  cameraContainer: {
    flex: 1,
    position: 'relative',
    overflow: 'hidden',
  },
  reticleOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reticleFrame: {
    width: 224,
    height: 224,
    borderWidth: 2,
  },
  footer: {
    width: '100%',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  primaryButton: {
    minHeight: 46,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  secondaryButton: {
    minHeight: 44,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
});
