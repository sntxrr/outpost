/*
 * Inline `@` Item Link autocomplete popup for Styled Table Editor cells.
 *
 * Reuses `itemLinkAutocompleteScope` (recent items, Workspace search, and
 * canonical Email/Calendar/Note resolution) and the exact `.cm-tooltip-autocomplete`
 * / `.cm-item-link-option` styling so typing `@` or clicking the Formatting Bar
 * `@` button inside a table cell feels identical to prose.
 */
import type { EditorView } from '@codemirror/view';
import {
  findItemLinkTriggerInText,
  formatItemLinkOptionSubtitle,
  isValidAtBoundary,
  itemLinkAutocompleteAdapter,
  KIND_BADGE_LABELS,
  loadItemLinkOptionGroups,
  resolveItemLinkInsertMarkdown,
  type ItemLinkAutocompleteAdapter,
  type ItemLinkCandidate,
  type ItemLinkOptionGroup,
} from './item-link-autocomplete';
import { createItemKindIcon } from './item-links';

interface FlattenedOption {
  readonly candidate: ItemLinkCandidate;
  readonly siblingNotes: readonly ItemLinkCandidate[];
  readonly section: string;
}

export interface TableCellItemLinkHost {
  readonly view: EditorView;
  isReadOnly: () => boolean;
  getActiveCell: () => { row: number; col: number; element: HTMLElement } | null;
  getCellCaret: (element: HTMLElement) => { start: number; end: number; collapsed: boolean } | null;
  replaceCellRange: (
    row: number,
    col: number,
    from: number,
    to: number,
    insert: string,
    expectedTrigger: string,
  ) => void;
}

let nextTableCellPickerID = 0;
const SEARCH_DEBOUNCE_MS = 100;

export class TableCellItemLinkPicker {
  private readonly listboxID = `cm-table-cell-item-picker-list-${++nextTableCellPickerID}`;
  private popupEl: HTMLDivElement | null = null;
  private listEl: HTMLUListElement | null = null;
  private optionEls: HTMLLIElement[] = [];
  private options: FlattenedOption[] = [];
  private activeIndex = 0;
  private activeTarget: { row: number; col: number; from: number; to: number; triggerText: string } | null = null;
  private ariaAnchorEl: HTMLElement | null = null;
  private abortController: AbortController | null = null;
  private debounceTimer: number | null = null;
  private cleanupViewportListeners: (() => void) | null = null;
  private requestSeq = 0;

  constructor(private readonly host: TableCellItemLinkHost) {}

  isOpen(): boolean {
    return this.popupEl !== null && this.popupEl.isConnected;
  }

  close(): void {
    this.requestSeq += 1;
    this.clearDebounceTimer();
    this.abortController?.abort();
    this.abortController = null;
    this.activeTarget = null;
    this.options = [];
    this.optionEls = [];
    this.activeIndex = 0;
    this.clearAriaAttributes();
    this.cleanupViewportListeners?.();
    this.cleanupViewportListeners = null;
    if (this.popupEl) {
      this.popupEl.remove();
      this.popupEl = null;
      this.listEl = null;
    }
  }

  destroy(): void {
    this.close();
  }

