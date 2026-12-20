import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { MODAL_SUPPORTED_ORIENTATIONS } from './modal-orientations';

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (entry.endsWith('.tsx') && !entry.endsWith('.test.tsx')) {
      out.push(full);
    }
  }
  return out;
}

describe('MODAL_SUPPORTED_ORIENTATIONS (ADR-0035)', () => {
  it('includes all five portrait and landscape orientations', () => {
    expect(MODAL_SUPPORTED_ORIENTATIONS).toEqual([
      'portrait',
      'portrait-upside-down',
      'landscape',
      'landscape-left',
      'landscape-right',
    ]);
  });

  it('is used on every Wave 2 <Modal> with zero duplicated declarations', () => {
    const srcRoot = path.resolve(__dirname, '..');
    const wave2Targets = [
      ...listTsxFiles(path.join(srcRoot, 'screens', 'calendar')),
      ...listTsxFiles(path.join(srcRoot, 'screens', 'tasks')),
      ...listTsxFiles(path.join(srcRoot, 'tags')),
      ...listTsxFiles(path.join(srcRoot, 'queue')),
      path.join(srcRoot, 'screens', 'settings', 'CalendarSettingsScreen.tsx'),
      path.join(srcRoot, 'screens', 'contacts', 'ContactPhotoCropModal.tsx'),
      path.join(srcRoot, 'screens', 'search', 'UnifiedSearchScreen.tsx'),
      path.join(srcRoot, 'navigation', 'WorkbenchDrawer.tsx'),
      path.join(srcRoot, 'navigation', 'offline-indicator.tsx'),
    ];

    const missingSupportedOrientations: string[] = [];
    const duplicateDeclarations: string[] = [];

    for (const filePath of wave2Targets) {
      const content = readFileSync(filePath, 'utf8');
      const rel = path.relative(srcRoot, filePath);
      if (/\bconst\s+MODAL_SUPPORTED_ORIENTATIONS\b/.test(content)) {
        duplicateDeclarations.push(rel);
      }

      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i]!.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) {
          continue;
        }
        if (/<Modal(\s|>|$)/.test(lines[i]!)) {
          const chunk = lines.slice(i, i + 12).join('\n');
          if (!chunk.includes('supportedOrientations')) {
            missingSupportedOrientations.push(`${rel}:${i + 1}`);
          }
        }
      }
    }

    expect(duplicateDeclarations).toEqual([]);
    expect(missingSupportedOrientations).toEqual([]);
  });
});
