/**
 * Font family names and typography scale shared across Outpost mobile.
 * Font keys match @expo-google-fonts/inter and @expo-google-fonts/jetbrains-mono.
 */

export const fontFamilies = {
  sans: {
    regular: 'Inter_400Regular',
    medium: 'Inter_500Medium',
    semibold: 'Inter_600SemiBold',
    bold: 'Inter_700Bold',
  },
  mono: {
    regular: 'JetBrainsMono_400Regular',
    medium: 'JetBrainsMono_500Medium',
    semibold: 'JetBrainsMono_600SemiBold',
  },
} as const;

export interface TypeStyle {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly letterSpacing?: number;
}

export const typography = {
  display: {
    fontFamily: fontFamilies.sans.semibold,
    fontSize: 22,
    lineHeight: 28,
    letterSpacing: -0.3,
  },
  title: {
    fontFamily: fontFamilies.sans.semibold,
    fontSize: 18,
    lineHeight: 24,
    letterSpacing: -0.2,
  },
  heading: {
    fontFamily: fontFamilies.sans.semibold,
    fontSize: 15,
    lineHeight: 21,
    letterSpacing: -0.1,
  },
  body: {
    fontFamily: fontFamilies.sans.regular,
    fontSize: 14,
    lineHeight: 21,
  },
  bodyMedium: {
    fontFamily: fontFamilies.sans.medium,
    fontSize: 14,
    lineHeight: 21,
  },
  bodySemibold: {
    fontFamily: fontFamilies.sans.semibold,
    fontSize: 14,
    lineHeight: 21,
  },
  secondary: {
    fontFamily: fontFamilies.sans.regular,
    fontSize: 13,
    lineHeight: 18,
  },
  caption: {
    fontFamily: fontFamilies.sans.medium,
    fontSize: 12,
    lineHeight: 16,
  },
  micro: {
    fontFamily: fontFamilies.sans.medium,
    fontSize: 11,
    lineHeight: 14,
  },
  mono: {
    fontFamily: fontFamilies.mono.regular,
    fontSize: 13,
    lineHeight: 19,
  },
  monoSmall: {
    fontFamily: fontFamilies.mono.medium,
    fontSize: 11,
    lineHeight: 15,
  },
} as const satisfies Record<string, TypeStyle>;
