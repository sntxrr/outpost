import { useLocalSearchParams } from 'expo-router';
import React from 'react';

export default function DevComposerGate2Route() {
  const params = useLocalSearchParams<{ auto?: string }>();
  if (!__DEV__) {
    return null;
  }
  // Lazy dev-only require so Gate2ComposerHarness is never bundled or executed in release builds.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Gate2ComposerHarness } = require('../src/mail/composer-engine/Gate2ComposerHarness') as {
    Gate2ComposerHarness: React.ComponentType<{ readonly autoVerify?: boolean }>;
  };
  return <Gate2ComposerHarness autoVerify={params.auto === '1' || params.auto === 'true'} />;
}
