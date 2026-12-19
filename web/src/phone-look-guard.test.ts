import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PHONE_MEDIA_QUERY } from './lib/phone';

const srcRoot = dirname(fileURLToPath(import.meta.url));
const ALLOWED_PHONE_QUERY_FILE = 'lib/phone.ts';
const ALLOWED_SURFACE_WRITER_FILE = 'appearance/theme.ts';

function walkSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, dirent.name);
    if (dirent.isDirectory()) {
      files.push(...walkSourceFiles(full));
    } else if (
      dirent.isFile()
      && /\.(?:css|tsx?)$/.test(dirent.name)
      && !/\.(?:test|spec)\.tsx?$/.test(dirent.name)
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

/** Strips CSS block comments while preserving line breaks so line numbers stay exact. */
function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const PHONE_MEDIA_PATTERNS: RegExp[] = [
  // Width-based phone / tablet cutoff (768px / 767px) in range or legacy syntax.
  /\bwidth\s*(?:<|<=|>=|>)\s*76[78]px\b/i,
  /\b76[78]px\s*(?:<|<=|>=|>)\s*width\b/i,
  /\b(?:max|min)-width\s*:\s*76[78]px\b/i,
  // Height-based landscape phone cutoff (500px / 499px) in range or legacy syntax.
  /\bheight\s*(?:<|<=|>=|>)\s*(?:499|500)px\b/i,
  /\b(?:499|500)px\s*(?:<|<=|>=|>)\s*height\b/i,
  /\b(?:max|min)-height\s*:\s*(?:499|500)px\b/i,
  // Coarse pointer combined with a viewport height check (landscape phone query).
  /\bpointer\s*:\s*coarse\b[^;{]*\b(?:max-|min-)?height\b/i,
  /\b(?:max-|min-)?height\b[^;{]*\bpointer\s*:\s*coarse\b/i,
];

function matchesPhoneMediaCondition(condition: string): boolean {
  return PHONE_MEDIA_PATTERNS.some((pattern) => pattern.test(condition));
}

/** Extracts the body inside a `{ ... }` block starting at `openBraceIndex`. */
function extractBraceBlock(source: string, openBraceIndex: number): string {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex + 1, i);
    }
  }
  return source.slice(openBraceIndex + 1);
}

/**
 * Scans CSS source for:
 * 1. Stray phone-layout `@media` queries (all phone styling must key off
 *    `[data-surface="phone"]` or `:root:not([data-surface="phone"])`).
 * 2. Phone-side Surface branching (combining phone queries or
 *    `[data-surface="phone"]` with desktop Surface styles `inset`/`hybrid`/`flat`,
 *    except sharing an identical flat edge-to-edge rule via
 *    `:is([data-surface="flat"], [data-surface="phone"])`).
 */
