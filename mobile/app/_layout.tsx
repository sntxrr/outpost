import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AuthGate, RootProviders, useOptionalMobileRuntime } from '../src/core';
import { useOutpostFonts, useTheme } from '../src/theme';

void SplashScreen.preventAutoHideAsync().catch(() => undefined);

function RootNavigator({ fontsReady }: { readonly fontsReady: boolean }) {
  const { theme } = useTheme();
  const mobileRuntime = useOptionalMobileRuntime();
  const runtimeReady = mobileRuntime ? mobileRuntime.ready : true;

  useEffect(() => {
    if (fontsReady && runtimeReady) {
      void SplashScreen.hideAsync().catch(() => undefined);
    }
  }, [fontsReady, runtimeReady]);

  if (!fontsReady || !runtimeReady) {
    return null;
  }

  return (
    <>
      <StatusBar style={theme.colorMode === 'dark' ? 'light' : 'dark'} />
      <AuthGate>
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: theme.colors.bgChrome },
          }}
        >
          <Stack.Screen name="index" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="sign-in" />
        </Stack>
      </AuthGate>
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
