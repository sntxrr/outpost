/**
 * Pure TypeScript, Git-style (`xdl_merge`) line-based 3-way merge against a
 * common base.
 *
 * Kept strictly free of CodeMirror, DOM, and Node built-in dependencies so Web,
 * Mobile, and offline queue replay share one lossless merge engine.
 */

export interface ThreeWayMergeSuccess {
  readonly ok: true;
  readonly content: string;
}

export interface ThreeWayMergeConflict {
  readonly ok: false;
}

export type ThreeWayMergeResult = ThreeWayMergeSuccess | ThreeWayMergeConflict;

export interface LineChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

interface LineHunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly lines: readonly string[];
}

interface MiddleSnake {
  readonly xStart: number;
  readonly yStart: number;
  readonly xEnd: number;
  readonly yEnd: number;
}

/**
 * Upper bound on half edit distance per recursive subproblem. Keeps latency
 * bounded on pathological multi-ten-thousand-line full rewrites by falling back
 * to a conservative whole-region hunk (never silently mis-merging).
 */
const MAX_MYERS_D = 4096;

/**
 * Splits `text` into lines while preserving each line's exact terminator
 * (`\n`, `\r\n`, `\r`, or none at EOF) so `splitLinesKeepEnds(s).join('') === s`
 * for every string.
 */
function splitLinesKeepEnds(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

function findMiddleSnake(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
): MiddleSnake | null {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const maxD = Math.ceil((n + m) / 2);
  if (maxD > MAX_MYERS_D) return null;

  const off = maxD + 1;
  const size = 2 * maxD + 3;
  const vf = new Int32Array(size);
  const vb = new Int32Array(size);
  vf[1 + off] = 0;
  vb[1 + off] = 0;

  for (let d = 0; d <= maxD; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && vf[k - 1 + off]! < vf[k + 1 + off]!);
      const xStart = down ? vf[k + 1 + off]! : vf[k - 1 + off]! + 1;
      const yStart = xStart - k;
      let x = xStart;
      let y = yStart;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x += 1;
        y += 1;
      }
      vf[k + off] = x;

      if (odd) {
        const kr = delta - k;
        if (kr >= -(d - 1) && kr <= d - 1) {
          const u = vb[kr + off]!;
          if (x + u >= n && xStart >= 0 && yStart >= 0 && xStart <= n && yStart <= m) {
            return { xStart, yStart, xEnd: x, yEnd: y };
          }
        }
      }
    }

    for (let kr = -d; kr <= d; kr += 2) {
      const down = kr === -d || (kr !== d && vb[kr - 1 + off]! < vb[kr + 1 + off]!);
      const uStart = down ? vb[kr + 1 + off]! : vb[kr - 1 + off]! + 1;
      const vStart = uStart - kr;
      let u = uStart;
      let v = vStart;
      while (u < n && v < m && a[aEnd - 1 - u] === b[bEnd - 1 - v]) {
        u += 1;
        v += 1;
      }
      vb[kr + off] = u;

      if (!odd) {
        const k = delta - kr;
        if (k >= -d && k <= d) {
          const x = vf[k + off]!;
          if (x + u >= n && uStart >= 0 && vStart >= 0 && uStart <= n && vStart <= m) {
            return {
              xStart: n - u,
              yStart: m - v,
              xEnd: n - uStart,
              yEnd: m - vStart,
            };
          }
        }
      }
    }
  }

  return null;
}

function markMatches(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
  matchA: Uint8Array,
  matchB: Uint8Array,
): void {
  while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
    matchA[aStart] = 1;
    matchB[bStart] = 1;
    aStart += 1;
    bStart += 1;
  }
  while (aStart < aEnd && bStart < bEnd && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
    matchA[aEnd] = 1;
    matchB[bEnd] = 1;
  }

  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0 || m === 0) return;

  const snake = findMiddleSnake(a, aStart, aEnd, b, bStart, bEnd);
  if (!snake) return;

  const { xStart, yStart, xEnd, yEnd } = snake;
  for (let i = 0; i < xEnd - xStart; i += 1) {
    matchA[aStart + xStart + i] = 1;
    matchB[bStart + yStart + i] = 1;
  }

  const leftSize = xStart + yStart;
  const rightSize = (n - xEnd) + (m - yEnd);
  if (leftSize > 0 && leftSize < n + m) {
    markMatches(a, aStart, aStart + xStart, b, bStart, bStart + yStart, matchA, matchB);
  }
  if (rightSize > 0 && rightSize < n + m) {
    markMatches(a, aStart + xEnd, aEnd, b, bStart + yEnd, bEnd, matchA, matchB);
  }
}

