import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { Item } from './listing';
import { runDriveAction, trashRoots } from './organize';

function makeItem(overrides: Partial<Item> & Pick<Item, 'id' | 'name' | 'path'>): Item {
  return {
    kind: 'file',
    size_bytes: 128,
    modified_at: '2026-01-01T00:00:00Z',
    hidden: false,
    starred: false,
    ...overrides,
  };
}

describe('trashRoots', () => {
  it('drops items that go to Trash with a selected folder', () => {
    const items = [
      { id: 'a', path: 'Files/Reports' },
      { id: 'b', path: 'Files/Reports/Summary.txt' },
      { id: 'c', path: 'Files/Reports/2026/Q1.txt' },
      { id: 'd', path: 'Files/Reports 2026.txt' },
      { id: 'e', path: 'Music' },
    ];
    expect(trashRoots(items).map((item) => item.id)).toEqual(['a', 'd', 'e']);
  });
});

describe('runDriveAction trash toasts', () => {
  it('formats single and bulk Trash toasts with unified copy and Undo', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { items: [] },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const single = await runDriveAction({
        kind: 'trash',
        items: [makeItem({ id: 'itm_1', name: 'Summary.txt', path: 'Summary.txt' })],
      });
      expect(single.message).toBe('Moved "Summary.txt" to Trash');
      expect(single.titleParts).toEqual({
        prefix: 'Moved "',
        truncate: 'Summary.txt',
        suffix: '" to Trash',
      });
      expect(single.toast).toBe(true);
      expect(single.undo).toBeTypeOf('function');

      const bulk = await runDriveAction({
        kind: 'trash',
        items: [
          makeItem({ id: 'itm_1', name: 'Summary.txt', path: 'Summary.txt' }),
          makeItem({ id: 'itm_2', name: 'Notes.md', path: 'Notes.md' }),
        ],
      });
      expect(bulk.message).toBe('Moved 2 items to Trash');
      expect(bulk.titleParts).toBeUndefined();
      expect(bulk.toast).toBe(true);
      expect(bulk.undo).toBeTypeOf('function');
    } finally {
      postSpy.mockRestore();
    }
  });

  it('preserves honest non-Undo async status copy for S3 202 queued delete jobs', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { job_id: 'job_123' },
      error: undefined,
      response: new Response(null, { status: 202 }),
    } as never);
    try {
      const queued = await runDriveAction({
        kind: 'trash',
        items: [makeItem({ id: 'itm_1', name: 'BigFolder', path: 'BigFolder', kind: 'folder' })],
      });
      expect(queued.message).toBe('Trash operation queued in Activity & Uploads.');
      expect(queued.toast).toBe(true);
      expect(queued.undo).toBeUndefined();
    } finally {
      postSpy.mockRestore();
    }
  });
});
