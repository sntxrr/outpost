import { describe, expect, it } from 'vitest';
import { threeWayMergeLines } from '@outpost/notes-editor-core/text';
import { threeWayMergeLines as threeWayMergeLinesFromSession } from '@outpost/notes-editor-core/session';
import { threeWayMergeLines as threeWayMergeLinesFromIndex } from '@outpost/notes-editor-core';

describe('threeWayMergeLines', () => {
  it('is exported consistently from text, session, and root entry points', () => {
    expect(threeWayMergeLinesFromSession).toBe(threeWayMergeLines);
    expect(threeWayMergeLinesFromIndex).toBe(threeWayMergeLines);
  });

  it('handles trivial fast-path cases without diffing', () => {
    const base = 'alpha\nbeta\ngamma\n';
    expect(threeWayMergeLines(base, base, base)).toEqual({ ok: true, content: base });
    expect(threeWayMergeLines(base, 'ALPHA\nbeta\ngamma\n', base)).toEqual({
      ok: true,
      content: 'ALPHA\nbeta\ngamma\n',
    });
    expect(threeWayMergeLines(base, base, 'alpha\nbeta\nGAMMA\n')).toEqual({
      ok: true,
      content: 'alpha\nbeta\nGAMMA\n',
    });
    expect(threeWayMergeLines(base, 'same\n', 'same\n')).toEqual({
      ok: true,
      content: 'same\n',
    });
  });

  it('auto-merges non-overlapping edits including adjacent lines (e.g. checklist items)', () => {
    const base = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
    const local = 'LINE 1 LOCAL\nline 2\nline 3\nline 4\nline 5\n';
    const remote = 'line 1\nline 2\nline 3\nline 4\nLINE 5 REMOTE\n';
    expect(threeWayMergeLines(base, local, remote)).toEqual({
      ok: true,
      content: 'LINE 1 LOCAL\nline 2\nline 3\nline 4\nLINE 5 REMOTE\n',
    });

    // Adjacent lines modified on different devices (e.g. checklist items in Scratchpad).
    expect(threeWayMergeLines('- [ ] Milk\n- [ ] Bread\n', '- [x] Milk\n- [ ] Bread\n', '- [ ] Milk\n- [x] Bread\n')).toEqual({
      ok: true,
      content: '- [x] Milk\n- [x] Bread\n',
    });

    // Edit line 0 vs delete adjacent line 1.
    expect(threeWayMergeLines('a\nb\nc\n', 'A\nb\nc\n', 'a\nc\n')).toEqual({
      ok: true,
      content: 'A\nc\n',
    });
  });

  it('auto-merges multiple interleaved non-overlapping hunks on both sides', () => {
    const base = [
      '# Title',
      '',
      'Section 1',
      'keep A',
      'Section 2',
      'keep B',
      'Section 3',
      'keep C',
      'Section 4',
      '',
    ].join('\n');
    const local = [
      '# Title (local)',
      '',
      'Section 1',
      'keep A',
      'Section 2 (local)',
      'Section 2 extra',
      'keep B',
      'Section 3',
      'keep C',
      'Section 4',
      '',
    ].join('\n');
    const remote = [
      '# Title',
      '',
      'Section 1 (remote)',
      'keep A',
      'Section 2',
      'keep B',
      'Section 3 (remote)',
      'keep C',
      'Section 4 (remote)',
      '',
    ].join('\n');

    expect(threeWayMergeLines(base, local, remote)).toEqual({
      ok: true,
      content: [
        '# Title (local)',
        '',
        'Section 1 (remote)',
        'keep A',
        'Section 2 (local)',
        'Section 2 extra',
        'keep B',
        'Section 3 (remote)',
        'keep C',
        'Section 4 (remote)',
        '',
      ].join('\n'),
    });
  });

  it('auto-merges identical edits on one region combined with non-overlapping edits elsewhere', () => {
    const base = 'one\ntwo\nthree\nfour\n';
    const local = 'ONE\ntwo\nthree\nFOUR\n';
    const remote = 'ONE\ntwo\nthree\nfour\n';
    expect(threeWayMergeLines(base, local, remote)).toEqual({
      ok: true,
      content: 'ONE\ntwo\nthree\nFOUR\n',
    });

    // Both delete the exact same line while one side also edits a distant line.
    const delBase = 'a\nb\nc\nd\n';
    const delLocal = 'a\nc\nD\n';
    const delRemote = 'a\nc\nd\n';
    expect(threeWayMergeLines(delBase, delLocal, delRemote)).toEqual({
      ok: true,
      content: 'a\nc\nD\n',
    });

    // Both append the exact same line at EOF while one edits BOF.
    const appBase = 'first\nmiddle\nlast\n';
    const appLocal = 'FIRST\nmiddle\nlast\nappended\n';
    const appRemote = 'first\nmiddle\nlast\nappended\n';
    expect(threeWayMergeLines(appBase, appLocal, appRemote)).toEqual({
      ok: true,
      content: 'FIRST\nmiddle\nlast\nappended\n',
    });
  });

  it('auto-merges insertions and deletions at BOF and EOF boundaries', () => {
    // Prepend at BOF vs append at EOF on a 1-line base.
    expect(threeWayMergeLines('middle\n', 'top\nmiddle\n', 'middle\nbottom\n')).toEqual({
      ok: true,
      content: 'top\nmiddle\nbottom\n',
    });

    // Prepend at BOF vs edit line 2 on a 2-line base.
    expect(threeWayMergeLines('a\nb\n', 'top\na\nb\n', 'a\nB\n')).toEqual({
      ok: true,
      content: 'top\na\nB\n',
    });

    // Edit line 1 vs append at EOF on a 2-line base.
    expect(threeWayMergeLines('a\nb\n', 'A\nb\n', 'a\nb\nbottom\n')).toEqual({
      ok: true,
      content: 'A\nb\nbottom\n',
    });

    // Delete first line vs delete last line on a 3-line base.
    expect(threeWayMergeLines('a\nb\nc\n', 'b\nc\n', 'a\nb\n')).toEqual({
      ok: true,
      content: 'b\n',
    });

    // Preserve absence of trailing newline on non-overlapping edits.
    expect(threeWayMergeLines('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toEqual({
      ok: true,
      content: 'A\nb\nC',
    });

    // Preserve CRLF line endings byte-for-byte.
    expect(threeWayMergeLines('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nC\r\n')).toEqual({
      ok: true,
      content: 'A\r\nb\r\nC\r\n',
    });

    // Preserve UTF-8 BOM and YAML frontmatter comments when remote edits body.
    const fmBase = '\uFEFF---\r\ntitle: "Note" # keep\r\n---\r\n\r\nPara 1\r\n\r\nPara 2\r\n';
    const fmLocal = '\uFEFF---\r\ntitle: "Note" # keep\r\n---\r\n\r\nPara 1 local\r\n\r\nPara 2\r\n';
    const fmRemote = '\uFEFF---\r\ntitle: "Note" # keep\r\n---\r\n\r\nPara 1\r\n\r\nPara 2 remote\r\n';
    expect(threeWayMergeLines(fmBase, fmLocal, fmRemote)).toEqual({
      ok: true,
      content: '\uFEFF---\r\ntitle: "Note" # keep\r\n---\r\n\r\nPara 1 local\r\n\r\nPara 2 remote\r\n',
    });
  });

  it('reports conflict on same-line, overlapping, touching-insertion, and divergent boundary insertions', () => {
    // Same line modified differently.
    expect(threeWayMergeLines('a\nb\nc\n', 'a\nB-local\nc\n', 'a\nB-remote\nc\n')).toEqual({ ok: false });

    // Edit vs delete on the same line.
    expect(threeWayMergeLines('a\nb\nc\n', 'a\nB-local\nc\n', 'a\nc\n')).toEqual({ ok: false });

    // Replace line 0 vs append immediately after line 0 (pure insertion touching modified block).
    expect(threeWayMergeLines('initial\n', 'initial\nunsaved draft', 'second version\n')).toEqual({ ok: false });

    // Prepend at BOF touching modified line 0.
    expect(threeWayMergeLines('a\nb\n', 'top\na\nb\n', 'A\nb\n')).toEqual({ ok: false });

    // Both append different lines at EOF.
    expect(threeWayMergeLines('a\nb\n', 'a\nb\nc\n', 'a\nb\nd\n')).toEqual({ ok: false });

    // Both prepend different lines at BOF.
    expect(threeWayMergeLines('a\nb\n', 'x\na\nb\n', 'y\na\nb\n')).toEqual({ ok: false });

    // Empty base with divergent inserts.
    expect(threeWayMergeLines('', 'local\n', 'remote\n')).toEqual({ ok: false });

    // Local inserts inside a block deleted by remote.
    expect(threeWayMergeLines('a\nb\nc\nd\n', 'a\nb\ninserted\nc\nd\n', 'a\nd\n')).toEqual({ ok: false });

    // Partial overlapping deletion (one deletes both lines, other deletes one).
    expect(threeWayMergeLines('a\nb\n', '', 'b\n')).toEqual({ ok: false });
  });

  it('handles large multi-thousand-line notes quickly and accurately', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `Line ${i + 1}: body content\n`);
    const base = lines.join('');
    const localLines = [...lines];
    localLines[5] = 'Line 6: local edit\n';
    localLines.splice(1000, 0, 'Inserted locally at middle\n');
    const remoteLines = [...lines];
    remoteLines[1990] = 'Line 1991: remote edit\n';
    remoteLines.splice(100, 2); // delete lines 101-102

    const expected = [...lines];
    expected[5] = 'Line 6: local edit\n';
    expected[1990] = 'Line 1991: remote edit\n';
    expected.splice(1000, 0, 'Inserted locally at middle\n');
    expected.splice(100, 2);

    expect(threeWayMergeLines(base, localLines.join(''), remoteLines.join(''))).toEqual({
      ok: true,
      content: expected.join(''),
    });
  });

  it('is symmetric between local and remote across diverse documents', () => {
    const cases: Array<[string, string, string]> = [
      ['a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n'],
      ['a\nb\nc\n', 'a\nB1\nc\n', 'a\nB2\nc\n'],
      ['a\nb\nc\n', 'top\na\nb\nc\n', 'a\nb\nc\nbottom\n'],
      ['a\n\nb\n\nc\n', 'a\n\nB\n\nc\n', 'a\n\nb\n\nC\n'],
      ['x\ny\nx\ny\nx\n', 'X\ny\nx\ny\nx\n', 'x\ny\nx\ny\nX\n'],
      ['a\rb\rc\r', 'A\rb\rc\r', 'a\rb\rC\r'],
      ['a\nb\nc\n', '', 'a\nb\nc\n'],
      ['a\nb\nc\n', '', ''],
      ['a\nb\nc\n', '', 'a\nb\nC\n'],
      ['a\nb\nc\nd\ne\n', 'A\nb\nC\nd\ne\n', 'a\nb\nC\nd\nE\n'],
    ];

    for (const [base, local, remote] of cases) {
      expect(threeWayMergeLines(base, local, remote)).toEqual(
        threeWayMergeLines(base, remote, local),
      );
    }
  });

  it('merges repeated lines and blank-line markdown paragraphs cleanly', () => {
    const base = '---\n\n- item\n- item\n\n---\n\n- item\n- item\n';
    const local = '---\n\n- item edited\n- item\n\n---\n\n- item\n- item\n';
    const remote = '---\n\n- item\n- item\n\n---\n\n- item\n- item edited\n';
    expect(threeWayMergeLines(base, local, remote)).toEqual({
      ok: true,
      content: '---\n\n- item edited\n- item\n\n---\n\n- item\n- item edited\n',
    });
  });
});
