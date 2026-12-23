import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const srcRoot = dirname(fileURLToPath(import.meta.url));

const specifierCache = new Map<string, string[]>();

function resolveLocal(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.css`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function staticRuntimeSpecifiers(filePath: string): string[] {
  const cached = specifierCache.get(filePath);
  if (cached) return cached;
  const source = readFileSync(filePath, 'utf8');
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  for (const stmt of ast.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.importClause?.isTypeOnly) continue;
      if (
        stmt.importClause &&
        !stmt.importClause.name &&
        stmt.importClause.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings) &&
        stmt.importClause.namedBindings.elements.length > 0 &&
        stmt.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      out.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      out.push(stmt.moduleSpecifier.text);
    }
  }
  specifierCache.set(filePath, out);
  return out;
}

function collectGraph(entryRelative: string): { local: string[]; external: string[] } {
  const seen = new Set<string>();
  const external = new Set<string>();
  const queue = [resolve(srcRoot, entryRelative)];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (current.endsWith('.css')) continue;
    for (const spec of staticRuntimeSpecifiers(current)) {
      if (spec.startsWith('.')) {
        const target = resolveLocal(current, spec);
        if (target && !seen.has(target)) queue.push(target);
      } else {
        external.add(spec);
      }
    }
  }
  return {
    local: [...seen].map((file) => relative(srcRoot, file).replaceAll('\\', '/')).sort(),
    external: [...external].sort(),
  };
}

describe('static runtime import boundaries', () => {
  it('has no circular runtime imports among web/src/tasks/api modules', () => {
    const apiDir = resolve(srcRoot, 'tasks/api');
    const apiFiles = readdirSync(apiDir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => resolve(apiDir, name));

    const apiSet = new Set(apiFiles);
    const adj = new Map<string, string[]>();
    for (const file of apiFiles) {
      const deps: string[] = [];
      for (const spec of staticRuntimeSpecifiers(file)) {
        const target = resolveLocal(file, spec);
        if (target && apiSet.has(target)) deps.push(target);
      }
      adj.set(file, deps);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[] = [];
    const visit = (node: string, stack: string[]) => {
      visiting.add(node);
      for (const next of adj.get(node) ?? []) {
        if (visiting.has(next)) {
          cycles.push(
            [...stack.slice(stack.indexOf(next)), next]
              .map((p) => relative(srcRoot, p).replaceAll('\\', '/'))
              .join(' -> '),
          );
        } else if (!visited.has(next)) {
          visit(next, [...stack, next]);
        }
      }
      visiting.delete(node);
      visited.add(node);
    };
    for (const file of apiFiles) {
      if (!visited.has(file)) visit(file, [file]);
    }
    expect(cycles).toEqual([]);
  });

  it('keeps shell, workbench, and lightweight task modules free of heavy lazy UI, CSS, and vendor bundles', () => {
    const splitTasksCss = [
      'tasks/tasks.css',
      'tasks/board.css',
      'tasks/list.css',
      'tasks/sidebar.css',
      'tasks/dialog/dialog.css',
    ];
    for (const entry of [
      'workbench/workbench-stub.tsx',
      'workbench/workbench-store.ts',
      'tasks/rail-badge.tsx',
      'tasks/linked-tasks.tsx',
      'tasks/card-primitives.tsx',
    ]) {
      const { local } = collectGraph(entry);
      expect(local.filter((f) => splitTasksCss.includes(f)), `${entry} imports split Tasks CSS`).toEqual([]);
    }

    const forbiddenForLeafTasks = [
      /^tasks\/api\/mutations\.ts$/,
      /^tasks\/api\/columns\.ts$/,
      /^tasks\/api\/links\.ts$/,
      /^tasks\/tasks-page\.tsx$/,
      /^tasks\/card\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^workbench\/workbench-drawer\.tsx$/,
      /^tasks\/tasks\.css$/,
    ];
    for (const entry of [
      'tasks/reminder-toasts.tsx',
      'tasks/rail-badge.tsx',
      'workbench/workbench-stub.tsx',
      'workbench/workbench-store.ts',
      'realtime/dispatcher.ts',
    ]) {
      const { local } = collectGraph(entry);
      expect(local.filter((f) => forbiddenForLeafTasks.some((p) => p.test(f))), `${entry} imports forbidden Tasks modules`).toEqual([]);
    }
    for (const entry of ['tasks/rail-badge.tsx', 'workbench/workbench-stub.tsx']) {
      expect(collectGraph(entry).local.filter((f) => f.startsWith('tasks/api/'))).toEqual(['tasks/api/counts.ts']);
    }
    expect(collectGraph('workbench/workbench-store.ts').local.filter((f) => f.startsWith('tasks/'))).toEqual([]);
    expect(collectGraph('realtime/dispatcher.ts').local.filter((f) => f.startsWith('tasks/api/'))).toEqual(['tasks/api/cache.ts']);
    expect(collectGraph('tasks/reminder-toasts.tsx').local.filter((f) => f.startsWith('tasks/api/'))).toEqual([
      'tasks/api/cache.ts',
      'tasks/api/counts.ts',
      'tasks/api/queries.ts',
    ]);

    const forbiddenForShell = [
      /^workbench\/workbench-drawer\.tsx$/,
      /^workbench\/workbench-tasks-panel\.tsx$/,
      /^workbench\/workbench-tasks-filter\.tsx$/,
      /^workbench\/workbench-tasks\.css$/,
      /^workbench\/workbench-scratchpad-panel\.tsx$/,
      /^workbench\/workbench-scratchpad\.css$/,
      /^workbench\/task-phone-quick-add\.tsx$/,
      /^notes\/markdown-editor\.tsx$/,
      /^notes\/notes\.css$/,
      /^tasks\/quick-add\.tsx$/,
      /^tasks\/task-dialog\.tsx$/,
      /^tasks\/dialog\//,
      /^tasks\/tasks\.css$/,
      /^calendar\/calendar\.css$/,
      /^mail\/mail\.css$/,
      /^mail\/mail-page\.tsx$/,
      /^mail\/outbox\/outbox\.css$/,
      /^mail\/outbox\/outbox-nav\.css$/,
      /^mail\/outbox\/outbox-view\.tsx$/,
      /^mail\/outbox\/outbox-nav\.tsx$/,
      /^mail\/outbox\/outbox\.ts$/,
    ];
    for (const entry of [
      'shell/workspace.tsx',
      'shell/notifications.ts',
      'shell/header-notifications.tsx',
      'workbench/workbench-store.ts',
      'workbench/workbench-stub.tsx',
    ]) {
      const { local, external } = collectGraph(entry);
      expect(local.filter((f) => forbiddenForShell.some((p) => p.test(f))), `${entry} imports lazy Workbench/Pillar modules`).toEqual([]);
      expect(
        external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop') || pkg.startsWith('@codemirror/')),
        `${entry} imports heavy vendor libraries`,
      ).toEqual([]);
    }

    const outboxQuery = collectGraph('mail/outbox/outbox-query.ts');
    expect(
      outboxQuery.local.filter((f) => f !== 'mail/outbox/outbox-query.ts' && (f.startsWith('mail/') || f.endsWith('.css'))),
      'mail/outbox/outbox-query.ts must stay free of Mail UI, Compose, and CSS imports',
    ).toEqual([]);

    const drawer = collectGraph('workbench/workbench-drawer.tsx');
    expect(drawer.local.filter((f) => /^notes\/(markdown-editor\.tsx|notes\.css)$/.test(f))).toEqual([]);
    expect(drawer.external.filter((pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core')).toEqual([]);

    for (const taskDialogEntry of ['tasks/dialog/host.tsx', 'tasks/dialog/body.tsx', 'tasks/dialog/new-task-dialog.tsx']) {
      const { local, external } = collectGraph(taskDialogEntry);
      expect(
        local.filter((f) => /^notes\/(markdown-editor\.tsx|format-bar\.tsx|notes\.css)$/.test(f)),
        `${taskDialogEntry} must keep DialogMarkdownEditor, FormatBar, and notes.css lazy-loaded`,
      ).toEqual([]);
      expect(
        external.filter((pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core'),
        `${taskDialogEntry} must stay free of eager CodeMirror and notes-editor-core imports`,
      ).toEqual([]);
    }

    for (const nonEditorEntry of [
      'notes/frontmatter.ts',
      'notes/preview-text.ts',
      'notes/markdown-text.ts',
      'notes/item-link-uri.ts',
      'notes/resume.ts',
      'notes/note-preview.tsx',
      'notes/note-editor-pane.tsx',
      'notes/use-scratchpad.ts',
    ]) {
      const { external } = collectGraph(nonEditorEntry);
      expect(
        external.filter((pkg) => pkg.startsWith('@codemirror/') || pkg === '@outpost/notes-editor-core'),
        `${nonEditorEntry} must stay free of CodeMirror and main @outpost/notes-editor-core`,
      ).toEqual([]);
    }

    for (const entry of ['notes/editor-buffer.ts', 'notes/markdown-editor.tsx', 'notes/note-editor-pane.tsx']) {
      expect(
        collectGraph(entry).local.filter((f) => f === 'workbench/workbench-drawer.tsx'),
        `${entry} imports lazy Workbench drawer bundle`,
      ).toEqual([]);
    }
  });

  it('keeps card-primitives, linked-tasks, Mail, and Drive link-pickers free of eager Drive/DnD bundles', () => {
    for (const entry of ['tasks/card-primitives.tsx', 'tasks/linked-tasks.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(local.filter((f) => f === 'tasks/card.tsx' || f === 'tasks/tasks.css')).toEqual([]);
      expect(external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual([]);
    }

    const forbiddenDrive = new Set([
      'drive/folder-picker.tsx',
      'drive/drive-previewer.tsx',
      'drive/item-picker.tsx',
      'drive/drive.css',
      'preview/file-previewer.tsx',
    ]);
    for (const entry of ['mail/attachments.tsx', 'mail/compose/drive-attach.tsx', 'tasks/link-picker.tsx']) {
      expect(collectGraph(entry).local.filter((f) => forbiddenDrive.has(f)), `${entry} imports Drive picker or previewer`).toEqual([]);
    }

    const mail = collectGraph('mail/mail-page.tsx');
    const forbiddenMail = new Set(['tasks/card.tsx', 'tasks/tasks.css', ...forbiddenDrive]);
    expect(mail.local.filter((f) => forbiddenMail.has(f))).toEqual([]);
    expect(mail.external.filter((pkg) => pkg.startsWith('@atlaskit/pragmatic-drag-and-drop'))).toEqual([]);
  });

  it('keeps web/src/preview/** free of static pdfjs-dist imports and Workspace/App/Pillar modules', () => {
    const previewGraph = collectGraph('preview/file-previewer.tsx');
    expect(
      previewGraph.external.filter((pkg) => pkg === 'pdfjs-dist' || pkg.startsWith('pdfjs-dist/')),
      'preview/file-previewer.tsx must keep pdfjs-dist strictly lazy-loaded on PDF open',
    ).toEqual([]);
    const forbiddenPreview = /^(?:admin|calendar|contacts|drive|mail|notes|settings|shares|shell|tasks|workbench)\//;
    expect(
      previewGraph.local.filter((f) => forbiddenPreview.test(f)),
      'preview/file-previewer.tsx must stay isolated from Workspace, Drive, Mail, Tasks, and other App modules so Public Share Links can reuse it cleanly',
    ).toEqual([]);
  });

  it('keeps Public Share Links isolated from Workspace, Drive, Tasks, App modules, and eager previewer/PDF chunks', () => {
    const forbiddenShareDeps = /^(?:admin|calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    for (const entry of ['shares/public.tsx', 'shares/folder.tsx']) {
      const { local, external } = collectGraph(entry);
      expect(
        local.filter((f) => forbiddenShareDeps.test(f) || f === 'shell/workspace.tsx' || f === 'preview/file-previewer.tsx'),
        `${entry} must stay free of Workspace, Drive, Tasks, App modules, and eager FilePreviewer imports`,
      ).toEqual([]);
      expect(
        external.filter((pkg) => pkg === 'pdfjs-dist' || pkg.startsWith('pdfjs-dist/') || pkg === 'react-markdown'),
        `${entry} must keep pdfjs-dist and react-markdown strictly lazy-loaded`,
      ).toEqual([]);
    }
  });

  it('keeps the five Pillar search adapters free of Pillar search UI, schedule, tasks, and Pillar CSS imports', () => {
    const forbidden = [
      /^calendar\/schedule\.tsx$/,
      /^(?:calendar|contacts|drive|notes|mail|tasks)\/.*\.css$/,
      /^tasks\//,
      /^(?:calendar|contacts|drive|notes|mail)\/search\.tsx$/,
    ];
    for (const adapter of [
      'calendar/search-adapter.ts',
      'contacts/search-adapter.ts',
      'drive/search-adapter.ts',
      'notes/search-adapter.ts',
      'mail/search-adapter.ts',
    ]) {
      expect(
        collectGraph(adapter).local.filter((f) => forbidden.some((p) => p.test(f))),
        `${adapter} transitively imports forbidden modules`,
      ).toEqual([]);
    }
  });

  it('keeps emoji data lazy and Mail composer free of CodeMirror', () => {
    for (const entry of [
      'components/emoji/emoji-data.ts',
      'components/emoji/index.ts',
      'components/emoji/emoji-picker.tsx',
      'components/emoji/emoji-shortcode-menu.tsx',
      'mail/compose/compose-emoji.tsx',
      'mail/compose/compose-sheet.tsx',
      'mail/compose/signature-editor.tsx',
    ]) {
      const { external } = collectGraph(entry);
      expect(external.filter((pkg) => pkg.startsWith('@codemirror/') || pkg.startsWith('emojibase-data')), `${entry} eagerly imports heavy vendor data`).toEqual([]);
    }
  });

  it('prevents components/ui from importing any App folder or App CSS', () => {
    const allowedTopFolders = new Set([
      'lib',
      'api',
      'shortcuts',
      'routing',
      'shell',
      'styles.css',
    ]);
    const allowedComponentSubfolders = new Set(['ui', 'selection']);

    const isAllowedDependency = (relPath: string): boolean => {
      const [top = '', second = ''] = relPath.split('/');
      if (allowedTopFolders.has(top)) return true;
      if (top === 'components' && allowedComponentSubfolders.has(second)) return true;
      return false;
    };

    const walkFiles = (dir: string): string[] => {
      const entries: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
          entries.push(...walkFiles(full));
        } else if (dirent.isFile() && !/\.test\.tsx?$/.test(dirent.name)) {
          entries.push(full);
        }
      }
      return entries.sort();
    };

    const allModuleSpecifiers = (filePath: string): string[] => {
      const source = readFileSync(filePath, 'utf8');
      const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
      const out: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          out.push(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          out.push(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node)
          && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length > 0
          && ts.isStringLiteral(node.arguments[0]!)
        ) {
          out.push(node.arguments[0]!.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
      return out;
    };

    const cssLocalSpecifiers = (filePath: string): string[] => {
      const stripped = readFileSync(filePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const out: string[] = [];
      const re = /@(?:import|reference)\s+(?:url\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)|(['"])([^'"]+)\4)/g;
      for (const match of stripped.matchAll(re)) {
        const spec = match[2] ?? match[3] ?? match[5];
        if (spec && spec.startsWith('.')) out.push(spec);
      }
      return out;
    };

    const uiDir = resolve(srcRoot, 'components/ui');
    const uiFiles = walkFiles(uiDir);
    const uiRelative = uiFiles.map((file) => relative(srcRoot, file).replaceAll('\\', '/'));
    expect(uiRelative).toContain('components/ui/mini-month.tsx');
    expect(uiRelative).toContain('components/ui/date-picker.tsx');
    expect(uiRelative).toContain('components/ui/time-combobox.tsx');
    expect(uiRelative).toContain('components/ui/tag-browser.tsx');
    expect(uiRelative).toContain('components/ui/tag-pill-list.tsx');

    const violations: string[] = [];
    for (const file of uiFiles) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      if (file.endsWith('.css')) {
        for (const spec of cssLocalSpecifiers(file)) {
          const target = resolveLocal(file, spec);
          if (!target) continue;
          const targetRel = relative(srcRoot, target).replaceAll('\\', '/');
          if (!isAllowedDependency(targetRel)) {
            violations.push(`${rel} -> ${targetRel}`);
          }
        }
        continue;
      }
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue;

      for (const spec of allModuleSpecifiers(file)) {
        const target = resolveLocal(file, spec);
        if (!target) continue;
        const targetRel = relative(srcRoot, target).replaceAll('\\', '/');
        if (!isAllowedDependency(targetRel)) {
          violations.push(`${rel} -> ${targetRel}`);
        }
      }

      const { local } = collectGraph(rel);
      for (const dep of local) {
        if (!isAllowedDependency(dep)) {
          violations.push(`${rel} (transitive) -> ${dep}`);
        }
      }
    }

    expect(violations, 'components/ui modules may only import shared UI/selection, lib/, api/, shortcuts/, routing/, shell/, and styles.css').toEqual([]);
  });

  it('keeps shared tag helpers free of App imports and Tasks route parser zero-import', () => {
    const appFolderPattern = /^(?:calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    for (const entry of ['api/tags.ts', 'lib/tags.ts']) {
      const { local } = collectGraph(entry);
      expect(
        local.filter((f) => appFolderPattern.test(f)),
        `${entry} imports App module`,
      ).toEqual([]);
    }
    const tasksSearchParams = collectGraph('tasks/search-params.ts');
    expect(tasksSearchParams.local).toEqual(['tasks/search-params.ts']);
    expect(tasksSearchParams.external).toEqual([]);
  });

  it('keeps shared MCP permission helpers pure and matrix free of Admin/Settings/App imports', () => {
    const mcpPerms = collectGraph('mcp/permissions.ts');
    expect(mcpPerms.local).toEqual(['mcp/permissions.ts']);
    expect(mcpPerms.external).toEqual([]);

    const mcpMatrix = collectGraph('mcp/permission-matrix.tsx');
    const forbiddenForMCP = /^(?:admin|calendar|contacts|drive|mail|notes|settings|tasks|workbench)\//;
    expect(
      mcpMatrix.local.filter((f) => forbiddenForMCP.test(f)),
      'mcp/permission-matrix.tsx must stay free of Admin/Settings/App imports',
    ).toEqual([]);
  });

  it('enforces explicit boundary rules for shared packages/* imports', () => {
    const allowedWebSharedPackages = new Set([
      '@outpost/api-client',
      '@outpost/mail-composer-core',
      '@outpost/notes-editor-core',
      '@outpost/tasks-quick-add',
    ]);
    const allowedApiClientExternalDeps = new Set(['openapi-fetch', '@tanstack/react-query']);
    const allowedMailComposerCoreExternalDeps = new Set(['@tiptap/core', '@tiptap/pm', '@tiptap/starter-kit']);
    const allowedNotesEditorCoreExternalDeps = new Set([
      '@codemirror/autocomplete',
      '@codemirror/commands',
      '@codemirror/lang-markdown',
      '@codemirror/lang-yaml',
      '@codemirror/language',
      '@codemirror/search',
      '@codemirror/state',
      '@codemirror/view',
      '@lezer/common',
      '@lezer/highlight',
      '@lezer/markdown',
      'emojibase-data',
      'unicode-case-folding',
    ]);
    const allowedTasksQuickAddExternalDeps = new Set<string>();

    const walkSourceFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
          files.push(...walkSourceFiles(full));
        } else if (
          dirent.isFile()
          && /\.(?:ts|tsx)$/.test(dirent.name)
          && !/\.test\.tsx?$/.test(dirent.name)
        ) {
          files.push(full);
        }
      }
      return files.sort();
    };

    const allModuleSpecifiers = (filePath: string): string[] => {
      const source = readFileSync(filePath, 'utf8');
      const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
      const out: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          out.push(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          out.push(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node)
          && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length > 0
          && ts.isStringLiteral(node.arguments[0]!)
        ) {
          out.push(node.arguments[0]!.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
      return out;
    };

    const webViolations: string[] = [];
    for (const file of walkSourceFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToSrc = relative(srcRoot, resolved).replaceAll('\\', '/');
          if (relToSrc.startsWith('..')) {
            webViolations.push(`${rel} -> ${spec} (escapes web/src; import shared packages by @outpost/* name)`);
          }
        } else if (spec.startsWith('@outpost/')) {
          const [scope, pkg] = spec.split('/');
          const pkgName = pkg ? `${scope}/${pkg}` : spec;
          if (!allowedWebSharedPackages.has(pkgName)) {
            webViolations.push(`${rel} -> ${spec} (shared package ${pkgName} is not allowlisted for web/)`);
          }
        }
      }
    }
    expect(webViolations).toEqual([]);

    const apiClientSrcRoot = resolve(srcRoot, '../../packages/api-client/src');
    const apiClientFiles = walkSourceFiles(apiClientSrcRoot);
    expect(apiClientFiles.length).toBeGreaterThan(0);

    const apiClientViolations: string[] = [];
    for (const file of apiClientFiles) {
      const rel = relative(apiClientSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(apiClientSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            apiClientViolations.push(`${rel} -> ${spec} (escapes packages/api-client/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedApiClientExternalDeps.has(pkgName)) {
            apiClientViolations.push(`${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/api-client)`);
          }
        }
      }
    }
    expect(apiClientViolations).toEqual([]);

    const mailComposerCoreSrcRoot = resolve(srcRoot, '../../packages/mail-composer-core/src');
    const mailComposerCoreFiles = walkSourceFiles(mailComposerCoreSrcRoot);
    expect(mailComposerCoreFiles.length).toBeGreaterThan(0);

    const mailComposerCoreViolations: string[] = [];
    for (const file of mailComposerCoreFiles) {
      const rel = relative(mailComposerCoreSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(mailComposerCoreSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            mailComposerCoreViolations.push(`${rel} -> ${spec} (escapes packages/mail-composer-core/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedMailComposerCoreExternalDeps.has(pkgName)) {
            mailComposerCoreViolations.push(`${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/mail-composer-core)`);
          }
        }
      }
    }
    expect(mailComposerCoreViolations).toEqual([]);

    const notesEditorCoreSrcRoot = resolve(srcRoot, '../../packages/notes-editor-core/src');
    const notesEditorCoreFiles = walkSourceFiles(notesEditorCoreSrcRoot);
    expect(notesEditorCoreFiles.length).toBeGreaterThan(0);

    const notesEditorCoreViolations: string[] = [];
    for (const file of notesEditorCoreFiles) {
      const rel = relative(notesEditorCoreSrcRoot, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      if (/\blocalStorage\b/.test(source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))) {
        notesEditorCoreViolations.push(`${rel} references localStorage directly`);
      }
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(notesEditorCoreSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            notesEditorCoreViolations.push(`${rel} -> ${spec} (escapes packages/notes-editor-core/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedNotesEditorCoreExternalDeps.has(pkgName)) {
            notesEditorCoreViolations.push(`${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/notes-editor-core)`);
          }
        }
      }
    }
    expect(notesEditorCoreViolations).toEqual([]);

    // Separate CodeMirror-free entry points: emoji-data.ts, note-session.ts,
    // and text.ts (plus its leaf modules) must never import @codemirror/*.
    for (const cmFreeRel of ['emoji-data.ts', 'note-session.ts', 'link-updates.ts', 'three-way-merge.ts']) {
      const cmFreeSpecs = allModuleSpecifiers(resolve(notesEditorCoreSrcRoot, cmFreeRel));
      expect(
        cmFreeSpecs.filter((spec) => spec.startsWith('@codemirror/') || spec.startsWith('@lezer/')),
        `packages/notes-editor-core/src/${cmFreeRel} must stay free of CodeMirror/Lezer imports`,
      ).toEqual([]);
    }
    for (const textRel of [
      'text.ts',
      'frontmatter.ts',
      'markdown-text.ts',
      'inline-tags.ts',
      'preview-text.ts',
      'item-link-uri.ts',
      'obsidian-syntax.ts',
      'position-math.ts',
    ]) {
      const textSpecs = allModuleSpecifiers(resolve(notesEditorCoreSrcRoot, textRel));
      expect(
        textSpecs.filter((spec) => spec.startsWith('@codemirror/')),
        `packages/notes-editor-core/src/${textRel} must stay free of CodeMirror imports`,
      ).toEqual([]);
    }

    // Standalone CSS under packages/notes-editor-core/src must stay free of
    // Tailwind @reference and @apply so both web and mobile WebViews consume it.
    const walkCssFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, dirent.name);
        if (dirent.isDirectory()) out.push(...walkCssFiles(full));
        else if (dirent.isFile() && dirent.name.endsWith('.css')) out.push(full);
      }
      return out.sort();
    };
    const coreCssFiles = walkCssFiles(notesEditorCoreSrcRoot);
    expect(coreCssFiles.length).toBeGreaterThan(0);
    for (const cssFile of coreCssFiles) {
      const css = readFileSync(cssFile, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const rel = relative(notesEditorCoreSrcRoot, cssFile).replaceAll('\\', '/');
      expect(css, `${rel} must not use @reference`).not.toMatch(/@reference\b/);
      expect(css, `${rel} must not use @apply`).not.toMatch(/@apply\b/);
    }

    const tasksQuickAddSrcRoot = resolve(srcRoot, '../../packages/tasks-quick-add/src');
    const tasksQuickAddFiles = walkSourceFiles(tasksQuickAddSrcRoot);
    expect(tasksQuickAddFiles.length).toBeGreaterThan(0);

    const tasksQuickAddViolations: string[] = [];
    for (const file of tasksQuickAddFiles) {
      const rel = relative(tasksQuickAddSrcRoot, file).replaceAll('\\', '/');
      for (const spec of allModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(file), spec);
          const relToPkg = relative(tasksQuickAddSrcRoot, resolved).replaceAll('\\', '/');
          if (relToPkg.startsWith('..')) {
            tasksQuickAddViolations.push(`${rel} -> ${spec} (escapes packages/tasks-quick-add/src)`);
          }
        } else {
          const parts = spec.split('/');
          const pkgName = spec.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]!;
          if (!allowedTasksQuickAddExternalDeps.has(pkgName)) {
            tasksQuickAddViolations.push(`${rel} -> ${spec} (external dep ${pkgName} is not allowlisted for packages/tasks-quick-add)`);
          }
        }
      }
    }
    expect(tasksQuickAddViolations).toEqual([]);
  });
});