function diffLines(base: readonly string[], target: readonly string[]): LineHunk[] {
  const matchA = new Uint8Array(base.length);
  const matchB = new Uint8Array(target.length);
  markMatches(base, 0, base.length, target, 0, target.length, matchA, matchB);

  const hunks: LineHunk[] = [];
  let ai = 0;
  let bi = 0;
  while (ai < base.length || bi < target.length) {
    if (ai < base.length && bi < target.length && matchA[ai] === 1 && matchB[bi] === 1) {
      ai += 1;
      bi += 1;
      continue;
    }
    const baseStart = ai;
    const targetStart = bi;
    while (ai < base.length && matchA[ai] === 0) ai += 1;
    while (bi < target.length && matchB[bi] === 0) bi += 1;
    hunks.push({
      baseStart,
      baseEnd: ai,
      lines: target.slice(targetStart, bi),
    });
  }
  return hunks;
}

/**
 * Computes minimal, non-overlapping, sorted character change ranges to transform
 * `fromDoc` into `toDoc` line-by-line (trimming common character prefixes and
 * suffixes inside single-line replacements). Keeping edits in separate hunks
 * allows CodeMirror to map selections across changes both above and below the
 * caret without collapsing the selection.
 */
export function computeLineChanges(fromDoc: string, toDoc: string): LineChange[] {
  if (fromDoc === toDoc) return [];
  const fromLines = splitLinesKeepEnds(fromDoc);
  const toLines = splitLinesKeepEnds(toDoc);
  const hunks = diffLines(fromLines, toLines);
  if (hunks.length === 0) return [];

  const offsets = new Int32Array(fromLines.length + 1);
  for (let i = 0; i < fromLines.length; i += 1) {
    offsets[i + 1] = offsets[i]! + fromLines[i]!.length;
  }

  const changes: LineChange[] = [];
  for (const hunk of hunks) {
    const rawFrom = offsets[hunk.baseStart]!;
    const rawTo = offsets[hunk.baseEnd]!;
    const rawInsert = hunk.lines.join('');
    const rawOld = fromDoc.slice(rawFrom, rawTo);
    if (rawOld === rawInsert) continue;

    let prefix = 0;
    const maxPrefix = Math.min(rawOld.length, rawInsert.length);
    while (prefix < maxPrefix && rawOld.charCodeAt(prefix) === rawInsert.charCodeAt(prefix)) {
      prefix += 1;
    }
    let suffix = 0;
    const maxSuffix = Math.min(rawOld.length - prefix, rawInsert.length - prefix);
    while (
      suffix < maxSuffix &&
      rawOld.charCodeAt(rawOld.length - 1 - suffix) === rawInsert.charCodeAt(rawInsert.length - 1 - suffix)
    ) {
      suffix += 1;
    }

    changes.push({
      from: rawFrom + prefix,
      to: rawTo - suffix,
      insert: rawInsert.slice(prefix, rawInsert.length - suffix),
    });
  }
  return changes;
}

/**
 * Line-level interaction check for 3-way merge:
 * - Two positive-width edits (modifications/deletions) interact only when they
 *   share at least one base line (`aStart < bEnd && bStart < aEnd`), so edits
 *   to adjacent lines (e.g. neighbouring checklist items) auto-merge cleanly.
 * - Two pure insertions interact when they target the same boundary.
 * - A pure insertion interacts with a modification/deletion when it touches or
 *   falls inside that block (`start <= insPos <= end`).
 */
function hunksInteract(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const aIns = aStart === aEnd;
  const bIns = bStart === bEnd;
  if (aIns && bIns) return aStart === bStart;
  if (aIns) return bStart <= aStart && aStart <= bEnd;
  if (bIns) return aStart <= bStart && bStart <= aEnd;
  return aStart < bEnd && bStart < aEnd;
}

