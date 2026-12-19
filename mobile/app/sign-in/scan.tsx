import { useRouter } from 'expo-router';
import React from 'react';

import { useOptionalAuthStore } from '@/auth';
import { QrPairingScannerScreen } from '@/screens/auth';

export default function SignInScanRoute() {
  const router = useRouter();
  const store = useOptionalAuthStore();

  return (
    <QrPairingScannerScreen
      store={store}
      onSignedIn={() => {
        router.replace('/(tabs)/email');
      }}
      onServerTooOld={(result) => {
        router.replace({
          pathname: '/sign-in/update-required',
          params: {
            kind: 'server_too_old',
            instanceUrl: result.instanceUrl,
            serverVersion: result.serverVersion,
            requiredServerVersion: result.requiredServerVersion,
          },
        });
      }}
      onAppTooOld={(result) => {
        router.replace({
          pathname: '/sign-in/update-required',
          params: {
            kind: 'app_too_old',
            instanceUrl: result.instanceUrl,
            ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}),
          },
        });
      }}
      onBack={() => {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace('/sign-in');
        }
      }}
    />
  );
}
