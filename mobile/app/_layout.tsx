import '../src/core/crypto-polyfill';
import { Stack, usePathname } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AuthGate, RootProviders, useOptionalMobileRuntime } from '../src/core';
import { AppLockGate } from '../src/security';
import { useOutpostFonts, useTheme } from '../src/theme';

void SplashScreen.preventAutoHideAsync().catch(() => undefined);

function RootNavigator({ fontsReady }: { readonly fontsReady: boolean }) {
  const { theme } = useTheme();
  const pathname = usePathname();
  const mobileRuntime = useOptionalMobileRuntime();
  // `mobileRuntime.ready` stays false until startup wipe recovery, appearance
  // hydration, and (when `signedInUserId` is already persisted) local storage
  // open + compact hot launch snapshot hydration finish (capped at ~1.5s).
  const runtimeReady = mobileRuntime ? mobileRuntime.ready : true;

  useEffect(() => {
    if (fontsReady && runtimeReady) {
      void SplashScreen.hideAsync().catch(() => undefined);
    }
  }, [fontsReady, runtimeReady]);

  if (!fontsReady || !runtimeReady) {
    return null;
  }

  // Dev-only Gate 2 composer verification harness bypasses AuthGate so
  // simulator/emulator checks can run without a signed-in Instance.
  if (__DEV__ && process.env.EXPO_PUBLIC_GATE2_HARNESS === '1') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Gate2ComposerHarness } = require('../src/mail/composer-engine/Gate2ComposerHarness') as {
      Gate2ComposerHarness: React.ComponentType<{ readonly autoVerify?: boolean }>;
    };
    return (
      <>
        <StatusBar style={theme.colorMode === 'dark' ? 'light' : 'dark'} animated={false} />
        <Gate2ComposerHarness autoVerify />
      </>
    );
  }
  // Dev-only Gate 1 Markdown editor verification harness bypasses AuthGate so
  // simulator/emulator checks can run without a signed-in Instance.
  if (__DEV__ && process.env.EXPO_PUBLIC_GATE1_MARKDOWN_HARNESS === '1') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Gate1MarkdownHarness } = require('../src/markdown-editor/Gate1MarkdownHarness') as {
      Gate1MarkdownHarness: React.ComponentType<{ readonly autoVerify?: boolean }>;
    };
    return (
      <>
        <StatusBar style={theme.colorMode === 'dark' ? 'light' : 'dark'} animated={false} />
        <Gate1MarkdownHarness autoVerify />
      </>
    );
  }
  const isDevHarnessRoute =
    __DEV__ &&
    (pathname === '/dev-composer-gate2' || pathname === '/dev-markdown-gate1');

  const stack = (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.colors.bgChrome },
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="sign-in" />
      <Stack.Screen name="oauth/callback" options={{ animation: 'none' }} />
      {__DEV__ ? <Stack.Screen name="dev-composer-gate2" /> : null}
      {__DEV__ ? <Stack.Screen name="dev-markdown-gate1" /> : null}
    </Stack>
  );

  return (
    <>
      <StatusBar style={theme.colorMode === 'dark' ? 'light' : 'dark'} animated={false} />
      {isDevHarnessRoute ? (
        stack
      ) : (
        <AppLockGate>
          <AuthGate>{stack}</AuthGate>
        </AppLockGate>
      )}
    </>
  );
}

export default function RootLayout() {
  const { loaded, error } = useOutpostFonts();
  const fontsReady = loaded || Boolean(error);

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <KeyboardProvider>
          <RootProviders enableLiveRuntime>
            <RootNavigator fontsReady={fontsReady} />
          </RootProviders>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
