import { useLocalSearchParams, useRouter } from 'expo-router';
import React from 'react';

import { DEFAULT_MIN_REQUIRED_SERVER_VERSION } from '@/auth';
import { AppTooOldScreen, ServerTooOldScreen } from '@/screens/auth';

export default function SignInUpdateRequiredRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    kind?: string;
    instanceUrl?: string;
    serverVersion?: string;
    requiredServerVersion?: string;
  }>();

  const instanceUrl = typeof params.instanceUrl === 'string' ? params.instanceUrl : '';
  const serverVersion = typeof params.serverVersion === 'string' ? params.serverVersion : undefined;

  if (params.kind === 'server_too_old') {
    const requiredServerVersion =
      typeof params.requiredServerVersion === 'string' && params.requiredServerVersion.length > 0
        ? params.requiredServerVersion
        : DEFAULT_MIN_REQUIRED_SERVER_VERSION;

    return (
      <ServerTooOldScreen
        instanceUrl={instanceUrl}
        serverVersion={serverVersion}
        requiredServerVersion={requiredServerVersion}
        onChangeInstance={() => {
          router.replace('/sign-in');
        }}
      />
    );
  }

  return (
    <AppTooOldScreen
      instanceUrl={instanceUrl || undefined}
      serverVersion={serverVersion}
      onChangeInstance={() => {
        router.replace('/sign-in');
      }}
    />
  );
}
