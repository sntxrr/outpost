/**
 * Core parser and code generator for @outpost/design-tokens.
 *
 * Reads web/src/appearance/palettes.css and cross-checks palette IDs and display
 * names against web/src/appearance/theme.ts so web and mobile never diverge.
 */

const EXPECTED_COLOR_KEYS = [
  'bgChrome',
  'bgRail',
  'bgSidebar',
  'bgCanvas',
  'bgElevated',
  'bgSubtle',
  'waitingSurface',
  'bgHover',
  'bgActive',
  'bgCode',
  'borderHairline',
  'borderStrong',
  'textPrimary',
  'textSecondary',
  'textMuted',
  'accent',
  'accentHover',
  'accentSoft',
  'accentText',
  'accentFg',
  'selectionBg',
  'selectionBorder',
  'badgeBg',
  'badgeText',
  'statusOk',
  'statusWarn',
  'statusErr',
];

const EXPECTED_SHADOW_KEYS = ['shadowSheet', 'shadowOverlay'];

/**
 * Convert a CSS custom property name like `--bg-chrome` to camelCase `bgChrome`.
 */
export function cssVarToCamelCase(name) {
  return name.replace(/^--/, '').replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

/**
 * Strip CSS block comments (`/* ... *\/`) while preserving line structure.
 */
export function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Split a string by top-level commas, respecting nested parentheses.
 */
export function splitTopLevelCommas(input) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`Unbalanced closing parenthesis in value: ${input}`);
      }
    } else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced parentheses in value: ${input}`);
  }
  const tail = input.slice(start).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

/**
 * Format an alpha number without floating-point noise (e.g. 0.35, 0.5, 0.045).
 */
function formatAlpha(alpha) {
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    throw new Error(`Invalid alpha value: ${alpha}`);
  }
  return String(Number(alpha.toFixed(6)));
}

/**
 * Normalize CSS Color 4 space-separated `rgb(r g b / a%)` or `rgb(r g b / a)`
 * (and `rgba(...)` variants) to standard React Native `rgba(r, g, b, a)`.
 * Also normalizes `rgb(r g b)` to `rgb(r, g, b)`.
 */
export function normalizeCssColor(raw) {
  const trimmed = raw.trim();

  // CSS Color 4: rgb(r g b / a%) or rgb(r g b / a) or rgba(r g b / a%)
  const css4WithAlpha = /^rgba?\(\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(%)?\s*\)$/i;
  const matchAlpha = trimmed.match(css4WithAlpha);
  if (matchAlpha) {
    const [, r, g, b, alphaRaw, isPercent] = matchAlpha;
    const alpha = isPercent ? Number(alphaRaw) / 100 : Number(alphaRaw);
    return `rgba(${Number(r)}, ${Number(g)}, ${Number(b)}, ${formatAlpha(alpha)})`;
  }

  // CSS Color 4 without alpha: rgb(r g b)
  const css4NoAlpha = /^rgba?\(\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\)$/i;
  const matchNoAlpha = trimmed.match(css4NoAlpha);
  if (matchNoAlpha) {
    const [, r, g, b] = matchNoAlpha;
    return `rgb(${Number(r)}, ${Number(g)}, ${Number(b)})`;
  }

  // Normalize comma-separated rgba whitespace
  const legacyRgba = /^rgba\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(%)?\s*\)$/i;
  const matchLegacyRgba = trimmed.match(legacyRgba);
  if (matchLegacyRgba) {
    const [, r, g, b, alphaRaw, isPercent] = matchLegacyRgba;
    const alpha = isPercent ? Number(alphaRaw) / 100 : Number(alphaRaw);
    return `rgba(${Number(r)}, ${Number(g)}, ${Number(b)}, ${formatAlpha(alpha)})`;
  }

  // Legacy rgb(r, g, b)
  const legacyRgb = /^rgb\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)$/i;
  const matchLegacyRgb = trimmed.match(legacyRgb);
  if (matchLegacyRgb) {
    const [, r, g, b] = matchLegacyRgb;
    return `rgb(${Number(r)}, ${Number(g)}, ${Number(b)})`;
  }

  // Hex color (#rgb, #rrggbb, #rrggbbaa)
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  throw new Error(`Unsupported or unrecognized CSS color: "${raw}"`);
}

/**
 * Extract `{ rgbHex, opacity }` from a normalized color string so React Native
 * iOS `shadowColor` + `shadowOpacity` work alongside CSS `boxShadow` `color`.
 */
export function splitColorOpacity(normalizedColor) {
  const rgbaMatch = normalizedColor.match(
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+(?:\.\d+)?)\s*\)$/,
  );
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = Number(rgbaMatch[4]);
    return {
      shadowColor: rgbToHex(r, g, b),
      shadowOpacity: Number(a.toFixed(6)),
    };
  }

  const rgbMatch = normalizedColor.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
  if (rgbMatch) {
    return {
      shadowColor: rgbToHex(Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])),
      shadowOpacity: 1,
    };
  }

  if (/^#[0-9a-f]{6}$/i.test(normalizedColor)) {
    return { shadowColor: normalizedColor.toLowerCase(), shadowOpacity: 1 };
  }

  if (/^#[0-9a-f]{3}$/i.test(normalizedColor)) {
    const [, c1, c2, c3] = normalizedColor;
    return { shadowColor: `#${c1}${c1}${c2}${c2}${c3}${c3}`.toLowerCase(), shadowOpacity: 1 };
  }

  throw new Error(`Cannot extract shadowColor/shadowOpacity from color: "${normalizedColor}"`);
}

