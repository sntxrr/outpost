import type { ResolvedColorMode, ResolvedTheme } from '../theme/tokens';

/**
 * Resolved flat hex/rgba CSS tokens passed into first-party Expo `"use dom"`
 * editors (Wave 1 Mail Composer Tiptap and Wave 2/3 Notes/Tasks CodeMirror 6).
 *
 * Uses explicit flat color values rather than CSS `light-dark()` so dark mode
 * works identically on older iOS (< 17.5) and Android WebView (< 123) runtimes.
 */
export interface DomEditorThemeTokens {
  readonly colorMode: ResolvedColorMode;
  readonly bgCanvas: string;
  readonly bgElevated: string;
  readonly bgSubtle: string;
  readonly bgCode: string;
  readonly bgHover: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly borderHairline: string;
  readonly borderStrong: string;
  readonly accent: string;
  readonly accentFg: string;
  readonly accentText: string;
  readonly selectionBg: string;
  readonly fontSans: string;
  readonly fontMono: string;
}

export function resolveDomEditorThemeTokens(theme: ResolvedTheme): DomEditorThemeTokens {
  return {
    colorMode: theme.colorMode,
    bgCanvas: theme.colors.bgCanvas,
    bgElevated: theme.colors.bgElevated,
    bgSubtle: theme.colors.bgSubtle,
    bgCode: theme.colors.bgCode,
    bgHover: theme.colors.bgHover,
    textPrimary: theme.colors.textPrimary,
    textSecondary: theme.colors.textSecondary,
    textMuted: theme.colors.textMuted,
    borderHairline: theme.colors.borderHairline,
    borderStrong: theme.colors.borderStrong,
    accent: theme.colors.accent,
    accentFg: theme.colors.accentFg,
    accentText: theme.colors.accentText,
    selectionBg: theme.colors.selectionBg,
    fontSans:
      '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    fontMono:
      'ui-monospace, "JetBrains Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  };
}

export function domThemeTokensToCssVars(tokens: DomEditorThemeTokens): Record<string, string> {
  return {
    '--bg-canvas': tokens.bgCanvas,
    '--bg-elevated': tokens.bgElevated,
    '--bg-subtle': tokens.bgSubtle,
    '--bg-code': tokens.bgCode,
    '--bg-hover': tokens.bgHover,
    '--text-primary': tokens.textPrimary,
    '--text-secondary': tokens.textSecondary,
    '--text-muted': tokens.textMuted,
    '--border-hairline': tokens.borderHairline,
    '--border-strong': tokens.borderStrong,
    '--accent': tokens.accent,
    '--accent-fg': tokens.accentFg,
    '--accent-text': tokens.accentText,
    '--selection-bg': tokens.selectionBg,
    '--font-sans': tokens.fontSans,
    '--font-mono': tokens.fontMono,
  };
}

export function applyDomThemeTokensToDocument(
  doc: Document,
  tokens: DomEditorThemeTokens,
): void {
  const root = doc.documentElement;
  const vars = domThemeTokensToCssVars(tokens);
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.style.colorScheme = tokens.colorMode;
  root.style.backgroundColor = tokens.bgCanvas;
  if (doc.body) {
    doc.body.style.backgroundColor = tokens.bgCanvas;
    doc.body.style.color = tokens.textPrimary;
  }
}
