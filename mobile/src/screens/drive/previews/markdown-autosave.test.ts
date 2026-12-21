import { createMarkdownAutosave, type MarkdownSaveResult } from './markdown-autosave';

function manualTimer() {
  const pending: (() => void)[] = [];
  return {
    schedule: jest.fn((run: () => void) => {
      pending.push(run);
      return () => {
        const at = pending.indexOf(run);
        if (at >= 0) pending.splice(at, 1);
      };
    }),
    fire() {
      pending.splice(0).forEach((run) => run());
    },
    get count() {
      return pending.length;
    },
  };
}

describe('Drive .md autosave', () => {
  it('saves after a pause in typing with If-Match on the loaded version, then chains the new ETag', async () => {
    const timer = manualTimer();
    const save = jest
      .fn<Promise<MarkdownSaveResult>, [string, string]>()
      .mockResolvedValueOnce({ ok: true, etag: '"v2"' })
      .mockResolvedValueOnce({ ok: true, etag: '"v3"' });
    const autosave = createMarkdownAutosave({ initialContent: '# Plan', initialEtag: '"v1"', save, schedule: timer.schedule });

    autosave.edit('# Plan\nA');
    autosave.edit('# Plan\nAB');
    expect(timer.count).toBe(1);
    expect(autosave.snapshot().status).toBe('dirty');
    timer.fire();
    await autosave.flush();
    expect(save).toHaveBeenLastCalledWith('# Plan\nAB', '"v1"');

    autosave.edit('# Plan\nABC');
    await autosave.flush();
    expect(save).toHaveBeenLastCalledWith('# Plan\nABC', '"v2"');
    expect(autosave.snapshot()).toMatchObject({ status: 'saved', etag: '"v3"', savedContent: '# Plan\nABC' });
  });

  it('sends text typed during a save right after it, never losing a keystroke', async () => {
    let release!: (result: MarkdownSaveResult) => void;
    const save = jest
      .fn<Promise<MarkdownSaveResult>, [string, string]>()
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      .mockResolvedValueOnce({ ok: true, etag: '"v3"' });
    const autosave = createMarkdownAutosave({ initialContent: 'a', initialEtag: '"v1"', save, schedule: manualTimer().schedule });

    autosave.edit('ab');
    const first = autosave.flush();
    autosave.edit('abc');
    const second = autosave.flush();
    release({ ok: true, etag: '"v2"' });
    await first;
    await second;
    expect(save.mock.calls).toEqual([
      ['ab', '"v1"'],
      ['abc', '"v2"'],
    ]);
    expect(autosave.snapshot().status).toBe('saved');
  });

  it('parks a 412 as a conflict and stops autosaving until the User chooses', async () => {
    const timer = manualTimer();
    const save = jest.fn<Promise<MarkdownSaveResult>, [string, string]>().mockResolvedValue({ ok: false, conflict: true });
    const autosave = createMarkdownAutosave({ initialContent: 'base', initialEtag: '"v1"', save, schedule: timer.schedule });

    autosave.edit('mine');
    await autosave.flush();
    expect(autosave.snapshot().status).toBe('conflict');

    autosave.edit('mine, more');
    expect(timer.count).toBe(0);
    await autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.snapshot().draft).toBe('mine, more');
  });

  it('Reload latest drops the draft and adopts the stored version', async () => {
    const save = jest.fn<Promise<MarkdownSaveResult>, [string, string]>().mockResolvedValue({ ok: false, conflict: true });
    const autosave = createMarkdownAutosave({ initialContent: 'base', initialEtag: '"v1"', save, schedule: manualTimer().schedule });
    autosave.edit('mine');
    await autosave.flush();

    autosave.reloadLatest('theirs', '"v9"');
    expect(autosave.snapshot()).toMatchObject({ status: 'saved', draft: 'theirs', etag: '"v9"' });
  });

  it('Overwrite writes the draft over the reviewed version’s ETag', async () => {
    const save = jest
      .fn<Promise<MarkdownSaveResult>, [string, string]>()
      .mockResolvedValueOnce({ ok: false, conflict: true })
      .mockResolvedValueOnce({ ok: true, etag: '"v10"' });
    const autosave = createMarkdownAutosave({ initialContent: 'base', initialEtag: '"v1"', save, schedule: manualTimer().schedule });
    autosave.edit('mine');
    await autosave.flush();

    await autosave.overwrite('theirs', '"v9"');
    expect(save).toHaveBeenLastCalledWith('mine', '"v9"');
    expect(autosave.snapshot()).toMatchObject({ status: 'saved', etag: '"v10"', savedContent: 'mine' });
  });

  it('reports a failed save and retries it on the next flush', async () => {
    const save = jest
      .fn<Promise<MarkdownSaveResult>, [string, string]>()
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({ ok: true, etag: '"v2"' });
    const autosave = createMarkdownAutosave({ initialContent: '', initialEtag: '"v1"', save, schedule: manualTimer().schedule });
    autosave.edit('hello');
    await autosave.flush();
    expect(autosave.snapshot()).toMatchObject({ status: 'failed', error: 'Network request failed' });

    await autosave.flush();
    expect(autosave.snapshot().status).toBe('saved');
  });
});
