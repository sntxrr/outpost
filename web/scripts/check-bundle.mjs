import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const KiB = 1024;

// Gzipped byte budgets derived from post-Phase-1/2/3 measurements on rc4-fixes (+20% headroom),
// with /mail JS re-baselined on Wave 5 (measured 484.2 KiB Linux / 483.4 KiB macOS -> 500 KiB ceiling):
//   entry: JS 147.7 KiB -> 178 KiB ceiling; CSS 12.5 KiB -> 16 KiB ceiling;
//          combined entry total 160.2 KiB -> 193 KiB ceiling (+20%, strictly <= 220 KiB hard cap).
//   /mail: JS 484.2 KiB -> 500 KiB ceiling; CSS 45.5 KiB -> 55 KiB ceiling.
export const DEFAULT_BUDGETS = {
  entry: {
    maxJsGzipBytes: 178 * KiB,
    maxCssGzipBytes: 16 * KiB,
    maxTotalGzipBytes: 193 * KiB,
  },
  mail: {
    maxJsGzipBytes: 500 * KiB,
    maxCssGzipBytes: 55 * KiB,
  },
};

export const BANNED_LIBRARIES = [
  { name: '@tiptap/*', pattern: /(?:^|\/)node_modules\/@tiptap\// },
  { name: '@codemirror/*', pattern: /(?:^|\/)node_modules\/@codemirror\// },
  { name: 'pdfjs-dist', pattern: /(?:^|\/)node_modules\/pdfjs-dist(?:\/|$)/ },
  {
    name: '@atlaskit/pragmatic-drag-and-drop',
    pattern: /(?:^|\/)node_modules\/@atlaskit\/pragmatic-drag-and-drop(?:[-/]|$)/,
  },
];

// Full Pillar stylesheets banned from entry and workspace shell static graphs.
// Extracted shell-widget/primitive CSS files (e.g. tasks/card-primitives.css,
// tasks/rail-badge.css, workbench/workbench-stub.css, tasks/reminder-toasts.css,
// calendar/reminder-toasts.css, drive/uploads.css, mail/shell-slots.css) are
// intentionally excluded from this list.
export const ALL_PILLAR_CSS = new Set([
  'src/mail/mail.css',
  'src/tasks/tasks.css',
  'src/tasks/board.css',
  'src/tasks/list.css',
  'src/tasks/sidebar.css',
  'src/tasks/dialog/dialog.css',
  'src/calendar/calendar.css',
  'src/drive/drive.css',
  'src/contacts/contacts.css',
  'src/notes/notes.css',
  '../packages/notes-editor-core/src/styles/editor.css',
  '../packages/notes-editor-core/src/external-links.css',
  '../packages/notes-editor-core/src/item-links.css',
  '../packages/notes-editor-core/src/table-editor.css',
]);

// Signed-in /mail legitimately loads src/mail/mail.css; all other Pillar stylesheets
// (including Contacts, Tasks, Calendar, Drive, and Notes) are banned from /mail.
export const MAIL_BANNED_PILLAR_CSS = new Set(
  [...ALL_PILLAR_CSS].filter((css) => css !== 'src/mail/mail.css'),
);

// Heavy lazy page & surface entrypoints that must never be pulled statically
// into entry, workspace, or /mail (even transitively through an allowlisted shell module).
export const BANNED_LAZY_MODULES = new Set([
  'src/account/auth.tsx',
  'src/admin/layout.tsx',
  'src/calendar/agenda.tsx',
  'src/components/ui/kit.tsx',
  'src/contacts/add-contact-sheet.tsx',
  'src/contacts/contacts-page.tsx',
  'src/drive/browser.tsx',
  'src/drive/drive-previewer.tsx',
  'src/drive/folder-picker.tsx',
  'src/drive/item-picker.tsx',
  'src/preview/file-previewer.tsx',
  'src/mail/compose/compose-sheet.tsx',
  'src/mail/compose/compose-window.tsx',
  'src/mail/mail-page.tsx',
  'src/notes/markdown-editor.tsx',
  'src/notes/notes-page.tsx',
  'src/settings/layout.tsx',
  'src/shares/public.tsx',
  'src/tasks/dialog/host.tsx',
  'src/tasks/task-dialog.tsx',
  'src/tasks/tasks-page.tsx',
  'src/workbench/workbench-drawer.tsx',
]);

// Explicit allowlist of lightweight leaf modules that web/src/routing/
// always-loaded modules may statically import outside web/src/routing/.
export const ROUTER_ALLOWED_SRC_IMPORTS = new Set([
  'src/account/auth-links.ts',
  'src/account/standalone.tsx',
  'src/admin/sections.ts',
  'src/api/queries.ts',
  'src/appearance/use-appearance.ts',
  'src/calendar/dates.ts',
  'src/calendar/webcal.ts',
  'src/components/ui/toast.tsx',
  'src/contacts/search-query.ts',
  'src/drive/search-query.ts',
  'src/lib/date-time.ts',
  'src/lib/overlay-history.ts',
  'src/mail/mailto.ts',
  'src/mail/search-query.ts',
  'src/notes/search-query.ts',
  'src/shell/pillars.ts',
  'src/shell/unload-guard.ts',
  'src/tasks/search-params.ts',
]);

export const ROUTER_ALLOWED_PACKAGES = new Set([
  '@outpost/api-client',
  '@tanstack/react-query',
  '@tanstack/react-router',
  'react',
]);

// Explicit allowlist of lightweight leaf modules that always-loaded web/src/shell/
// modules may statically import outside web/src/shell/.
export const SHELL_ALLOWED_SRC_IMPORTS = new Set([
  'src/account/step-up.tsx',
  'src/admin/hidden-notices.ts',
  'src/admin/mobile-push-queries.ts',
  'src/admin/notices.tsx',
  'src/admin/storage-queries.ts',
  'src/api/client.ts',
  'src/api/queries.ts',
  'src/api/result.ts',
  'src/api/tags.ts',
  'src/appearance/use-appearance-mutation.ts',
  'src/appearance/use-appearance.ts',
  'src/calendar/event-draft-store.ts',
  'src/calendar/reminder-toasts.tsx',
  'src/calendar/search-adapter.ts',
  'src/components/ui/highlighted-text.tsx',
  'src/components/ui/icon-button.tsx',
  'src/components/ui/key-chips.tsx',
  'src/components/ui/menu.tsx',
  'src/components/ui/popover.tsx',
  'src/components/ui/tag-pill-list.tsx',
  'src/components/ui/toast.tsx',
  'src/contacts/contact-draft-store.ts',
  'src/contacts/search-adapter.ts',
  'src/drive/search-adapter.ts',
  'src/drive/uploads.tsx',
  'src/lib/date-time.ts',
  'src/lib/overlay-history.ts',
  'src/lib/phone.ts',
  'src/lib/tags.ts',
  'src/mail/accounts-query.ts',
  'src/mail/compose/store.ts',
  'src/mail/follow-ups-query.ts',
  'src/mail/live-mail.tsx',
  'src/mail/outbox/outbox-query.ts',
  'src/mail/rule-runs-query.ts',
  'src/mail/search-adapter.ts',
  'src/mail/shell-slots.tsx',
  'src/mail/unified-nav.tsx',
  'src/mail/views-query.ts',
  'src/notes/note-draft-store.ts',
  'src/notes/note-recovery.ts',
  'src/notes/search-adapter.ts',
  'src/notifications/dismissals.ts',
  'src/notifications/web-push.ts',
  'src/realtime/use-workspace-events.ts',
  'src/routing/next.ts',
  'src/settings/mail-reconnect-hash.ts',
  'src/settings/sections.ts',
  'src/settings/storage-queries.ts',
  'src/settings/sync-queries.ts',
  'src/shortcuts/fixed-keys.ts',
  'src/shortcuts/registry.ts',
  'src/shortcuts/use-shortcuts.ts',
  'src/tasks/rail-badge.tsx',
  'src/tasks/reminder-toasts.tsx',
  'src/tasks/search-params.ts',
  'src/workbench/workbench-store.ts',
  'src/workbench/workbench-stub.tsx',
]);

export const SHELL_ALLOWED_PACKAGES = new Set([
  '@base-ui/react',
  '@outpost/api-client',
  '@tanstack/react-query',
  '@tanstack/react-router',
  'lucide-react',
  'react',
  'zustand',
]);

function formatKiB(bytes) {
  return `${(bytes / KiB).toFixed(1)} KiB`;
}

function normalizePath(value) {
  return String(value).replaceAll('\\', '/');
}

function extractPackageName(moduleId) {
  const normalized = normalizePath(moduleId);
  const marker = 'node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (!parts[0]) return null;
  if (parts[0].startsWith('@')) {
    return parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0];
}

function extractFirstPartyPackageName(moduleId) {
  const normalized = normalizePath(moduleId);
  const prefix = '../packages/';
  if (!normalized.startsWith(prefix)) return null;
  const rest = normalized.slice(prefix.length);
  const parts = rest.split('/');
  if (parts.length < 2 || !parts[0] || parts[0] === '.' || parts[0] === '..') return null;
  if (parts.some((part) => part === '..' || part === 'node_modules')) return null;
  return `@outpost/${parts[0]}`;
}

function resolveInsideBuildDir(buildDir, relativeFile) {
  const root = resolve(buildDir);
  const abs = resolve(root, relativeFile);
  if (abs !== root && !abs.startsWith(root + '/') && !abs.startsWith(root + '\\')) {
    return null;
  }
  return abs;
}

function collectStaticGraph(manifest, rootKeys, graphName, violations) {
  const visited = new Set();
  const jsFiles = new Set();
  const cssFiles = new Set();
  const manifestEntries = [];
  const queue = [...rootKeys];

  while (queue.length > 0) {
    const key = queue.shift();
    if (visited.has(key)) continue;
    visited.add(key);
    const entry = manifest[key];
    if (!entry || typeof entry !== 'object') {
      violations.push({
        code: 'missing-manifest-entry',
        message: `[${graphName}] manifest entry "${key}" is missing from .vite/manifest.json`,
      });
      continue;
    }
    manifestEntries.push({ key, entry });
    if (typeof entry.file === 'string' && entry.file.length > 0) {
      if (entry.file.endsWith('.css')) {
        cssFiles.add(entry.file);
      } else {
        jsFiles.add(entry.file);
      }
    }
    for (const cssFile of entry.css ?? []) {
      cssFiles.add(cssFile);
    }
    for (const imp of entry.imports ?? []) {
      queue.push(imp);
    }
  }

  return {
    jsFiles: [...jsFiles].sort(),
    cssFiles: [...cssFiles].sort(),
    manifestEntries,
  };
}

function measureGzipBytes(buildDir, files, graphName, violations) {
  let total = 0;
  for (const file of files) {
    const abs = resolveInsideBuildDir(buildDir, file);
    if (!abs || !existsSync(abs)) {
      violations.push({
        code: 'missing-asset-file',
        message: `[${graphName}] build output file "${file}" is missing`,
      });
      continue;
    }
    total += gzipSync(readFileSync(abs)).length;
  }
  return total;
}

function collectGraphModules(graph, bundleModules, graphName, violations) {
  const modules = new Set();
  const chunkHasManifestCss = new Set();
  for (const { entry } of graph.manifestEntries) {
    if (entry.file && !entry.file.endsWith('.css') && (entry.css?.length ?? 0) > 0) {
      chunkHasManifestCss.add(entry.file);
    }
  }

  for (const chunkFile of graph.jsFiles) {
    const chunkInfo = bundleModules.chunks?.[chunkFile];
    if (!chunkInfo || !Array.isArray(chunkInfo.moduleIds)) {
      violations.push({
        code: 'missing-chunk-modules',
        message: `[${graphName}] chunk "${chunkFile}" is missing from .vite/bundle-modules.json`,
      });
      continue;
    }
    let sawCss = false;
    for (const rawId of chunkInfo.moduleIds) {
      const id = normalizePath(rawId);
      modules.add(id);
      if (id.endsWith('.css')) sawCss = true;
    }
    const expectsCss = chunkHasManifestCss.has(chunkFile) || (chunkInfo.css?.length ?? 0) > 0;
    if (expectsCss && !sawCss) {
      violations.push({
        code: 'missing-css-modules',
        message: `[${graphName}] chunk "${chunkFile}" emits CSS but has no .css source entries in .vite/bundle-modules.json`,
      });
    }
  }
  return modules;
}

function collectDynamicRouteModules(graph, excluded = new Set()) {
  const lazyModules = new Set(BANNED_LAZY_MODULES);
  for (const { entry } of graph.manifestEntries) {
    for (const dyn of entry?.dynamicImports ?? []) {
      const normalized = normalizePath(dyn);
      if (normalized.startsWith('src/') && !excluded.has(normalized)) {
        lazyModules.add(normalized);
      }
    }
  }
  for (const mod of excluded) lazyModules.delete(mod);
  return lazyModules;
}

function checkBannedModules(graphName, moduleSet, bannedPillarCss, bannedLazyModules, violations) {
  const sorted = [...moduleSet].sort();
  for (const mod of sorted) {
    for (const lib of BANNED_LIBRARIES) {
      if (lib.pattern.test(mod)) {
        violations.push({
          code: 'banned-library',
          message: `[${graphName}] banned library ${lib.name} appeared in static graph via "${mod}"`,
        });
      }
    }
    if (bannedPillarCss.has(mod)) {
      violations.push({
        code: 'banned-pillar-css',
        message: `[${graphName}] banned Pillar CSS "${mod}" appeared in static graph`,
      });
    }
    if (bannedLazyModules && bannedLazyModules.has(mod)) {
      violations.push({
        code: 'banned-lazy-module',
        message: `[${graphName}] lazy route/surface module "${mod}" appeared in static graph`,
      });
    }
  }
}

function checkImportBoundary(sourceModule, importedIds, localPrefix, allowedSrc, allowedPkgs, code, violations) {
  for (const rawTarget of importedIds) {
    const target = normalizePath(rawTarget);
    if (target.startsWith(localPrefix)) continue;
    if (target.startsWith('src/')) {
      if (!allowedSrc.has(target)) {
        violations.push({
          code,
          message: `disallowed static import from "${sourceModule}" -> "${target}"`,
        });
      }
      continue;
    }
    if (target.startsWith('node_modules/') || target.includes('/node_modules/')) {
      const pkg = extractPackageName(target);
      if (!pkg || !allowedPkgs.has(pkg)) {
        violations.push({
          code,
          message: `disallowed static package import from "${sourceModule}" -> "${pkg ?? target}" ("${target}")`,
        });
      }
      continue;
    }
    const localPkg = extractFirstPartyPackageName(target);
    if (localPkg) {
      if (!allowedPkgs.has(localPkg)) {
        violations.push({
          code,
          message: `disallowed static package import from "${sourceModule}" -> "${localPkg}" ("${target}")`,
        });
      }
      continue;
    }
    violations.push({
      code,
      message: `disallowed static import from "${sourceModule}" -> "${target}"`,
    });
  }
}

function collectAlwaysLoadedPrefixModules(graphModules, bundleModules, prefix, requiredEntry) {
  const found = new Set();
  for (const mod of graphModules) {
    if (mod.startsWith(prefix)) found.add(mod);
  }
  // Follow static same-prefix edges so every reachable always-loaded module under
  // `prefix` is checked even when chunked separately from `requiredEntry`.
  const queue = [...found];
  if (bundleModules.modules?.[requiredEntry] && !found.has(requiredEntry)) {
    found.add(requiredEntry);
    queue.push(requiredEntry);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    const info = bundleModules.modules?.[current];
    if (!info || !Array.isArray(info.importedIds)) continue;
    for (const rawTarget of info.importedIds) {
      const target = normalizePath(rawTarget);
      if (target.startsWith(prefix) && !found.has(target)) {
        found.add(target);
        queue.push(target);
      }
    }
  }
  return [...found].sort();
}

export function checkBundle(options = {}) {
  const defaultBuildDir = resolve(dirname(fileURLToPath(import.meta.url)), '../build');
  const buildDir = resolve(options.buildDir ?? defaultBuildDir);
  const budgets = {
    entry: { ...DEFAULT_BUDGETS.entry, ...(options.budgets?.entry ?? {}) },
    mail: { ...DEFAULT_BUDGETS.mail, ...(options.budgets?.mail ?? {}) },
  };
  const routerAllowedSrc = options.routerAllowedSrc ?? ROUTER_ALLOWED_SRC_IMPORTS;
  const routerAllowedPkgs = options.routerAllowedPackages ?? ROUTER_ALLOWED_PACKAGES;
  const shellAllowedSrc = options.shellAllowedSrc ?? SHELL_ALLOWED_SRC_IMPORTS;
  const shellAllowedPkgs = options.shellAllowedPackages ?? SHELL_ALLOWED_PACKAGES;

  const violations = [];
  const manifestPath = join(buildDir, '.vite', 'manifest.json');
  const modulesPath = join(buildDir, '.vite', 'bundle-modules.json');

  if (!existsSync(manifestPath)) {
    violations.push({
      code: 'missing-artifact',
      message: `missing build manifest at ${manifestPath} (run "npm --prefix web run build" first)`,
    });
  }
  if (!existsSync(modulesPath)) {
    violations.push({
      code: 'missing-artifact',
      message: `missing bundle module map at ${modulesPath} (run "npm --prefix web run build" first)`,
    });
  }
  if (violations.length > 0) {
    return { ok: false, violations, metrics: null };
  }

  let manifest;
  let bundleModules;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    violations.push({
      code: 'invalid-artifact',
      message: `failed to parse ${manifestPath}: ${err.message}`,
    });
  }
  try {
    bundleModules = JSON.parse(readFileSync(modulesPath, 'utf8'));
  } catch (err) {
    violations.push({
      code: 'invalid-artifact',
      message: `failed to parse ${modulesPath}: ${err.message}`,
    });
  }
  if (violations.length > 0) {
    return { ok: false, violations, metrics: null };
  }

  if (!bundleModules || typeof bundleModules !== 'object' || !bundleModules.chunks || !bundleModules.modules) {
    violations.push({
      code: 'invalid-artifact',
      message: `${modulesPath} must contain "chunks" and "modules" objects`,
    });
    return { ok: false, violations, metrics: null };
  }

  const entryGraph = collectStaticGraph(manifest, ['index.html'], 'entry', violations);
  const workspaceGraph = collectStaticGraph(manifest, ['index.html', 'src/shell/workspace.tsx'], 'workspace', violations);
  const mailGraph = collectStaticGraph(
    manifest,
    ['index.html', 'src/shell/workspace.tsx', 'src/mail/mail-page.tsx'],
    'mail',
    violations,
  );

  const entryJsGz = measureGzipBytes(buildDir, entryGraph.jsFiles, 'entry', violations);
  const entryCssGz = measureGzipBytes(buildDir, entryGraph.cssFiles, 'entry', violations);
  const entryTotalGz = entryJsGz + entryCssGz;

  const workspaceJsGz = measureGzipBytes(buildDir, workspaceGraph.jsFiles, 'workspace', violations);
  const workspaceCssGz = measureGzipBytes(buildDir, workspaceGraph.cssFiles, 'workspace', violations);

  const mailJsGz = measureGzipBytes(buildDir, mailGraph.jsFiles, 'mail', violations);
  const mailCssGz = measureGzipBytes(buildDir, mailGraph.cssFiles, 'mail', violations);
  const mailTotalGz = mailJsGz + mailCssGz;

  if (entryJsGz > budgets.entry.maxJsGzipBytes) {
    violations.push({
      code: 'entry-budget-exceeded',
      message: `entry JS gzip size ${formatKiB(entryJsGz)} (${entryJsGz} B) exceeds budget ${formatKiB(budgets.entry.maxJsGzipBytes)} (${budgets.entry.maxJsGzipBytes} B)`,
    });
  }
  if (entryCssGz > budgets.entry.maxCssGzipBytes) {
    violations.push({
      code: 'entry-budget-exceeded',
      message: `entry CSS gzip size ${formatKiB(entryCssGz)} (${entryCssGz} B) exceeds budget ${formatKiB(budgets.entry.maxCssGzipBytes)} (${budgets.entry.maxCssGzipBytes} B)`,
    });
  }
  if (budgets.entry.maxTotalGzipBytes != null && entryTotalGz > budgets.entry.maxTotalGzipBytes) {
    violations.push({
      code: 'entry-budget-exceeded',
      message: `entry total gzip size ${formatKiB(entryTotalGz)} (${entryTotalGz} B) exceeds budget ${formatKiB(budgets.entry.maxTotalGzipBytes)} (${budgets.entry.maxTotalGzipBytes} B)`,
    });
  }

  if (mailJsGz > budgets.mail.maxJsGzipBytes) {
    violations.push({
      code: 'mail-budget-exceeded',
      message: `/mail JS gzip size ${formatKiB(mailJsGz)} (${mailJsGz} B) exceeds budget ${formatKiB(budgets.mail.maxJsGzipBytes)} (${budgets.mail.maxJsGzipBytes} B)`,
    });
  }
  if (mailCssGz > budgets.mail.maxCssGzipBytes) {
    violations.push({
      code: 'mail-budget-exceeded',
      message: `/mail CSS gzip size ${formatKiB(mailCssGz)} (${mailCssGz} B) exceeds budget ${formatKiB(budgets.mail.maxCssGzipBytes)} (${budgets.mail.maxCssGzipBytes} B)`,
    });
  }

  const entryModules = collectGraphModules(entryGraph, bundleModules, 'entry', violations);
  const workspaceModules = collectGraphModules(workspaceGraph, bundleModules, 'workspace', violations);
  const mailModules = collectGraphModules(mailGraph, bundleModules, 'mail', violations);

  const entryBannedLazy = collectDynamicRouteModules(entryGraph);
  const workspaceBannedLazy = collectDynamicRouteModules(
    workspaceGraph,
    new Set(['src/shell/workspace.tsx']),
  );
  const mailBannedLazy = collectDynamicRouteModules(
    mailGraph,
    new Set(['src/shell/workspace.tsx', 'src/mail/mail-page.tsx']),
  );

  checkBannedModules('entry', entryModules, ALL_PILLAR_CSS, entryBannedLazy, violations);
  checkBannedModules('workspace', workspaceModules, ALL_PILLAR_CSS, workspaceBannedLazy, violations);
  checkBannedModules('mail', mailModules, MAIL_BANNED_PILLAR_CSS, mailBannedLazy, violations);

  const alwaysLoadedRouting = collectAlwaysLoadedPrefixModules(
    entryModules,
    bundleModules,
    'src/routing/',
    'src/routing/router.tsx',
  );
  if (!alwaysLoadedRouting.includes('src/routing/router.tsx')) {
    violations.push({
      code: 'missing-module-metadata',
      message: 'module "src/routing/router.tsx" is missing from .vite/bundle-modules.json',
    });
  }
  for (const routingMod of alwaysLoadedRouting) {
    const meta = bundleModules.modules[routingMod];
    if (!meta || !Array.isArray(meta.importedIds)) {
      violations.push({
        code: 'missing-module-metadata',
        message: `always-loaded routing module "${routingMod}" is missing from .vite/bundle-modules.json`,
      });
      continue;
    }
    checkImportBoundary(
      routingMod,
      meta.importedIds,
      'src/routing/',
      routerAllowedSrc,
      routerAllowedPkgs,
      'router-import-disallowed',
      violations,
    );
  }

  const alwaysLoadedShell = collectAlwaysLoadedPrefixModules(
    workspaceModules,
    bundleModules,
    'src/shell/',
    'src/shell/workspace.tsx',
  );
  if (!alwaysLoadedShell.includes('src/shell/workspace.tsx')) {
    violations.push({
      code: 'missing-module-metadata',
      message: 'module "src/shell/workspace.tsx" is missing from always-loaded shell graph',
    });
  }
  for (const shellMod of alwaysLoadedShell) {
    const meta = bundleModules.modules[shellMod];
    if (!meta || !Array.isArray(meta.importedIds)) {
      violations.push({
        code: 'missing-module-metadata',
        message: `always-loaded shell module "${shellMod}" is missing from .vite/bundle-modules.json`,
      });
      continue;
    }
    checkImportBoundary(
      shellMod,
      meta.importedIds,
      'src/shell/',
      shellAllowedSrc,
      shellAllowedPkgs,
      'shell-import-disallowed',
      violations,
    );
  }

  const manifestBuiltAt = statSync(manifestPath).mtime.toISOString();

  return {
    ok: violations.length === 0,
    violations,
    metrics: {
      manifestBuiltAt,
      entry: {
        jsGzipBytes: entryJsGz,
        cssGzipBytes: entryCssGz,
        totalGzipBytes: entryTotalGz,
        jsFiles: entryGraph.jsFiles,
        cssFiles: entryGraph.cssFiles,
      },
      workspace: {
        jsGzipBytes: workspaceJsGz,
        cssGzipBytes: workspaceCssGz,
        totalGzipBytes: workspaceJsGz + workspaceCssGz,
        jsFiles: workspaceGraph.jsFiles,
        cssFiles: workspaceGraph.cssFiles,
      },
      mail: {
        jsGzipBytes: mailJsGz,
        cssGzipBytes: mailCssGz,
        totalGzipBytes: mailTotalGz,
        jsFiles: mailGraph.jsFiles,
        cssFiles: mailGraph.cssFiles,
      },
      alwaysLoadedRoutingCount: alwaysLoadedRouting.length,
      alwaysLoadedShellCount: alwaysLoadedShell.length,
    },
  };
}

function main() {
  const result = checkBundle();
  if (result.metrics) {
    const { manifestBuiltAt, entry, mail, alwaysLoadedRoutingCount, alwaysLoadedShellCount } = result.metrics;
    console.log(
      `Bundle check (manifest ${manifestBuiltAt}): entry JS ${formatKiB(entry.jsGzipBytes)} / ${formatKiB(DEFAULT_BUDGETS.entry.maxJsGzipBytes)}, ` +
      `CSS ${formatKiB(entry.cssGzipBytes)} / ${formatKiB(DEFAULT_BUDGETS.entry.maxCssGzipBytes)} ` +
      `(total ${formatKiB(entry.totalGzipBytes)} / ${formatKiB(DEFAULT_BUDGETS.entry.maxTotalGzipBytes)})`,
    );
    console.log(
      `Bundle check: /mail JS ${formatKiB(mail.jsGzipBytes)} / ${formatKiB(DEFAULT_BUDGETS.mail.maxJsGzipBytes)}, ` +
      `CSS ${formatKiB(mail.cssGzipBytes)} / ${formatKiB(DEFAULT_BUDGETS.mail.maxCssGzipBytes)} ` +
      `(total ${formatKiB(mail.totalGzipBytes)}; ${alwaysLoadedRoutingCount} routing + ${alwaysLoadedShellCount} shell modules checked)`,
    );
  }
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(`FAIL [${v.code}]: ${v.message}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log('Bundle budgets and import boundaries passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