export function scanCssForPhoneViolations(relPath: string, source: string): string[] {
  const stripped = stripCssComments(source);
  const violations: string[] = [];

  const mediaRe = /@media\b([^{;]+)\{/g;
  for (const match of stripped.matchAll(mediaRe)) {
    const condition = match[1]!.replace(/\s+/g, ' ').trim();
    const index = match.index ?? 0;
    const line = lineNumberAt(stripped, index);
    if (matchesPhoneMediaCondition(condition)) {
      violations.push(`${relPath}:${line}: stray phone @media query (${condition}) — use [data-surface="phone"] instead`);
      const block = extractBraceBlock(stripped, index + match[0].length - 1);
      if (/\[data-surface=["'](?:inset|hybrid|flat)["']\]/i.test(block)) {
        violations.push(`${relPath}:${line}: phone-side Surface branching inside @media (${condition})`);
      }
    }
  }

  // Inspect each selector preamble before `{` for phone-side Surface branching.
  const lines = stripped.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    if (!lineText.includes('data-surface')) continue;
    const line = idx + 1;

    // Phone must never share inset or hybrid rules.
    if (
      /data-surface=["']phone["']/.test(lineText)
      && /data-surface=["'](?:inset|hybrid)["']/.test(lineText)
    ) {
      violations.push(`${relPath}:${line}: phone selector mixes with inset/hybrid Surface style`);
      continue;
    }

    // Pairing `[data-surface="phone"]` and `[data-surface="flat"]` is only valid
    // inside `:is(...)` / `:where(...)` to share an identical edge-to-edge rule,
    // never as a compound/descendant branch.
    if (
      /data-surface=["']phone["']/.test(lineText)
      && /data-surface=["']flat["']/.test(lineText)
    ) {
      const normalized = lineText.replace(/\s+/g, ' ');
      const sharedFlatAndPhone = /:(?:is|where)\(\s*\[data-surface=["'](?:flat|phone)["']\]\s*,\s*\[data-surface=["'](?:flat|phone)["']\]\s*\)/.test(normalized);
      if (!sharedFlatAndPhone) {
        violations.push(`${relPath}:${line}: phone selector branches with flat Surface style`);
      }
    }

    // Reject phone rules that inspect a saved/preferred Surface attribute.
    if (
      /data-surface=["']phone["']/.test(lineText)
      && /data-(?:saved|preferred|user)-surface/i.test(lineText)
    ) {
      violations.push(`${relPath}:${line}: phone selector branches on saved Surface attribute`);
    }
  }

  return violations;
}

/**
 * Scans TS/TSX AST string literals for raw phone media queries outside
 * `web/src/lib/phone.ts`, and ensures only `web/src/appearance/theme.ts`
 * mutates `dataset.surface` / `data-surface`.
 */
export function scanTsForPhoneViolations(relPath: string, source: string): string[] {
  // Skip full TypeScript AST parsing (including huge generated files such as
  // api/schema.d.ts) when the file contains none of the tokens that can match.
  if (!/(?:76[78]px|(?:499|500)px|coarse|data-surface|dataset)/i.test(source)) {
    return [];
  }

  const violations: string[] = [];
  const kind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const ast = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, false, kind);

  const checkText = (node: ts.Node, text: string) => {
    if (relPath === ALLOWED_PHONE_QUERY_FILE) return;
    if (matchesPhoneMediaCondition(text)) {
      const line = lineNumberAt(source, node.getStart(ast));
      violations.push(`${relPath}:${line}: raw phone media query string (${JSON.stringify(text)}) — import from lib/phone.ts`);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkText(node, node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkText(node, node.text);
    }

    if (relPath !== ALLOWED_SURFACE_WRITER_FILE) {
      // Catch `...dataset.surface = ...`
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left)
        && node.left.name.text === 'surface'
        && ts.isPropertyAccessExpression(node.left.expression)
        && node.left.expression.name.text === 'dataset'
      ) {
        const line = lineNumberAt(source, node.getStart(ast));
        violations.push(`${relPath}:${line}: direct dataset.surface write outside ${ALLOWED_SURFACE_WRITER_FILE}`);
      }
      // Catch `...setAttribute('data-surface', ...)`
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'setAttribute'
        && node.arguments.length >= 1
        && ts.isStringLiteral(node.arguments[0]!)
        && node.arguments[0]!.text === 'data-surface'
      ) {
        const line = lineNumberAt(source, node.getStart(ast));
        violations.push(`${relPath}:${line}: direct setAttribute("data-surface") outside ${ALLOWED_SURFACE_WRITER_FILE}`);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(ast);
  return violations;
}

describe('phone look source-scan guard', () => {
  it('keeps the single phone viewport definition in web/src/lib/phone.ts', () => {
    expect(PHONE_MEDIA_QUERY).toBe('(width < 768px), ((height < 500px) and (pointer: coarse))');
  });

  it('forbids stray phone-layout @media queries and phone-side Surface branching across web/src/**', () => {
    const violations: string[] = [];
    for (const file of walkSourceFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      if (file.endsWith('.css')) {
        violations.push(...scanCssForPhoneViolations(rel, source));
      } else {
        violations.push(...scanTsForPhoneViolations(rel, source));
      }
    }
    expect(violations).toEqual([]);
  });

  it('catches stray phone @media queries, raw matchMedia strings, and phone-side Surface branching', () => {
    expect(scanCssForPhoneViolations('fake/a.css', '@media (width < 768px) { .x { display: none; } }')).toEqual([
      'fake/a.css:1: stray phone @media query ((width < 768px)) — use [data-surface="phone"] instead',
    ]);
    expect(scanCssForPhoneViolations('fake/b.css', '@media (max-width: 767px) { :root[data-surface="inset"] .x { margin: 0; } }')).toEqual([
      'fake/b.css:1: stray phone @media query ((max-width: 767px)) — use [data-surface="phone"] instead',
      'fake/b.css:1: phone-side Surface branching inside @media ((max-width: 767px))',
    ]);
    expect(scanCssForPhoneViolations('fake/c.css', '@media (width >= 768px) and (not ((pointer: coarse) and (height < 500px))) { .x {} }')).toEqual([
      'fake/c.css:1: stray phone @media query ((width >= 768px) and (not ((pointer: coarse) and (height < 500px)))) — use [data-surface="phone"] instead',
    ]);
    expect(scanCssForPhoneViolations('fake/d.css', '@media (max-height: 499px) { .x {} }')).toEqual([
      'fake/d.css:1: stray phone @media query ((max-height: 499px)) — use [data-surface="phone"] instead',
    ]);
    expect(scanCssForPhoneViolations('fake/e.css', ':root:is([data-surface="inset"], [data-surface="phone"]) .x {}')).toEqual([
      'fake/e.css:1: phone selector mixes with inset/hybrid Surface style',
    ]);
    expect(scanCssForPhoneViolations('fake/f.css', ':root[data-surface="phone"][data-surface="flat"] .x {}')).toEqual([
      'fake/f.css:1: phone selector branches with flat Surface style',
    ]);
    expect(scanCssForPhoneViolations('fake/g.css', ':root:is([data-surface="flat"], [data-surface="phone"]) .work-surface { margin: 0; }')).toEqual([]);

    expect(
      scanTsForPhoneViolations('fake/phone.ts', `const q = window.matchMedia('(width < 768px)'); document.documentElement.dataset.surface = 'inset';`),
    ).toEqual([
      `fake/phone.ts:1: raw phone media query string ("(width < 768px)") — import from lib/phone.ts`,
      'fake/phone.ts:1: direct dataset.surface write outside appearance/theme.ts',
    ]);
    expect(
      scanTsForPhoneViolations('lib/phone.ts', `export const PHONE_MEDIA_QUERY = '(width < 768px), ((height < 500px) and (pointer: coarse))';`),
    ).toEqual([]);
  });
});