  syncFromActiveCell(explicit = false): void {
    if (this.host.isReadOnly() || this.host.view.state.readOnly) {
      this.close();
      return;
    }
    const scope = this.host.view.state.facet(itemLinkAutocompleteAdapter);
    if (!scope) {
      this.close();
      return;
    }
    const cell = this.host.getActiveCell();
    if (!cell) {
      this.close();
      return;
    }
    const caret = this.host.getCellCaret(cell.element);
    if (!caret || !caret.collapsed) {
      this.close();
      return;
    }
    const text = cell.element.textContent ?? '';
    const trigger = findItemLinkTriggerInText(text, caret.end, {
      explicit,
      active: this.isOpen(),
    });
    if (!trigger) {
      this.close();
      return;
    }

    const triggerText = text.slice(trigger.from, trigger.to);
    this.activeTarget = {
      row: cell.row,
      col: cell.col,
      from: trigger.from,
      to: trigger.to,
      triggerText,
    };

    this.clearDebounceTimer();
    this.abortController?.abort();
    const seq = ++this.requestSeq;

    const runFetch = () => {
      if (seq !== this.requestSeq) return;
      const controller = new AbortController();
      this.abortController = controller;

      void loadItemLinkOptionGroups(scope, trigger.query, controller.signal).then((groups) => {
        if (seq !== this.requestSeq || controller.signal.aborted) return;
        const latestCell = this.host.getActiveCell();
        if (!latestCell || latestCell.row !== cell.row || latestCell.col !== cell.col) {
          this.close();
          return;
        }
        if (groups.length === 0) {
          if (explicit && !trigger.query.trim()) {
            this.renderHint(latestCell.element);
          } else {
            this.close();
          }
          return;
        }
        this.renderGroups(latestCell.element, scope, groups);
      });
    };

    // Bare `@` (synchronous recents) and explicit triggers run immediately;
    // typed queries debounce briefly to match CodeMirror's prose autocomplete.
    if (explicit || !trigger.query.trim()) {
      runFetch();
      return;
    }

    const win = this.host.view.dom.ownerDocument.defaultView;
    if (win) {
      this.debounceTimer = win.setTimeout(() => {
        this.debounceTimer = null;
        runFetch();
      }, SEARCH_DEBOUNCE_MS);
    } else {
      runFetch();
    }
  }

