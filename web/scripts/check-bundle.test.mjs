import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BUDGETS,
  checkBundle,
} from './check-bundle.mjs';

const tempDirs = [];

function makeTempBuildDir() {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-check-bundle-'));
  tempDirs.push(dir);
  return dir;
}

function writeAsset(dir, relPath, content) {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

// Generates high-entropy incompressible ASCII bytes so gzipped size predictably
// exceeds a given byte budget.
function incompressibleBytes(length) {
  let state = 0x12345678;
  const chars = new Array(length);
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chars[i] = String.fromCharCode(33 + (state % 90));
  }
  return chars.join('');
}

function createPassingFixture(overrides = {}) {
  const dir = makeTempBuildDir();

  const assets = {
    'assets/index.js': 'console.log("entry");',
    'assets/index.css': 'body { color: inherit; }',
    'assets/shared.js': 'export const shared = 1;',
    'assets/workspace.js': 'export const Workspace = () => null;',
    'assets/workspace.css': '.workspace { display: grid; }',
    'assets/mail-page.js': 'export const MailPage = () => null;',
    'assets/mail-page.css': '.mail { display: flex; }',
    'assets/lazy-editor.js': 'export const Editor = () => null;',
    'assets/lazy-editor.css': '.notes { display: block; }',
    ...(overrides.assets ?? {}),
  };
  for (const [file, content] of Object.entries(assets)) {
    writeAsset(dir, file, content);
  }

  const manifest = {
    'index.html': {
      file: 'assets/index.js',
      src: 'index.html',
      isEntry: true,
      imports: ['_shared.js'],
      dynamicImports: ['src/shell/workspace.tsx', 'src/mail/mail-page.tsx', 'src/notes/notes-page.tsx'],
      css: ['assets/index.css'],
    },
    '_shared.js': {
      file: 'assets/shared.js',
    },
    'src/shell/workspace.tsx': {
      file: 'assets/workspace.js',
      src: 'src/shell/workspace.tsx',
      isDynamicEntry: true,
      imports: ['index.html'],
      dynamicImports: ['src/mail/compose/compose-sheet.tsx'],
      css: ['assets/workspace.css'],
    },
    'src/mail/mail-page.tsx': {
      file: 'assets/mail-page.js',
      src: 'src/mail/mail-page.tsx',
      isDynamicEntry: true,
      imports: ['index.html', '_shared.js'],
      dynamicImports: ['src/notes/notes-page.tsx'],
      css: ['assets/mail-page.css'],
    },
    'src/notes/notes-page.tsx': {
      file: 'assets/lazy-editor.js',
      src: 'src/notes/notes-page.tsx',
      isDynamicEntry: true,
      imports: ['index.html'],
      css: ['assets/lazy-editor.css'],
    },
    ...(overrides.manifest ?? {}),
  };

  const bundleModules = {
    chunks: {
      'assets/index.js': {
        moduleIds: [
          'src/main.tsx',
          'src/routing/router.tsx',
          'src/styles.css',
          'src/components/ui/toast.css',
          'node_modules/react/index.js',
        ],
        imports: ['assets/shared.js'],
        css: ['assets/index.css'],
      },
      'assets/shared.js': {
        moduleIds: ['src/api/queries.ts'],
        imports: [],
        css: [],
      },
      'assets/workspace.js': {
        moduleIds: [
          'src/shell/workspace.tsx',
          'src/shell/rail.tsx',
          'src/shell/rail.css',
          'src/tasks/rail-badge.css',
          'src/workbench/workbench-stub.css',
          'src/tasks/reminder-toasts.css',
          'src/calendar/reminder-toasts.css',
          'src/drive/uploads.css',
          'src/mail/shell-slots.css',
        ],
        imports: ['assets/index.js'],
        css: ['assets/workspace.css'],
      },
      'assets/mail-page.js': {
        moduleIds: [
          'src/mail/mail-page.tsx',
          'src/mail/mail.css',
          'src/tasks/card-primitives.css',
        ],
        imports: ['assets/index.js', 'assets/shared.js'],
        css: ['assets/mail-page.css'],
      },
      // Dynamic-only chunk containing banned libraries & Pillar CSS must NOT trip static checks.
      'assets/lazy-editor.js': {
        moduleIds: [
          'src/notes/notes-page.tsx',
          'src/notes/notes.css',
          'node_modules/@codemirror/view/dist/index.js',
          'node_modules/@tiptap/react/dist/index.js',
          'node_modules/pdfjs-dist/build/pdf.mjs',
          'node_modules/@atlaskit/pragmatic-drag-and-drop/dist/esm/entry-point/element/adapter.js',
        ],
        imports: ['assets/index.js'],
        css: ['assets/lazy-editor.css'],
      },
      ...(overrides.chunks ?? {}),
    },
    modules: {
      'src/routing/router.tsx': {
        importedIds: [
          'node_modules/@tanstack/react-router/dist/esm/index.js',
          'node_modules/@tanstack/react-query/build/modern/index.js',
          'node_modules/react/index.js',
          'src/api/queries.ts',
          'src/routing/chunk-reload.ts',
          'src/shell/pillars.ts',
          'src/tasks/search-params.ts',
        ],
      },
      'src/routing/chunk-reload.ts': {
        importedIds: [
          'src/shell/unload-guard.ts',
        ],
      },
      'src/shell/workspace.tsx': {
        importedIds: [
          'node_modules/react/index.js',
          'node_modules/zustand/esm/index.mjs',
          'src/api/queries.ts',
          'src/shell/rail.tsx',
          'src/workbench/workbench-store.ts',
        ],
      },
      'src/shell/rail.tsx': {
        importedIds: [
          'node_modules/lucide-react/dist/esm/icons/mail.js',
          'src/components/ui/icon-button.tsx',
          'src/mail/shell-slots.tsx',
          'src/shell/rail.css',
          'src/tasks/rail-badge.tsx',
        ],
      },
      'src/shell/rail.css': {
        importedIds: [],
      },
      ...(overrides.modules ?? {}),
    },
  };

  writeAsset(dir, '.vite/manifest.json', JSON.stringify(manifest, null, 2));
  writeAsset(dir, '.vite/bundle-modules.json', JSON.stringify(bundleModules, null, 2));
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('check-bundle', () => {
  it('passes on a compliant build with lazy banned libs and extracted widget CSS', () => {
    const dir = createPassingFixture();
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.metrics.entry.jsGzipBytes).toBeGreaterThan(0);
    expect(result.metrics.mail.jsGzipBytes).toBeGreaterThan(0);
  });

  it('fails when entry JS gzip size exceeds its budget', () => {
    const dir = createPassingFixture({
      assets: {
        'assets/index.js': incompressibleBytes(2400),
      },
    });
    const result = checkBundle({
      buildDir: dir,
      budgets: {
        entry: { maxJsGzipBytes: 1024, maxCssGzipBytes: 16 * 1024, maxTotalGzipBytes: 220 * 1024 },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'entry-budget-exceeded' && v.message.includes('entry JS'))).toBe(true);
  });

  it('fails when entry CSS gzip size exceeds its budget', () => {
    const dir = createPassingFixture({
      assets: {
        'assets/index.css': incompressibleBytes(2400),
      },
    });
    const result = checkBundle({
      buildDir: dir,
      budgets: {
        entry: { maxJsGzipBytes: DEFAULT_BUDGETS.entry.maxJsGzipBytes, maxCssGzipBytes: 1024 },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'entry-budget-exceeded' && v.message.includes('entry CSS'))).toBe(true);
  });

  it('fails when /mail JS gzip size exceeds its budget', () => {
    const dir = createPassingFixture({
      assets: {
        'assets/mail-page.js': incompressibleBytes(3000),
      },
    });
    const result = checkBundle({
      buildDir: dir,
      budgets: {
        mail: { maxJsGzipBytes: 1500, maxCssGzipBytes: DEFAULT_BUDGETS.mail.maxCssGzipBytes },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'mail-budget-exceeded' && v.message.includes('/mail JS'))).toBe(true);
  });

  it('fails when /mail CSS gzip size exceeds its budget', () => {
    const dir = createPassingFixture({
      assets: {
        'assets/mail-page.css': incompressibleBytes(3000),
      },
    });
    const result = checkBundle({
      buildDir: dir,
      budgets: {
        mail: { maxJsGzipBytes: DEFAULT_BUDGETS.mail.maxJsGzipBytes, maxCssGzipBytes: 1500 },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'mail-budget-exceeded' && v.message.includes('/mail CSS'))).toBe(true);
  });

  it('fails when a banned heavy library appears in the entry static graph', () => {
    const dir = createPassingFixture({
      chunks: {
        'assets/shared.js': {
          moduleIds: [
            'src/api/queries.ts',
            'node_modules/@tiptap/starter-kit/dist/index.js',
          ],
          imports: [],
          css: [],
        },
      },
    });
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'banned-library' && v.message.includes('[entry]') && v.message.includes('@tiptap/*'))).toBe(true);
  });

  it('fails when a banned heavy library appears in the /mail static graph', () => {
    const dir = createPassingFixture({
      chunks: {
        'assets/mail-page.js': {
          moduleIds: [
            'src/mail/mail-page.tsx',
            'src/mail/mail.css',
            'node_modules/@atlaskit/pragmatic-drag-and-drop-hitbox/dist/esm/closest-edge.js',
            'node_modules/pdfjs-dist/build/pdf.mjs',
            'node_modules/@codemirror/state/dist/index.js',
          ],
          imports: ['assets/index.js', 'assets/shared.js'],
          css: ['assets/mail-page.css'],
        },
      },
    });
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'banned-library' && v.message.includes('[mail]') && v.message.includes('pragmatic-drag-and-drop'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'banned-library' && v.message.includes('[mail]') && v.message.includes('pdfjs-dist'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'banned-library' && v.message.includes('[mail]') && v.message.includes('@codemirror/*'))).toBe(true);
  });

  it('fails when Pillar CSS appears in entry, workspace, or /mail static graphs', () => {
    const entryDir = createPassingFixture({
      chunks: {
        'assets/index.js': {
          moduleIds: [
            'src/main.tsx',
            'src/routing/router.tsx',
            'src/styles.css',
            'src/mail/mail.css',
            'src/contacts/contacts.css',
          ],
          imports: ['assets/shared.js'],
          css: ['assets/index.css'],
        },
      },
    });
    const entryRes = checkBundle({ buildDir: entryDir });
    expect(entryRes.ok).toBe(false);
    expect(entryRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[entry]') && v.message.includes('src/mail/mail.css'))).toBe(true);
    expect(entryRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[entry]') && v.message.includes('src/contacts/contacts.css'))).toBe(true);

    const mailDir = createPassingFixture({
      chunks: {
        'assets/mail-page.js': {
          moduleIds: [
            'src/mail/mail-page.tsx',
            'src/mail/mail.css',
            'src/tasks/board.css',
            'src/tasks/dialog/dialog.css',
            'src/calendar/calendar.css',
            'src/contacts/contacts.css',
          ],
          imports: ['assets/index.js', 'assets/shared.js'],
          css: ['assets/mail-page.css'],
        },
      },
    });
    const mailRes = checkBundle({ buildDir: mailDir });
    expect(mailRes.ok).toBe(false);
    expect(mailRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[mail]') && v.message.includes('src/tasks/board.css'))).toBe(true);
    expect(mailRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[mail]') && v.message.includes('src/tasks/dialog/dialog.css'))).toBe(true);
    expect(mailRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[mail]') && v.message.includes('src/calendar/calendar.css'))).toBe(true);
    expect(mailRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[mail]') && v.message.includes('src/contacts/contacts.css'))).toBe(true);

    const workspaceDir = createPassingFixture({
      chunks: {
        'assets/workspace.js': {
          moduleIds: [
            'src/shell/workspace.tsx',
            'src/shell/rail.tsx',
            'src/shell/rail.css',
            'src/contacts/contacts.css',
            'node_modules/@tiptap/react/dist/index.js',
          ],
          imports: ['assets/index.js'],
          css: ['assets/workspace.css'],
        },
      },
    });
    const workspaceRes = checkBundle({ buildDir: workspaceDir });
    expect(workspaceRes.ok).toBe(false);
    expect(workspaceRes.violations.some((v) => v.code === 'banned-pillar-css' && v.message.includes('[workspace]') && v.message.includes('src/contacts/contacts.css'))).toBe(true);
    expect(workspaceRes.violations.some((v) => v.code === 'banned-library' && v.message.includes('[workspace]') && v.message.includes('@tiptap/*'))).toBe(true);
  });

  it('fails when router.tsx or a transitive src/routing/ module imports outside its allowlist', () => {
    const dir = createPassingFixture({
      modules: {
        'src/routing/router.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            'src/mail/mail-page.tsx',
            'src/routing/loaders.ts',
          ],
        },
        'src/routing/loaders.ts': {
          importedIds: [
            'src/settings/layout.tsx',
            'node_modules/yaml/dist/index.js',
          ],
        },
      },
    });
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'router-import-disallowed' && v.message.includes('src/mail/mail-page.tsx'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'router-import-disallowed' && v.message.includes('zustand'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'router-import-disallowed' && v.message.includes('src/routing/loaders.ts') && v.message.includes('src/settings/layout.tsx'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'router-import-disallowed' && v.message.includes('src/routing/loaders.ts') && v.message.includes('yaml'))).toBe(true);
  });

  it('fails when a lazy page or surface leaks transitively into entry or workspace', () => {
    const dir = createPassingFixture({
      chunks: {
        'assets/workspace.js': {
          moduleIds: [
            'src/shell/workspace.tsx',
            'src/shell/rail.tsx',
            'src/shell/rail.css',
            'src/tasks/tasks-page.tsx',
            'src/mail/compose/compose-sheet.tsx',
          ],
          imports: ['assets/index.js'],
          css: ['assets/workspace.css'],
        },
      },
    });
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'banned-lazy-module' && v.message.includes('[workspace]') && v.message.includes('src/tasks/tasks-page.tsx'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'banned-lazy-module' && v.message.includes('[workspace]') && v.message.includes('src/mail/compose/compose-sheet.tsx'))).toBe(true);
  });

  it('allows workbench-stub and workbench-store in shell while banning static workbench-drawer leaks', () => {
    const allowedDir = createPassingFixture({
      modules: {
        'src/shell/workspace.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            'src/api/queries.ts',
            'src/shell/rail.tsx',
            'src/workbench/workbench-store.ts',
            'src/workbench/workbench-stub.tsx',
          ],
        },
      },
    });
    const allowedRes = checkBundle({ buildDir: allowedDir });
    expect(allowedRes.ok).toBe(true);
    expect(allowedRes.violations).toEqual([]);

    const leakedDrawerDir = createPassingFixture({
      chunks: {
        'assets/workspace.js': {
          moduleIds: [
            'src/shell/workspace.tsx',
            'src/shell/rail.tsx',
            'src/shell/rail.css',
            'src/workbench/workbench-drawer.tsx',
          ],
          imports: ['assets/index.js'],
          css: ['assets/workspace.css'],
        },
      },
    });
    const leakedRes = checkBundle({ buildDir: leakedDrawerDir });
    expect(leakedRes.ok).toBe(false);
    expect(
      leakedRes.violations.some(
        (v) => v.code === 'banned-lazy-module' && v.message.includes('[workspace]') && v.message.includes('src/workbench/workbench-drawer.tsx'),
      ),
    ).toBe(true);
  });

  it('fails when an always-loaded shell module statically imports outside its allowlist', () => {
    const dir = createPassingFixture({
      modules: {
        'src/shell/rail.tsx': {
          importedIds: [
            'src/tasks/tasks-page.tsx',
            'node_modules/yaml/dist/index.js',
          ],
        },
      },
    });
    const result = checkBundle({ buildDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.code === 'shell-import-disallowed' && v.message.includes('src/shell/rail.tsx') && v.message.includes('src/tasks/tasks-page.tsx'))).toBe(true);
    expect(result.violations.some((v) => v.code === 'shell-import-disallowed' && v.message.includes('src/shell/rail.tsx') && v.message.includes('yaml'))).toBe(true);
  });

  it('allows src/appearance/use-appearance-mutation.ts in the shell while keeping src/settings/save-preferences.ts disallowed', () => {
    const allowedDir = createPassingFixture({
      modules: {
        'src/shell/workspace.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            'src/api/queries.ts',
            'src/shell/rail.tsx',
            'src/shell/user-menu.tsx',
            'src/workbench/workbench-store.ts',
          ],
        },
        'src/shell/user-menu.tsx': {
          importedIds: [
            'src/appearance/use-appearance-mutation.ts',
            'src/components/ui/menu.tsx',
          ],
        },
      },
    });
    const allowedRes = checkBundle({ buildDir: allowedDir });
    expect(allowedRes.ok).toBe(true);
    expect(allowedRes.violations).toEqual([]);

    const disallowedDir = createPassingFixture({
      modules: {
        'src/shell/workspace.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            'src/api/queries.ts',
            'src/shell/rail.tsx',
            'src/shell/user-menu.tsx',
            'src/workbench/workbench-store.ts',
          ],
        },
        'src/shell/user-menu.tsx': {
          importedIds: [
            'src/settings/save-preferences.ts',
          ],
        },
      },
    });
    const disallowedRes = checkBundle({ buildDir: disallowedDir });
    expect(disallowedRes.ok).toBe(false);
    expect(
      disallowedRes.violations.some(
        (v) =>
          v.code === 'shell-import-disallowed'
          && v.message.includes('src/shell/user-menu.tsx')
          && v.message.includes('src/settings/save-preferences.ts'),
      ),
    ).toBe(true);
  });

  it('fails closed when build metadata is missing or omits CSS sources for a styled chunk', () => {
    const emptyDir = makeTempBuildDir();
    const missingRes = checkBundle({ buildDir: emptyDir });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.violations.some((v) => v.code === 'missing-artifact')).toBe(true);

    const noCssModDir = createPassingFixture({
      chunks: {
        'assets/index.js': {
          moduleIds: ['src/main.tsx', 'src/routing/router.tsx'],
          imports: ['assets/shared.js'],
          css: ['assets/index.css'],
        },
      },
    });
    const noCssRes = checkBundle({ buildDir: noCssModDir });
    expect(noCssRes.ok).toBe(false);
    expect(noCssRes.violations.some((v) => v.code === 'missing-css-modules' && v.message.includes('assets/index.js'))).toBe(true);
  });

  it('allows first-party ../packages/api-client imports in router/shell while rejecting unapproved or escaping ../packages/* imports', () => {
    const allowedDir = createPassingFixture({
      modules: {
        'src/routing/router.tsx': {
          importedIds: [
            'node_modules/@tanstack/react-router/dist/esm/index.js',
            'node_modules/@tanstack/react-query/build/modern/index.js',
            'node_modules/react/index.js',
            '../packages/api-client/src/index.ts',
            'src/api/queries.ts',
            'src/routing/chunk-reload.ts',
            'src/shell/pillars.ts',
            'src/tasks/search-params.ts',
          ],
        },
        'src/shell/workspace.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            '../packages/api-client/src/result.ts',
            'src/api/queries.ts',
            'src/shell/rail.tsx',
            'src/workbench/workbench-store.ts',
          ],
        },
      },
    });
    const allowedRes = checkBundle({ buildDir: allowedDir });
    expect(allowedRes.ok).toBe(true);
    expect(allowedRes.violations).toEqual([]);

    const disallowedDir = createPassingFixture({
      modules: {
        'src/shell/workspace.tsx': {
          importedIds: [
            'node_modules/react/index.js',
            'node_modules/zustand/esm/index.mjs',
            '../packages/notes-editor-core/src/index.ts',
            '../packages/api-client/../../secret.ts',
            '../packages/api-client/node_modules/yaml/dist/index.js',
            'src/api/queries.ts',
            'src/shell/rail.tsx',
            'src/workbench/workbench-store.ts',
          ],
        },
      },
    });
    const disallowedRes = checkBundle({ buildDir: disallowedDir });
    expect(disallowedRes.ok).toBe(false);
    expect(
      disallowedRes.violations.some(
        (v) => v.code === 'shell-import-disallowed' && v.message.includes('@outpost/notes-editor-core'),
      ),
    ).toBe(true);
    expect(
      disallowedRes.violations.some(
        (v) => v.code === 'shell-import-disallowed' && v.message.includes('../packages/api-client/../../secret.ts'),
      ),
    ).toBe(true);
    expect(
      disallowedRes.violations.some(
        (v) => v.code === 'shell-import-disallowed' && v.message.includes('yaml'),
      ),
    ).toBe(true);
  });
});