function applyHunksToSpan(
  base: readonly string[],
  spanStart: number,
  spanEnd: number,
  hunks: readonly LineHunk[],
): string[] {
  const out: string[] = [];
  let cursor = spanStart;
  for (const hunk of hunks) {
    for (let i = cursor; i < hunk.baseStart; i += 1) {
      out.push(base[i]!);
    }
    for (const line of hunk.lines) {
      out.push(line);
    }
    cursor = hunk.baseEnd;
  }
  for (let i = cursor; i < spanEnd; i += 1) {
    out.push(base[i]!);
  }
  return out;
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Performs a Git-style line-based 3-way merge of `local` and `remote` against
 * their common `base`.
 *
 * Returns `{ ok: true, content }` when all edits are non-overlapping or
 * identical (preserving exact line endings and untouched bytes), and
 * `{ ok: false }` when both sides modified the same or touching lines
 * differently.
 */
export function threeWayMergeLines(
  base: string,
  local: string,
  remote: string,
): ThreeWayMergeResult {
  if (local === remote) return { ok: true, content: local };
  if (local === base) return { ok: true, content: remote };
  if (remote === base) return { ok: true, content: local };

  const baseLines = splitLinesKeepEnds(base);
  const localLines = splitLinesKeepEnds(local);
  const remoteLines = splitLinesKeepEnds(remote);

  const localHunks = diffLines(baseLines, localLines);
  const remoteHunks = diffLines(baseLines, remoteLines);

  const merged: string[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const l = li < localHunks.length ? localHunks[li]! : undefined;
    const r = ri < remoteHunks.length ? remoteHunks[ri]! : undefined;

    if (l && r && hunksInteract(l.baseStart, l.baseEnd, r.baseStart, r.baseEnd)) {
      // `l` and `r` both exist and interact: transitively gather all interacting
      // hunks from both sides into a single sync region `[clusterStart, clusterEnd)`.
      let clusterStart = Math.min(l.baseStart, r.baseStart);
      let clusterEnd = Math.max(l.baseEnd, r.baseEnd);
      const clusterLocal: LineHunk[] = [l];
      const clusterRemote: LineHunk[] = [r];
      li += 1;
      ri += 1;

      let expanded = true;
      while (expanded) {
        expanded = false;
        while (li < localHunks.length) {
          const nextL = localHunks[li]!;
          if (!hunksInteract(nextL.baseStart, nextL.baseEnd, clusterStart, clusterEnd)) break;
          clusterLocal.push(nextL);
          if (nextL.baseStart < clusterStart) clusterStart = nextL.baseStart;
          if (nextL.baseEnd > clusterEnd) clusterEnd = nextL.baseEnd;
          li += 1;
          expanded = true;
        }
        while (ri < remoteHunks.length) {
          const nextR = remoteHunks[ri]!;
          if (!hunksInteract(nextR.baseStart, nextR.baseEnd, clusterStart, clusterEnd)) break;
          clusterRemote.push(nextR);
          if (nextR.baseStart < clusterStart) clusterStart = nextR.baseStart;
          if (nextR.baseEnd > clusterEnd) clusterEnd = nextR.baseEnd;
          ri += 1;
          expanded = true;
        }
      }

      const localSlice = applyHunksToSpan(baseLines, clusterStart, clusterEnd, clusterLocal);
      const remoteSlice = applyHunksToSpan(baseLines, clusterStart, clusterEnd, clusterRemote);
      if (!linesEqual(localSlice, remoteSlice)) {
        return { ok: false };
      }

      for (let i = cursor; i < clusterStart; i += 1) merged.push(baseLines[i]!);
      for (const line of localSlice) merged.push(line);
      cursor = clusterEnd;
      continue;
    }

    if (l && (!r || l.baseEnd <= r.baseStart)) {
      for (let i = cursor; i < l.baseStart; i += 1) merged.push(baseLines[i]!);
      for (const line of l.lines) merged.push(line);
      cursor = l.baseEnd;
      li += 1;
      continue;
    }

    if (r) {
      for (let i = cursor; i < r.baseStart; i += 1) merged.push(baseLines[i]!);
      for (const line of r.lines) merged.push(line);
      cursor = r.baseEnd;
      ri += 1;
    }
  }

  for (let i = cursor; i < baseLines.length; i += 1) {
    merged.push(baseLines[i]!);
  }
  return { ok: true, content: merged.join('') };
}
