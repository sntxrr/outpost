import { Stack } from 'expo-router';
import React from 'react';

import { useTheme } from '@/theme';

export default function SignInLayout() {
  const { theme } = useTheme();
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.colors.bgCanvas },
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="scan" />
      <Stack.Screen name="update-required" />
    </Stack>
  );
}
