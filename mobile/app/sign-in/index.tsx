import { useLocalSearchParams, useRouter } from 'expo-router';
import React from 'react';

import { useOptionalAuthStore } from '@/auth';
import { SignInFlowScreen } from '@/screens/auth';

export default function SignInRoute() {
  const router = useRouter();
  const store = useOptionalAuthStore();
  const params = useLocalSearchParams<{ reason?: string; address?: string }>();
  const initialMode =
    params.reason === 'unreadable_credentials' ? 'unreadable_credentials' : 'address';

  return (
    <SignInFlowScreen
      store={store}
      initialAddress={typeof params.address === 'string' ? params.address : ''}
      initialMode={initialMode}
      onSignedIn={() => {
        router.replace('/(tabs)/email');
      }}
    />
  );
}
