import { useLocalSearchParams } from 'expo-router';
import React from 'react';

import { Gate2ComposerHarness } from '../src/mail/composer-engine';

export default function DevComposerGate2Route() {
  const params = useLocalSearchParams<{ auto?: string }>();
  return <Gate2ComposerHarness autoVerify={params.auto === '1' || params.auto === 'true'} />;
}
