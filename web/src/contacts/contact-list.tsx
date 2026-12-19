import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type { components } from '../api/schema';
import type { SelectionController, SelectionItemProps } from '../components/selection';
import { ContactAvatar } from './contact-photo';
import { LetterRail } from './letter-rail';
import type { ContactIndexSection, WindowAnchor } from './use-contacts-window';

type Summary = components['schemas']['ContactSummary'];
export type ContactSort = 'first' | 'last';

export function displayName(contact: Summary) {
  return contact.display_name ||
    [contact.name_prefix, contact.first_name, contact.middle_name, contact.last_name, contact.name_suffix].filter(Boolean).join(' ') ||
    contact.organization;
}

// stripTag drops a leading [tag] or (tag) and any punctuation, the way the
// server's sort keys do (the contact_sort_keys migration), so "[UI test] Zed" files under Z.
function stripTag(raw: string) {
  const text = raw.replace(/^ +/, '');
  let rest = text;
  if (text.startsWith('[') && text.includes(']')) rest = text.slice(text.indexOf(']') + 1);
  else if (text.startsWith('(') && text.includes(')')) rest = text.slice(text.indexOf(')') + 1);
  return rest.replace(/^[ !-/:-@[-`{-~“”‘’«»¡¿]+/, '') || text;
}

function sortKey(contact: Summary, sort: ContactSort) {
  const first = contact.first_name || '';
  const last = contact.last_name || '';
  const raw = (sort === 'last' ? last || first : first || last) || contact.organization || '';
  return stripTag(raw);
}

const specialLatinLetter: Record<string, string> = {
  Ł: 'L', ł: 'L', Ø: 'O', ø: 'O', Đ: 'D', đ: 'D', Ð: 'D', ð: 'D',
  Æ: 'A', æ: 'A', Œ: 'O', œ: 'O', ß: 'S', ẞ: 'S', Þ: 'T', þ: 'T', ı: 'I',
};

// indexLetter matches the server's 27-bucket rule (A–Z after Unicode NFKD
// accent/compatibility folding and common non-decomposing Latin letters, else #).
export function indexLetter(key: string): string {
  const first = Array.from(key)[0] ?? '';
  if (!first) return '#';
  const direct = specialLatinLetter[first];
  if (direct) return direct;
  const folded = first.normalize('NFKD').replace(/\p{M}/gu, '');
  for (const ch of folded) {
    const special = specialLatinLetter[ch];
    if (special) return special;
    const upper = ch.toUpperCase();
    if (upper >= 'A' && upper <= 'Z') return upper;
    return '#';
  }
  return '#';
}

function initials(name: string) {
  const words = stripTag(name).split(/\s+/).filter((word) => /^[\p{L}\p{N}]/u.test(word));
  if (!words.length) return undefined;
  const firstChar = (word = '') => (Array.from(word)[0] ?? '').toUpperCase();
  return words.length > 1 ? firstChar(words[0]) + firstChar(words.at(-1)) : firstChar(words[0]);
}

// A steady hue per Contact, so its initials keep their colour.
function hue(id: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return (Math.abs(hash) % 12) * 30;
}

// avatarLook gives a Contact without a photo its coloured initials.
export function avatarLook(id: string, name: string) {
  return { initials: initials(name), style: { '--avatar-hue': hue(id) } as CSSProperties };
}

// The second line tells two people with the same name apart: their
// company, else their email, else their phone.
function secondLine(contact: Summary, name: string) {
  if (contact.organization && contact.organization !== name) return contact.organization;
  return contact.email || contact.phone || '';
}

type Entry =
  | { kind: 'letter'; letter: string; top: number; sectionOffset: number; startCursor?: string }
  | { kind: 'row'; row: Summary; loadedIndex: number; displayIndex: number; serverIndex: number; top: number }
  | { kind: 'placeholder'; serverIndex: number; top: number };

type LetterAnchor = {
  letter: string;
  top: number;
  sectionOffset: number;
  startCursor?: string;
};

export const rowHeight = 56;
export const letterHeight = 28;
const overscan = 360;
const loadThreshold = 600;
const emptyHeldDeletes: ReadonlySet<string> = new Set();

export function buildLayout({
  rows,
  rawRows,
  heldDeletes,
  windowStartOffset,
  sections,
  totalCount,
  hasNextPage,
  sort,
}: {
  rows: Summary[];
  rawRows?: Summary[];
  heldDeletes: ReadonlySet<string>;
  windowStartOffset: number;
  sections?: ContactIndexSection[];
  totalCount?: number;
  hasNextPage: boolean;
  sort: ContactSort;
}) {
  const entries: Entry[] = [];
  const rowTops: number[] = [];
  const rowDisplayIndices: number[] = [];
  const letters: LetterAnchor[] = [];
  const loadedRaw = rawRows ?? rows;

  const useServerIndex =
    Boolean(sections) &&
    totalCount !== undefined &&
    !(windowStartOffset === 0 && !hasNextPage && loadedRaw.length !== totalCount);

  let top = 0;
  let loadedTop: number | undefined;
  let loadedBottom: number | undefined;
  let totalVisibleCount = 0;

  if (useServerIndex && sections) {
    let loadedIndex = 0;
    const windowEnd = windowStartOffset + loadedRaw.length;
    for (const sec of sections) {
      const sectionItems: Array<
        | { kind: 'row'; row: Summary; loadedIndex: number; serverIndex: number }
        | { kind: 'placeholder'; serverIndex: number }
      > = [];
      for (let s = sec.offset; s < sec.offset + sec.count; s++) {
        if (s >= windowStartOffset && s < windowEnd) {
          const row = loadedRaw[s - windowStartOffset]!;
          if (heldDeletes.has(row.id)) continue;
          sectionItems.push({ kind: 'row', row, loadedIndex: loadedIndex++, serverIndex: s });
        } else {
          sectionItems.push({ kind: 'placeholder', serverIndex: s });
        }
      }
      if (sectionItems.length === 0) continue;
      letters.push({ letter: sec.letter, top, sectionOffset: sec.offset, startCursor: sec.start_cursor });
      entries.push({ kind: 'letter', letter: sec.letter, top, sectionOffset: sec.offset, startCursor: sec.start_cursor });
      top += letterHeight;
      for (const item of sectionItems) {
        if (item.kind === 'row') {
          const displayIndex = totalVisibleCount++;
          rowTops.push(top);
          rowDisplayIndices.push(displayIndex);
          if (loadedTop === undefined) loadedTop = top;
          loadedBottom = top + rowHeight;
          entries.push({
            kind: 'row',
            row: item.row,
            loadedIndex: item.loadedIndex,
            displayIndex,
            serverIndex: item.serverIndex,
            top,
          });
        } else {
          totalVisibleCount++;
          entries.push({ kind: 'placeholder', serverIndex: item.serverIndex, top });
        }
        top += rowHeight;
      }
    }
    return { entries, rowTops, rowDisplayIndices, letters, height: top, loadedTop, loadedBottom, totalVisibleCount };
  }

  rows.forEach((row, index) => {
    const letter = indexLetter(sortKey(row, sort));
    if (letters[letters.length - 1]?.letter !== letter) {
      letters.push({ letter, top, sectionOffset: index });
      entries.push({ kind: 'letter', letter, top, sectionOffset: index });
      top += letterHeight;
    }
    rowTops.push(top);
    rowDisplayIndices.push(index);
    if (loadedTop === undefined) loadedTop = top;
    loadedBottom = top + rowHeight;
    entries.push({ kind: 'row', row, loadedIndex: index, displayIndex: index, serverIndex: windowStartOffset + index, top });
    top += rowHeight;
  });
  totalVisibleCount = rows.length;
  return { entries, rowTops, rowDisplayIndices, letters, height: top, loadedTop, loadedBottom, totalVisibleCount };
}

// firstAt finds the first entry that ends below offset.
function firstAt(entries: Entry[], offset: number) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const entry = entries[mid]!;
    if (entry.top + (entry.kind === 'letter' ? letterHeight : rowHeight) <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Lets page shortcuts and fixed keys step through the virtualized list. */
export type ContactListHandle = {
  step: (by: 1 | -1, options?: { extend?: boolean; fromID?: string }) => void;
  jump: (edge: 'start' | 'end', options?: { extend?: boolean; fromID?: string }) => void;
  focus: (id: string) => void;
  focusedID: () => string | undefined;
};

export type ContactListSelection = Pick<
  SelectionController<Summary, unknown>,
  'anchor' | 'touchMode' | 'bulkActive' | 'select' | 'setSingle' | 'getItemProps'
>;

export interface ContactRevealTarget {
  contactID: string;
  serverOffset: number;
  seq: number;
}

export function ContactList({
  rows,
  rawRows,
  heldDeletes = emptyHeldDeletes,
  windowStartOffset = 0,
  sections,
  totalCount,
  hasNextPage = false,
  hasPreviousPage = false,
  isFetchingNextPage = false,
  isFetchingPreviousPage = false,
  isLoadingWindow = false,
  isRefetching = false,
  nextError = null,
  previousError = null,
  onLoadNext,
  onLoadPrevious,
  onJumpTo,
  revealTarget,
  revealedID,
  onRevealScrolled,
  listHidden = false,
  sort,
  selected,
  disabled,
  selection,
  assignmentMode = false,
  canDrag = false,
  draggingIDs,
  onDragStart,
  onDragEnd,
  wrapList,
  handle,
  pageScroll = false,
}: {
  rows: Summary[];
  rawRows?: Summary[];
  heldDeletes?: ReadonlySet<string>;
  windowStartOffset?: number;
  sections?: ContactIndexSection[];
  totalCount?: number;
  hasNextPage?: boolean;
  hasPreviousPage?: boolean;
  isFetchingNextPage?: boolean;
  isFetchingPreviousPage?: boolean;
  isLoadingWindow?: boolean;
  isRefetching?: boolean;
  nextError?: Error | null;
  previousError?: Error | null;
  onLoadNext?: () => void;
  onLoadPrevious?: () => void;
  onJumpTo?: (target: WindowAnchor) => void;
  revealTarget?: ContactRevealTarget;
  revealedID?: string;
  onRevealScrolled?: (seq: number) => void;
  /** True when the list pane is hidden on phone (detail view showing), deferring page-scroll reveals. */
  listHidden?: boolean;
  sort: ContactSort;
  selected: string;
  disabled: boolean;
  selection: ContactListSelection;
  /** While picking members for a Contact Group, plain clicks toggle selection instead of opening. */
  assignmentMode?: boolean;
  canDrag?: boolean;
  draggingIDs?: ReadonlySet<string>;
  onDragStart?: (event: DragEvent, row: Summary) => void;
  onDragEnd?: () => void;
  /** Optional wrapper around the virtualized list element (e.g. a shared ContextMenu). */
  wrapList?: (listNode: ReactNode) => ReactNode;
  handle?: Ref<ContactListHandle>;
  /** On a phone the list scrolls with the page instead of in a box of its own. */
  pageScroll?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [bounds, setBounds] = useState({ offset: 0, height: 480 });
  const [focusedID, setFocusedID] = useState('');
  const [scrubbing, setScrubbing] = useState(false);
  const [frozenIndexTop, setFrozenIndexTop] = useState<number | null>(null);
  const lastFocusedIDRef = useRef('');
  const focusNextID = useRef<string | null>(null);
  const focusNextServerOffset = useRef<number | null>(null);
  const pendingEdgeJumpRef = useRef<{ edge: 'start' | 'end'; select: boolean } | null>(null);
  const lastScrolledRevealSeqRef = useRef(0);

  const focused = useMemo(
    () => (focusedID ? rows.findIndex((row) => row.id === focusedID) : -1),
    [focusedID, rows],
  );

  const { entries, rowTops, rowDisplayIndices, letters, height, loadedTop, loadedBottom, totalVisibleCount } = useMemo(
    () => buildLayout({ rows, rawRows, heldDeletes, windowStartOffset, sections, totalCount, hasNextPage, sort }),
    [rows, rawRows, heldDeletes, windowStartOffset, sections, totalCount, hasNextPage, sort],
  );

  // Scroll the revealed contact cleanly into view below the pinned letter header.
  // On phone when the full-screen detail card is open (listHidden), defer scrolling
  // until the user returns to the list so window.scrollTo never scrolls the open card.
  useLayoutEffect(() => {
    if (!revealTarget || listHidden || revealTarget.seq === lastScrolledRevealSeqRef.current) return;
    const node = viewport.current;
    if (!node) return;
    const matched =
      entries.find((entry) => entry.kind === 'row' && entry.row.id === revealTarget.contactID) ??
      entries.find((entry) => (entry.kind === 'row' || entry.kind === 'placeholder') && entry.serverIndex === revealTarget.serverOffset);
    if (!matched) return;
    lastScrolledRevealSeqRef.current = revealTarget.seq;
    if (pageScroll) {
      const listTop = list.current?.getBoundingClientRect().top ?? 0;
      const targetTop = Math.max(0, window.scrollY + listTop + matched.top - letterHeight - 16);
      window.scrollTo({ top: targetTop });
    } else {
      const clientHeight = node.clientHeight || 480;
      const clearance = Math.max(letterHeight + 8, Math.floor((clientHeight - rowHeight) / 3));
      node.scrollTop = Math.max(0, matched.top - clearance);
    }
    setBounds(measured.current());
    onRevealScrolled?.(revealTarget.seq);
  }, [revealTarget, listHidden, entries, pageScroll, onRevealScrolled]);

  useLayoutEffect(() => {
    const pendingEdge = pendingEdgeJumpRef.current;
    if (pendingEdge && rows.length > 0) {
      if (pendingEdge.edge === 'start' && windowStartOffset === 0) {
        pendingEdgeJumpRef.current = null;
        focusNextServerOffset.current = null;
        const first = rows[0]!;
        focusNextID.current = first.id;
        setFocusedID(first.id);
        lastFocusedIDRef.current = first.id;
        if (pendingEdge.select) selection.select(first.id, 'replace');
      } else if (pendingEdge.edge === 'end' && !hasNextPage) {
        pendingEdgeJumpRef.current = null;
        const last = rows[rows.length - 1]!;
        const node = viewport.current;
        if (node) {
          if (pageScroll) window.scrollTo({ top: window.scrollY + (list.current?.getBoundingClientRect().top ?? 0) + height });
          else node.scrollTop = height;
          setBounds(measured.current());
        }
        focusNextID.current = last.id;
        setFocusedID(last.id);
        lastFocusedIDRef.current = last.id;
        if (pendingEdge.select) selection.select(last.id, 'replace');
      }
    }
    const serverOffset = focusNextServerOffset.current;
    if (serverOffset !== null) {
      const targetEntry = entries.find((entry) => entry.kind === 'row' && entry.serverIndex === serverOffset);
      if (targetEntry && targetEntry.kind === 'row') {
        const el = viewport.current?.querySelector<HTMLButtonElement>('[data-contact-index="' + targetEntry.loadedIndex + '"]');
        if (el) {
          focusNextServerOffset.current = null;
          el.focus({ preventScroll: true });
          return;
        }
      }
    }
    const targetID = focusNextID.current;
    if (targetID === null) return;
    const index = rows.findIndex((row) => row.id === targetID);
    if (index < 0) return;
    const row = viewport.current?.querySelector<HTMLButtonElement>('[data-contact-index="' + index + '"]');
    if (row) {
      focusNextID.current = null;
      row.focus();
    }
  });

  // measure reads how much of the list is scrolled past and how much shows.
  function measure() {
    const node = viewport.current;
    if (!node) return { offset: 0, height: 480 };
    if (!pageScroll) return { offset: node.scrollTop, height: node.clientHeight };
    return { offset: -(list.current?.getBoundingClientRect().top ?? 0), height: window.innerHeight };
  }
  const measured = useRef(measure);
  measured.current = measure;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const update = () => setBounds(measured.current());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    if (!pageScroll) return () => observer.disconnect();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [pageScroll]);

  // Auto-load adjacent pages when the viewport approaches either edge of the loaded window.
  useEffect(() => {
    if (isLoadingWindow || isRefetching || scrubbing) return;
    if (
      hasNextPage &&
      !isFetchingNextPage &&
      !nextError &&
      onLoadNext &&
      loadedBottom !== undefined &&
      bounds.offset + bounds.height + loadThreshold >= loadedBottom
    ) {
      onLoadNext();
    }
    if (
      hasPreviousPage &&
      !isFetchingPreviousPage &&
      !previousError &&
      onLoadPrevious &&
      loadedTop !== undefined &&
      bounds.offset - loadThreshold <= loadedTop
    ) {
      onLoadPrevious();
    }
  }, [
    bounds.offset,
    bounds.height,
    loadedTop,
    loadedBottom,
    hasNextPage,
    hasPreviousPage,
    isFetchingNextPage,
    isFetchingPreviousPage,
    isLoadingWindow,
    isRefetching,
    scrubbing,
    nextError,
    previousError,
    onLoadNext,
    onLoadPrevious,
  ]);

  const start = firstAt(entries, bounds.offset - overscan);
  const end = firstAt(entries, bounds.offset + bounds.height + overscan);
  const visible = entries.slice(start, end + 1);
  const shownRows = visible.flatMap((entry) => entry.kind === 'row' ? [entry.loadedIndex] : []);
  const focusedRow = rows[focused];
  if (focusedRow && !shownRows.includes(focused)) {
    visible.push({
      kind: 'row',
      row: focusedRow,
      loadedIndex: focused,
      displayIndex: rowDisplayIndices[focused] ?? (windowStartOffset + focused),
      serverIndex: windowStartOffset + focused,
      top: rowTops[focused] ?? 0,
    });
  }
  // The letter of the section at the top stays pinned; the next one pushes it up.
  let current = -1;
  for (let i = 0; i < letters.length && letters[i]!.top <= bounds.offset; i++) current = i;
  const pinned = letters[current];
  const next = letters[current + 1];
  const push = next ? Math.min(0, next.top - bounds.offset - letterHeight) : 0;

  function resolveFromIndex(fromID?: string) {
    if (fromID) {
      const explicit = rows.findIndex((row) => row.id === fromID);
      if (explicit >= 0) return explicit;
    }
    if (focused >= 0 && focused < rows.length) return focused;
    if (lastFocusedIDRef.current) {
      const remembered = rows.findIndex((row) => row.id === lastFocusedIDRef.current);
      if (remembered >= 0) return remembered;
    }
    if (selected) {
      const openIndex = rows.findIndex((row) => row.id === selected);
      if (openIndex >= 0) return openIndex;
    }
    if (selection.anchor) {
      const anchorIndex = rows.findIndex((row) => row.id === selection.anchor);
      if (anchorIndex >= 0) return anchorIndex;
    }
    return -1;
  }

  // move focuses a row and either extends the selection range (Shift+arrow) or,
  // outside touch/assignment mode, selects and opens it so the card follows arrow keys.
  function move(target: number, options?: { extend?: boolean; fromIndex?: number }) {
    const node = viewport.current;
    if (target < 0 || target >= rows.length || !node || disabled) return;
    pendingEdgeJumpRef.current = null;
    const targetID = rows[target]!.id;
    focusNextID.current = targetID;
    setFocusedID(targetID);
    lastFocusedIDRef.current = targetID;
    if (!pageScroll) {
      const top = rowTops[target] ?? 0;
      // The pinned letter covers the top of the list.
      if (top - letterHeight < node.scrollTop) scrollTo(Math.max(0, top - letterHeight));
      else if (top + rowHeight > node.scrollTop + node.clientHeight) scrollTo(top + rowHeight - node.clientHeight);
      else setBounds(measure());
    }
    if (options?.extend) {
      const fromIndex = options.fromIndex ?? -1;
      if (!selection.anchor && fromIndex >= 0 && rows[fromIndex]) {
        selection.setSingle(rows[fromIndex]!.id);
      }
      selection.select(targetID, 'range');
    } else if (!selection.touchMode && !assignmentMode) {
      selection.select(targetID, 'replace');
    }
  }

  function jumpToEdge(edge: 'start' | 'end', options?: { extend?: boolean; fromIndex?: number }) {
    if (disabled) return;
    if (!options?.extend && onJumpTo) {
      if (edge === 'start' && windowStartOffset > 0) {
        pendingEdgeJumpRef.current = { edge: 'start', select: !selection.touchMode && !assignmentMode };
        focusNextServerOffset.current = 0;
        onJumpTo({ offset: 0 });
        scrollTo(0);
        return;
      }
      if (edge === 'end' && hasNextPage && letters.length > 0) {
        const lastSection = letters[letters.length - 1]!;
        pendingEdgeJumpRef.current = { edge: 'end', select: !selection.touchMode && !assignmentMode };
        onJumpTo({
          offset: lastSection.sectionOffset,
          cursor: lastSection.startCursor,
          letter: lastSection.letter,
        });
        scrollTo(height);
        return;
      }
    }
    if (rows.length === 0) return;
    const target = edge === 'start' ? 0 : rows.length - 1;
    move(target, options);
  }

  useImperativeHandle(handle, () => ({
    step: (by, options) => {
      if (rows.length === 0) return;
      const from = resolveFromIndex(options?.fromID);
      const target = from < 0
        ? (by > 0 ? 0 : rows.length - 1)
        : Math.max(0, Math.min(rows.length - 1, from + by));
      move(target, { extend: options?.extend, fromIndex: from });
    },
    jump: (edge, options) => {
      const from = resolveFromIndex(options?.fromID);
      jumpToEdge(edge, { extend: options?.extend, fromIndex: from });
    },
    // focus draws the row if it is out of view, then focuses it.
    focus: (id) => {
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return;
      pendingEdgeJumpRef.current = null;
      focusNextID.current = id;
      setFocusedID(id);
      lastFocusedIDRef.current = id;
    },
    focusedID: () => focusedID || lastFocusedIDRef.current || undefined,
  }));

  function scrollTo(top: number) {
    const node = viewport.current;
    if (!node) return;
    if (pageScroll) window.scrollTo({ top: window.scrollY + (list.current?.getBoundingClientRect().top ?? 0) + top });
    else node.scrollTop = top;
    setBounds(measure());
  }

  const showPrevRetry = Boolean(previousError && hasPreviousPage && onLoadPrevious);
  const showNextRetry = Boolean(nextError && hasNextPage && onLoadNext);
  const listHeight = showNextRetry ? Math.max(height, (loadedBottom ?? height) + rowHeight) : height;

  const listNode = (
    <ul ref={list} style={{ height: listHeight }}>
      {showPrevRetry && (
        <li
          key="retry-previous"
          className="contacts-window-retry"
          style={{ top: Math.max(0, (loadedTop ?? letterHeight) - rowHeight), height: rowHeight }}
        >
          <span>Could not load earlier contacts.</span>
          <button type="button" className="secondary-button contacts-retry-button" onClick={onLoadPrevious}>
            Try again
          </button>
        </li>
      )}
      {visible.map((entry) => {
        if (entry.kind === 'letter') {
          return (
            <li key={'letter-' + entry.top} className="contacts-letter" aria-hidden="true" style={{ top: entry.top, height: letterHeight }}>
              {entry.letter}
            </li>
          );
        }
        if (entry.kind === 'placeholder') {
          return (
            <li
              key={'placeholder-' + entry.serverIndex}
              className="contacts-row-placeholder"
              aria-hidden="true"
              style={{ top: entry.top, height: rowHeight }}
            >
              <span className="contacts-placeholder-avatar" />
              <span className="contacts-placeholder-lines">
                <span className="contacts-placeholder-name" />
                <span className="contacts-placeholder-detail" />
              </span>
            </li>
          );
        }
        return (
          <ContactRow
            key={entry.row.id}
            row={entry.row}
            index={entry.loadedIndex}
            posinset={entry.displayIndex + 1}
            top={entry.top}
            count={totalVisibleCount}
            current={selected === entry.row.id}
            revealed={revealedID === entry.row.id}
            disabled={disabled}
            itemProps={selection.getItemProps(entry.row)}
            assignmentMode={assignmentMode}
            touchMode={selection.touchMode}
            canDrag={canDrag && !disabled && !assignmentMode}
            dragging={Boolean(draggingIDs?.has(entry.row.id))}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onFocus={() => {
              setFocusedID(entry.row.id);
              lastFocusedIDRef.current = entry.row.id;
            }}
            onBlur={(relatedTarget) => {
              setFocusedID((prev) => (prev === entry.row.id ? '' : prev));
              if (!(relatedTarget instanceof Element && relatedTarget.closest('#shortcut-guide'))) {
                lastFocusedIDRef.current = '';
              }
            }}
            onKeyboardActivate={() => {
              if (assignmentMode || selection.touchMode) selection.select(entry.row.id, 'toggle');
              else selection.select(entry.row.id, 'replace');
            }}
            onArrow={(step, extend) => move(entry.loadedIndex + step, { extend, fromIndex: entry.loadedIndex })}
            onJump={(edge, extend) => jumpToEdge(edge, { extend, fromIndex: entry.loadedIndex })}
          />
        );
      })}
      {showNextRetry && (
        <li
          key="retry-next"
          className="contacts-window-retry"
          style={{ top: loadedBottom ?? height, height: rowHeight }}
        >
          <span>Could not load more contacts.</span>
          <button type="button" className="secondary-button contacts-retry-button" onClick={onLoadNext}>
            Try again
          </button>
        </li>
      )}
    </ul>
  );

  return (
    <div className="contacts-list-frame">
      <div className="contacts-list-scroll" ref={viewport}
        data-selecting={selection.bulkActive || selection.touchMode || assignmentMode || undefined}
        data-page-scroll={pageScroll || undefined} onScroll={pageScroll ? undefined : () => setBounds(measure())}>
        {pinned && bounds.offset > 0 && (
          <div className="contacts-letter contacts-letter-pinned" aria-hidden="true" style={{ translate: `0 ${push}px` }}>
            {pinned.letter}
          </div>
        )}
        {wrapList ? wrapList(listNode) : listNode}
      </div>
      <LetterRail
        sections={letters}
        activeLetter={pinned?.letter ?? letters[0]?.letter}
        // On a phone the index spans what shows of the list, from its top (or the screen's) to the tab bar,
        // staying frozen while dragging so scrolling mid-scrub never shifts letters under the finger.
        style={pageScroll ? { '--index-top': (frozenIndexTop ?? Math.max(0, -bounds.offset)) + 'px' } as CSSProperties : undefined}
        onScrubChange={(active) => {
          setScrubbing(active);
          setFrozenIndexTop(active && pageScroll ? Math.max(0, -measured.current().offset) : null);
        }}
        onSelect={(section, options) => {
          pendingEdgeJumpRef.current = null;
          if (options?.focusRow) focusNextServerOffset.current = section.sectionOffset;
          if (onJumpTo) {
            onJumpTo({
              offset: section.sectionOffset,
              cursor: section.startCursor,
              letter: section.letter,
            });
          }
          scrollTo(section.top);
        }}
      />
    </div>
  );
}

function ContactRow({ row, index, posinset, top, count, current, revealed, disabled, itemProps, assignmentMode, touchMode, canDrag, dragging, onDragStart, onDragEnd, onFocus, onBlur, onKeyboardActivate, onArrow, onJump }: {
  row: Summary; index: number; posinset: number; top: number; count: number;
  current: boolean; revealed: boolean; disabled: boolean; itemProps: SelectionItemProps;
  assignmentMode: boolean; touchMode: boolean;
  canDrag: boolean; dragging: boolean;
  onDragStart?: (event: DragEvent, row: Summary) => void;
  onDragEnd?: () => void;
  onFocus: () => void; onBlur: (relatedTarget: EventTarget | null) => void;
  onKeyboardActivate: () => void;
  onArrow: (step: 1 | -1, extend: boolean) => void;
  onJump: (edge: 'start' | 'end', extend: boolean) => void;
}) {
  const name = displayName(row);
  const detail = secondLine(row, name);
  const { onClickCapture, ...restItemProps } = itemProps;
  const selected = itemProps['data-selected'] === 'true';
  return (
    <li
      aria-posinset={posinset}
      aria-setsize={count}
      style={{ top, height: rowHeight }}
      data-contact-id={row.id}
      data-revealed={revealed ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      draggable={canDrag}
      onDragStart={canDrag && onDragStart ? (event) => onDragStart(event, row) : undefined}
      onDragEnd={onDragEnd}
      {...restItemProps}
      onClickCapture={(event) => {
        if (assignmentMode && event.detail > 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          onKeyboardActivate();
          return;
        }
        onClickCapture(event);
      }}
      onFocus={onFocus}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onBlur(event.relatedTarget);
      }}
    >
      <button
        data-contact-index={index}
        data-selection-row=""
        type="button"
        disabled={disabled}
        aria-current={current ? 'true' : undefined}
        aria-pressed={touchMode || assignmentMode ? selected : undefined}
        aria-labelledby={'contact-name-' + row.id}
        aria-describedby={detail ? 'contact-detail-' + row.id : undefined}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            onArrow(event.key === 'ArrowDown' ? 1 : -1, event.shiftKey);
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            onJump(event.key === 'Home' ? 'start' : 'end', event.shiftKey);
          }
        }}
        onClick={onKeyboardActivate}
      >
        <ContactAvatar src={row.photo_url} size={36} {...avatarLook(row.id, name)} />
        <span className="contact-list-text">
          <span className="contact-list-name" id={'contact-name-' + row.id}>{name}</span>
          {detail && <span className="contact-list-detail" id={'contact-detail-' + row.id}>{detail}</span>}
        </span>
      </button>
    </li>
  );
}