  /**
   * Inserts `@` at the active table cell's caret (matching prose's Formatting Bar
   * `@` button) and opens the picker immediately.
   */
  insertTriggerAtActiveCell(): boolean {
    if (this.host.isReadOnly() || this.host.view.state.readOnly) return false;
    const scope = this.host.view.state.facet(itemLinkAutocompleteAdapter);
    if (!scope) return false;
    const cell = this.host.getActiveCell();
    if (!cell) return false;

    const text = cell.element.textContent ?? '';
    const caret = this.host.getCellCaret(cell.element) ?? { start: text.length, end: text.length, collapsed: true };
    const before = text.slice(0, caret.start);
    const selected = text.slice(caret.start, caret.end);

    if (caret.collapsed && findItemLinkTriggerInText(text, caret.end, { explicit: true })) {
      this.syncFromActiveCell(true);
      return true;
    }

    const prefix = isValidAtBoundary(before) ? '@' : ' @';
    const insert = selected && !/[\r\n\t|@]/.test(selected) && selected.length <= 60
      ? `${prefix}${selected}`
      : prefix;
    const expected = text.slice(caret.start, caret.end);
    this.host.replaceCellRange(cell.row, cell.col, caret.start, caret.end, insert, expected);
    this.syncFromActiveCell(true);
    return true;
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.isOpen()) return false;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return true;
    }

    if (this.options.length === 0) return false;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      this.setActiveIndex((this.activeIndex + 1) % this.options.length);
      return true;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      this.setActiveIndex((this.activeIndex - 1 + this.options.length) % this.options.length);
      return true;
    }

    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      const chosen = this.options[this.activeIndex];
      const scope = this.host.view.state.facet(itemLinkAutocompleteAdapter);
      if (chosen && scope) {
        this.acceptOption(scope, chosen);
      } else {
        this.close();
      }
      return true;
    }

    return false;
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer === null) return;
    const win = this.host.view.dom.ownerDocument.defaultView;
    win?.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  private clearAriaAttributes(): void {
    if (!this.ariaAnchorEl) return;
    this.ariaAnchorEl.removeAttribute('aria-expanded');
    this.ariaAnchorEl.removeAttribute('aria-controls');
    this.ariaAnchorEl.removeAttribute('aria-activedescendant');
    this.ariaAnchorEl = null;
  }

  private syncAriaAttributes(anchorEl: HTMLElement, activeOptionID: string | null): void {
    if (this.ariaAnchorEl && this.ariaAnchorEl !== anchorEl) {
      this.clearAriaAttributes();
    }
    this.ariaAnchorEl = anchorEl;
    anchorEl.setAttribute('aria-expanded', 'true');
    anchorEl.setAttribute('aria-controls', this.listboxID);
    if (activeOptionID) {
      anchorEl.setAttribute('aria-activedescendant', activeOptionID);
    } else {
      anchorEl.removeAttribute('aria-activedescendant');
    }
  }

  private ensureViewportListeners(): void {
    if (this.cleanupViewportListeners) return;
    const win = this.host.view.dom.ownerDocument.defaultView;
    if (!win) return;
    const reposition = () => {
      if (!this.popupEl || !this.popupEl.isConnected) return;
      const cell = this.host.getActiveCell();
      if (!cell || !cell.element.isConnected) {
        this.close();
        return;
      }
      const scroller = this.host.view.scrollDOM;
      if (scroller && scroller.isConnected) {
        const scrollerRect = scroller.getBoundingClientRect();
        const cellRect = cell.element.getBoundingClientRect();
        if (
          scrollerRect.height > 0
          && (cellRect.bottom < scrollerRect.top || cellRect.top > scrollerRect.bottom)
        ) {
          this.close();
          return;
        }
      }
      this.positionPopup(this.popupEl, cell.element);
    };
    win.addEventListener('scroll', reposition, true);
    win.addEventListener('resize', reposition);
    this.cleanupViewportListeners = () => {
      win.removeEventListener('scroll', reposition, true);
      win.removeEventListener('resize', reposition);
    };
  }

  private ensurePopup(): { popup: HTMLDivElement; list: HTMLUListElement } {
    const doc = this.host.view.dom.ownerDocument;
    if (this.popupEl && this.listEl && this.popupEl.isConnected) {
      return { popup: this.popupEl, list: this.listEl };
    }
    const popup = doc.createElement('div');
    popup.className = 'cm-tooltip cm-tooltip-autocomplete cm-table-cell-item-picker';
    popup.dataset.testid = 'table-cell-item-link-picker';

    const list = doc.createElement('ul');
    list.id = this.listboxID;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Link Outpost item');
    popup.append(list);

    popup.addEventListener('mousedown', (event) => {
      // Keep focus inside the table cell while clicking an option.
      if (event.button === 0) event.preventDefault();
    });

    // Attach to `document.body` so ancestor container queries
    // (`container-type: inline-size` on `.notes-editor-column`) do not become
    // the containing block for `position: fixed` viewport coordinates.
    (doc.body ?? this.host.view.dom).append(popup);
    this.popupEl = popup;
    this.listEl = list;
    this.ensureViewportListeners();
    return { popup, list };
  }

  private renderHint(anchorEl: HTMLElement): void {
    const doc = this.host.view.dom.ownerDocument;
    const { popup, list } = this.ensurePopup();
    this.options = [];
    this.optionEls = [];
    this.activeIndex = 0;

    list.replaceChildren();
    const section = doc.createElement('completion-section');
    section.textContent = 'Recently opened';
    const item = doc.createElement('li');
    item.id = `${this.listboxID}-hint`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-disabled', 'true');
    item.className = 'cm-item-link-option cm-item-link-hint';
    const label = doc.createElement('span');
    label.className = 'cm-completionLabel';
    label.textContent = 'Type to search Outpost items…';
    item.append(label);
    list.append(section, item);
    this.syncAriaAttributes(anchorEl, null);
    this.positionPopup(popup, anchorEl);
  }

  private renderGroups(
    anchorEl: HTMLElement,
    scope: ItemLinkAutocompleteAdapter,
    groups: readonly ItemLinkOptionGroup[],
  ): void {
    const doc = this.host.view.dom.ownerDocument;
    const { popup, list } = this.ensurePopup();
    list.replaceChildren();

    const flattened: FlattenedOption[] = [];
    const elements: HTMLLIElement[] = [];

    for (const group of groups) {
      const sectionEl = doc.createElement('completion-section');
      sectionEl.textContent = group.section;
      list.append(sectionEl);

      for (const candidate of group.items) {
        const optionIndex = flattened.length;
        const entry: FlattenedOption = {
          candidate,
          siblingNotes: group.siblingNotes,
          section: group.section,
        };
        flattened.push(entry);

        const li = doc.createElement('li');
        li.id = `${this.listboxID}-opt-${optionIndex}`;
        li.setAttribute('role', 'option');
        li.className = 'cm-item-link-option';
        li.setAttribute('aria-selected', optionIndex === 0 ? 'true' : 'false');

        const iconWrap = doc.createElement('span');
        iconWrap.className = 'cm-item-link-option-icon';
        iconWrap.setAttribute('aria-hidden', 'true');
        iconWrap.append(createItemKindIcon(doc, candidate.kind, 'cm-item-link-option-svg'));

        const titleEl = doc.createElement('span');
        titleEl.className = 'cm-completionLabel';
        titleEl.textContent = candidate.title.trim()
          || (candidate.kind === 'email' ? '(No subject)' : candidate.kind === 'event' ? 'Untitled event' : candidate.taskRef || candidate.targetID);

        const badgeEl = doc.createElement('span');
        badgeEl.className = 'cm-item-link-option-badge';
        badgeEl.textContent = KIND_BADGE_LABELS[candidate.kind];

        li.append(iconWrap, titleEl, badgeEl);

        const subtitle = formatItemLinkOptionSubtitle(candidate);
        if (subtitle) {
          const subEl = doc.createElement('span');
          subEl.className = 'cm-item-link-option-sub';
          subEl.textContent = subtitle;
          li.append(subEl);
        }

        li.addEventListener('mouseenter', () => this.setActiveIndex(optionIndex));
        li.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.acceptOption(scope, entry);
        });

        list.append(li);
        elements.push(li);
      }
    }

    this.options = flattened;
    this.optionEls = elements;
    this.activeIndex = 0;
    this.syncAriaAttributes(anchorEl, elements[0]?.id ?? null);
    this.positionPopup(popup, anchorEl);
  }

  private setActiveIndex(nextIndex: number): void {
    if (this.optionEls.length === 0) return;
    const clamped = Math.max(0, Math.min(nextIndex, this.optionEls.length - 1));
    this.activeIndex = clamped;
    this.optionEls.forEach((el, idx) => {
      el.setAttribute('aria-selected', idx === clamped ? 'true' : 'false');
    });
    const activeEl = this.optionEls[clamped];
    if (this.ariaAnchorEl) {
      if (activeEl?.id) {
        this.ariaAnchorEl.setAttribute('aria-activedescendant', activeEl.id);
      } else {
        this.ariaAnchorEl.removeAttribute('aria-activedescendant');
      }
    }
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  private positionPopup(popup: HTMLDivElement, anchorEl: HTMLElement): void {
    const win = this.host.view.dom.ownerDocument.defaultView;
    const vw = win?.innerWidth ?? 1280;
    const vh = win?.innerHeight ?? 800;

    let anchorRect = anchorEl.getBoundingClientRect();
    const sel = win?.getSelection();
    if (sel && sel.rangeCount > 0 && anchorEl.contains(sel.anchorNode)) {
      const caretRect = sel.getRangeAt(0).getBoundingClientRect();
      if (caretRect.height > 0 || caretRect.width > 0) {
        anchorRect = caretRect;
      }
    }

    const gap = 6;
    const margin = 12;
    const popupRect = popup.getBoundingClientRect();
    const popupWidth = popupRect.width || 280;
    const popupHeight = popupRect.height || 220;

    const spaceBelow = vh - anchorRect.bottom - margin;
    const spaceAbove = anchorRect.top - margin;
    const placeAbove = spaceBelow < popupHeight && spaceAbove > spaceBelow;

    const top = placeAbove
      ? Math.max(margin, anchorRect.top - popupHeight - gap)
      : Math.min(vh - margin - popupHeight, anchorRect.bottom + gap);
    const left = Math.max(margin, Math.min(anchorRect.left, vw - margin - popupWidth));

    popup.style.top = `${Math.round(top)}px`;
    popup.style.left = `${Math.round(left)}px`;
  }

  private acceptOption(scope: ItemLinkAutocompleteAdapter, option: FlattenedOption): void {
    const target = this.activeTarget;
    this.close();
    if (!target) return;

    void resolveItemLinkInsertMarkdown(scope, option.candidate, option.siblingNotes).then((insert) => {
      if (this.host.isReadOnly() || this.host.view.state.readOnly) return;
      this.host.replaceCellRange(target.row, target.col, target.from, target.to, insert, target.triggerText);
    });
  }
}
