import { useLocalSearchParams } from 'expo-router';
import React from 'react';

export default function DevMarkdownGate1Route() {
  const params = useLocalSearchParams<{ auto?: string }>();
  if (!__DEV__) {
    return null;
  }
  // Lazy dev-only require so Gate1MarkdownHarness is never bundled or executed in release builds.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Gate1MarkdownHarness } = require('../src/markdown-editor/Gate1MarkdownHarness') as {
    Gate1MarkdownHarness: React.ComponentType<{ readonly autoVerify?: boolean }>;
  };
  return <Gate1MarkdownHarness autoVerify={params.auto === '1' || params.auto === 'true'} />;
}