function rgbToHex(r, g, b) {
  const toHex = (n) => {
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw new Error(`RGB channel out of range: ${n}`);
    }
    return n.toString(16).padStart(2, '0');
  };
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Split a `light-dark(lightVal, darkVal)` expression into `{ light, dark }`.
 * Handles nested function calls like `rgba(...)` or `rgb(... / ...%)`.
 */
export function splitLightDark(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('light-dark(') || !trimmed.endsWith(')')) {
    throw new Error(`Expected light-dark(...) expression, got: "${raw}"`);
  }
  const inner = trimmed.slice('light-dark('.length, -1);
  const parts = splitTopLevelCommas(inner);
  if (parts.length !== 2) {
    throw new Error(`Expected 2 arguments in light-dark(...), got ${parts.length}: "${raw}"`);
  }
  return {
    light: normalizeCssColor(parts[0]),
    dark: normalizeCssColor(parts[1]),
  };
}

/**
 * Resolve every `light-dark(...)` inside a composite CSS value (such as a
 * multi-layer box-shadow) into separate `light` and `dark` strings.
 */
export function resolveLightDarkInComposite(raw) {
  let lightOut = '';
  let darkOut = '';
  let index = 0;

  while (index < raw.length) {
    const nextIdx = raw.indexOf('light-dark(', index);
    if (nextIdx === -1) {
      const rest = raw.slice(index);
      lightOut += rest;
      darkOut += rest;
      break;
    }

    lightOut += raw.slice(index, nextIdx);
    darkOut += raw.slice(index, nextIdx);

    // Find matching closing paren for light-dark(
    let depth = 0;
    let endIdx = -1;
    for (let i = nextIdx + 'light-dark'.length; i < raw.length; i += 1) {
      if (raw[i] === '(') {
        depth += 1;
      } else if (raw[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx === -1) {
      throw new Error(`Unclosed light-dark(...) in value: "${raw}"`);
    }

    const expr = raw.slice(nextIdx, endIdx + 1);
    const { light, dark } = splitLightDark(expr);
    lightOut += light;
    darkOut += dark;
    index = endIdx + 1;
  }

  return { light: lightOut.trim(), dark: darkOut.trim() };
}

function parseCssLength(token) {
  if (token === '0') {
    return 0;
  }
  const match = token.match(/^(-?\d+(?:\.\d+)?)px$/);
  if (!match) {
    throw new Error(`Unsupported shadow length token: "${token}"`);
  }
  return Number(match[1]);
}

/**
 * Parse one resolved box-shadow layer such as `0 2px 6px rgba(15, 23, 42, 0.045)`
 * or `0 0 0 1px rgba(15, 23, 42, 0.075)`.
 */
function parseShadowLayer(layer) {
  const match = layer.trim().match(/^(-?\d+(?:\.\d+)?(?:px)?)\s+(-?\d+(?:\.\d+)?(?:px)?)\s+(-?\d+(?:\.\d+)?(?:px)?)(?:\s+(-?\d+(?:\.\d+)?(?:px)?))?\s+(.+)$/);
  if (!match) {
    throw new Error(`Unable to parse box-shadow layer: "${layer}"`);
  }
  const offsetX = parseCssLength(match[1]);
  const offsetY = parseCssLength(match[2]);
  const blurRadius = parseCssLength(match[3]);
  const spreadRadius = match[4] !== undefined ? parseCssLength(match[4]) : 0;
  const color = normalizeCssColor(match[5]);
  return { offsetX, offsetY, blurRadius, spreadRadius, color };
}

/**
 * Decompose a composite multi-layer CSS box-shadow (drop shadow + hairline ring)
 * into structured React Native shadow + border/ring tokens for light and dark.
 */
export function decomposeShadow(raw) {
  const resolved = resolveLightDarkInComposite(raw);
  return {
    light: decomposeResolvedShadow(resolved.light),
    dark: decomposeResolvedShadow(resolved.dark),
  };
}

function decomposeResolvedShadow(resolvedValue) {
  const layers = splitTopLevelCommas(resolvedValue).map(parseShadowLayer);
  if (layers.length === 0) {
    throw new Error(`Empty shadow value: "${resolvedValue}"`);
  }

  // Separate drop-shadow layers (non-zero blur or offset) from ring/border layers (0 0 0 <spread>).
  const dropLayers = layers.filter(
    (l) => l.blurRadius > 0 || l.offsetX !== 0 || l.offsetY !== 0,
  );
  const ringLayers = layers.filter(
    (l) => l.blurRadius === 0 && l.offsetX === 0 && l.offsetY === 0 && l.spreadRadius > 0,
  );

  if (dropLayers.length !== 1) {
    throw new Error(
      `Expected exactly 1 drop-shadow layer in "${resolvedValue}", found ${dropLayers.length}`,
    );
  }
  if (ringLayers.length > 1) {
    throw new Error(
      `Expected at most 1 border/ring layer in "${resolvedValue}", found ${ringLayers.length}`,
    );
  }

  const drop = dropLayers[0];
  const ring = ringLayers[0];
  const { shadowColor, shadowOpacity } = splitColorOpacity(drop.color);
  // iOS CALayer shadowRadius corresponds roughly to CSS blurRadius / 2.
  const shadowRadius = Number((drop.blurRadius / 2).toFixed(2));
  // Android elevation scales conservatively with blur radius, clamped to Material's 1..16 range.
  const elevation = Math.min(16, Math.max(1, Math.round(drop.blurRadius / 3)));

  return {
    offsetX: drop.offsetX,
    offsetY: drop.offsetY,
    blurRadius: drop.blurRadius,
    color: drop.color,
    shadowColor,
    shadowOpacity,
    shadowRadius,
    elevation,
    borderColor: ring ? ring.color : 'transparent',
    borderWidth: ring ? ring.spreadRadius : 0,
  };
}

/**
 * Parse custom property declarations inside a CSS rule body.
 */
function parseDeclarations(body) {
  const declarations = new Map();
  for (const rawDecl of body.split(';')) {
    const trimmed = rawDecl.trim();
    if (!trimmed) {
      continue;
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const prop = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (prop.startsWith('--')) {
      declarations.set(prop, val);
    }
  }
  return declarations;
}

/**
 * Parse `themeNames` keys and display labels from `web/src/appearance/theme.ts`.
 */
export function parseThemeTs(themeTsSource) {
  const blockMatch = themeTsSource.match(
    /export\s+const\s+themeNames\s*=\s*\{([\s\S]*?)\}\s*as\s+const\s*;/,
  );
  if (!blockMatch) {
    throw new Error('Could not find `export const themeNames = { ... } as const;` in theme.ts');
  }

  const entries = [];
  const body = stripCssComments(blockMatch[1]).replace(/\/\/[^\n]*/g, '');
  const entryRe = /(?:['"]([^'"]+)['"]|([a-zA-Z0-9_-]+))\s*:\s*['"]([^'"]+)['"]\s*,?/g;
  for (const match of body.matchAll(entryRe)) {
    const id = match[1] ?? match[2];
    const label = match[3];
    entries.push([id, label]);
  }

  if (entries.length === 0) {
    throw new Error('Parsed zero entries from themeNames in theme.ts');
  }

  return Object.fromEntries(entries);
}

/**
 * Parse `web/src/appearance/palettes.css` and cross-check against `theme.ts`.
 */
export function parsePalettesCss(palettesCssSource, themeTsSource) {
  const themeNames = parseThemeTs(themeTsSource);
  const cleaned = stripCssComments(palettesCssSource);

  let overlayScrim = null;
  const rawPalettes = new Map();

  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of cleaned.matchAll(ruleRe)) {
    const selector = match[1].trim().replace(/\s+/g, ' ');
    const body = match[2];
    const decls = parseDeclarations(body);
    if (decls.size === 0) {
      continue;
    }

    if (selector === ':root') {
      const scrimRaw = decls.get('--overlay-scrim');
      if (scrimRaw) {
        overlayScrim = splitLightDark(scrimRaw);
      }
      continue;
    }

    if (selector === ':root, [data-palette-preview]') {
      if (rawPalettes.has('graphite')) {
        throw new Error('Duplicate default graphite palette block in palettes.css');
      }
      rawPalettes.set('graphite', decls);
      continue;
    }

    const themeMatch = selector.match(/^:root\[data-theme="([^"]+)"\]/);
    if (themeMatch) {
      const id = themeMatch[1];
      if (rawPalettes.has(id)) {
        throw new Error(`Duplicate palette block for "${id}" in palettes.css`);
      }
      rawPalettes.set(id, decls);
    }
  }

  if (!overlayScrim) {
    throw new Error('Missing --overlay-scrim declaration on :root in palettes.css');
  }

  // Cross-check palette IDs between theme.ts and palettes.css.
  const themeIds = Object.keys(themeNames);
  const cssIds = Array.from(rawPalettes.keys());

  const missingInCss = themeIds.filter((id) => !rawPalettes.has(id));
  const extraInCss = cssIds.filter((id) => !(id in themeNames));

  if (missingInCss.length > 0 || extraInCss.length > 0) {
    const details = [];
    if (missingInCss.length > 0) {
      details.push(`missing in palettes.css: ${missingInCss.join(', ')}`);
    }
    if (extraInCss.length > 0) {
      details.push(`missing in theme.ts: ${extraInCss.join(', ')}`);
    }
    throw new Error(`Palette ID mismatch between theme.ts and palettes.css (${details.join('; ')})`);
  }

  const palettes = {};
  for (const id of themeIds) {
    const decls = rawPalettes.get(id);
    const lightColors = { overlayScrim: overlayScrim.light };
    const darkColors = { overlayScrim: overlayScrim.dark };
    const lightShadows = {};
    const darkShadows = {};

    for (const [prop, rawVal] of decls.entries()) {
      const key = cssVarToCamelCase(prop);
      if (prop.startsWith('--shadow-')) {
        const decomposed = decomposeShadow(rawVal);
        lightShadows[key] = decomposed.light;
        darkShadows[key] = decomposed.dark;
      } else {
        const pair = splitLightDark(rawVal);
        lightColors[key] = pair.light;
        darkColors[key] = pair.dark;
      }
    }

    // Validate token completeness so every palette exposes the exact same contract.
    for (const expectedKey of EXPECTED_COLOR_KEYS) {
      if (!(expectedKey in lightColors) || !(expectedKey in darkColors)) {
        throw new Error(`Palette "${id}" is missing color token "${expectedKey}"`);
      }
    }
    for (const expectedShadow of EXPECTED_SHADOW_KEYS) {
      if (!(expectedShadow in lightShadows) || !(expectedShadow in darkShadows)) {
        throw new Error(`Palette "${id}" is missing shadow token "${expectedShadow}"`);
      }
    }

    const unexpectedColors = Object.keys(lightColors).filter(
      (k) => k !== 'overlayScrim' && !EXPECTED_COLOR_KEYS.includes(k),
    );
    const unexpectedShadows = Object.keys(lightShadows).filter(
      (k) => !EXPECTED_SHADOW_KEYS.includes(k),
    );
    if (unexpectedColors.length > 0 || unexpectedShadows.length > 0) {
      throw new Error(
        `Palette "${id}" has unrecognized tokens (${[...unexpectedColors, ...unexpectedShadows].join(', ')}); update EXPECTED_*_KEYS in generator-core.mjs`,
      );
    }

    palettes[id] = {
      id,
      name: themeNames[id],
      light: {
        colors: lightColors,
        shadows: lightShadows,
      },
      dark: {
        colors: darkColors,
        shadows: darkShadows,
      },
    };
  }

  return {
    paletteIds: themeIds,
    paletteNames: themeNames,
    overlayScrim,
    palettes,
  };
}

/**
 * Render deterministic TypeScript source for `packages/design-tokens/src/generated.ts`.
 */
export function renderGeneratedTokensTs(parsed) {
  const { paletteIds, paletteNames, overlayScrim, palettes } = parsed;

  const lines = [
    '// Code generated by packages/design-tokens/scripts/generate.mjs. DO NOT EDIT.',
    '// Source of truth: web/src/appearance/palettes.css and web/src/appearance/theme.ts.',
    '',
    'export type ResolvedColorMode = \'light\' | \'dark\';',
    '',
    'export interface ShadowToken {',
    '  readonly offsetX: number;',
    '  readonly offsetY: number;',
    '  readonly blurRadius: number;',
    '  readonly color: string;',
    '  readonly shadowColor: string;',
    '  readonly shadowOpacity: number;',
    '  readonly shadowRadius: number;',
    '  readonly elevation: number;',
    '  readonly borderColor: string;',
    '  readonly borderWidth: number;',
    '}',
    '',
    'export interface PaletteColors {',
    '  readonly overlayScrim: string;',
    ...EXPECTED_COLOR_KEYS.map((key) => `  readonly ${key}: string;`),
    '}',
    '',
    'export interface PaletteShadows {',
    ...EXPECTED_SHADOW_KEYS.map((key) => `  readonly ${key}: ShadowToken;`),
    '}',
    '',
    'export interface PaletteModeTokens {',
    '  readonly colors: PaletteColors;',
    '  readonly shadows: PaletteShadows;',
    '}',
    '',
    'export interface PaletteDefinition<TId extends string = string> {',
    '  readonly id: TId;',
    '  readonly name: string;',
    '  readonly light: PaletteModeTokens;',
    '  readonly dark: PaletteModeTokens;',
    '}',
    '',
    `export const paletteNames = ${formatTsValue(paletteNames, 0)} as const;`,
    '',
    'export type PaletteId = keyof typeof paletteNames;',
    '',
    `export const paletteIds = ${formatTsValue(paletteIds, 0)} as const satisfies readonly PaletteId[];`,
    '',
    `export const overlayScrim = ${formatTsValue(overlayScrim, 0)} as const satisfies Record<ResolvedColorMode, string>;`,
    '',
    `export const palettes = ${formatTsValue(palettes, 0)} as const satisfies { readonly [K in PaletteId]: PaletteDefinition<K> };`,
    '',
  ];

  return lines.join('\n');
}

function formatTsKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key.replace(/'/g, "\\'")}'`;
}

function formatTsValue(value, indentLevel) {
  const indent = '  '.repeat(indentLevel);
  const childIndent = '  '.repeat(indentLevel + 1);

  if (typeof value === 'string') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const items = value.map((item) => `${childIndent}${formatTsValue(item, indentLevel + 1)},`);
    return `[\n${items.join('\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return '{}';
    }
    const lines = entries.map(
      ([k, v]) => `${childIndent}${formatTsKey(k)}: ${formatTsValue(v, indentLevel + 1)},`,
    );
    return `{\n${lines.join('\n')}\n${indent}}`;
  }
  throw new Error(`Unsupported value type in TypeScript emitter: ${typeof value}`);
}
