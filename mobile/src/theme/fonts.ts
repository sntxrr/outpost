import { Inter_400Regular } from '@expo-google-fonts/inter/400Regular';
import { Inter_500Medium } from '@expo-google-fonts/inter/500Medium';
import { Inter_600SemiBold } from '@expo-google-fonts/inter/600SemiBold';
import { Inter_700Bold } from '@expo-google-fonts/inter/700Bold';
import { JetBrainsMono_400Regular } from '@expo-google-fonts/jetbrains-mono/400Regular';
import { JetBrainsMono_500Medium } from '@expo-google-fonts/jetbrains-mono/500Medium';
import { JetBrainsMono_600SemiBold } from '@expo-google-fonts/jetbrains-mono/600SemiBold';
import { fontFamilies } from '@outpost/design-tokens';
import { useFonts } from 'expo-font';

export const outpostFontMap = {
  [fontFamilies.sans.regular]: Inter_400Regular,
  [fontFamilies.sans.medium]: Inter_500Medium,
  [fontFamilies.sans.semibold]: Inter_600SemiBold,
  [fontFamilies.sans.bold]: Inter_700Bold,
  [fontFamilies.mono.regular]: JetBrainsMono_400Regular,
  [fontFamilies.mono.medium]: JetBrainsMono_500Medium,
  [fontFamilies.mono.semibold]: JetBrainsMono_600SemiBold,
} as const;

export function useOutpostFonts(): {
  readonly loaded: boolean;
  readonly error: Error | null;
} {
  const [loaded, error] = useFonts(outpostFontMap);
  return { loaded, error };
}
