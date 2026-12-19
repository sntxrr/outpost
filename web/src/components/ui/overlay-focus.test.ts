import { afterEach, describe, expect, it } from 'vitest';
import {
  captureOverlayOpener,
  hasFocusMovedOutsideOverlay,
  releaseOverlayMenuTarget,
  rememberOverlayMenuTarget,
  resolveOverlayFinalFocus,
} from './overlay-focus';

interface MockElementOptions {
  id?: string;
  tag?: string;
  role?: string;
  className?: string;
  tabIndex?: number;
  connected?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  inert?: boolean;
  visible?: boolean;
  attrs?: Record<string, string>;
  parent?: MockEl | null;
  children?: MockEl[];
  doc?: MockDoc;
}

class MockEl {
  id: string;
  tag: string;
  role?: string;
  className: string;
  tabIndex: number;
  isConnected: boolean;
  disabled: boolean;
  hidden: boolean;
  inert: boolean;
  visible: boolean;
  attrs: Record<string, string>;
  parentElement: MockEl | null;
  children: MockEl[];
  ownerDocument: MockDoc;

  constructor(opts: MockElementOptions & { doc: MockDoc }) {
    this.id = opts.id ?? '';
    this.tag = (opts.tag ?? 'div').toLowerCase();
    this.role = opts.role;
    this.className = opts.className ?? '';
    this.tabIndex = opts.tabIndex ?? -1;
    this.isConnected = opts.connected ?? true;
    this.disabled = opts.disabled ?? false;
    this.hidden = opts.hidden ?? false;
    this.inert = opts.inert ?? false;
    this.visible = opts.visible ?? true;
    this.attrs = { ...(opts.attrs ?? {}) };
    if (this.role) this.attrs.role = this.role;
    if (this.tabIndex !== -1) this.attrs.tabindex = String(this.tabIndex);
    this.parentElement = opts.parent ?? null;
    this.children = [];
    this.ownerDocument = opts.doc;
    if (this.parentElement) this.parentElement.children.push(this);
    if (opts.children) {
      for (const child of opts.children) {
        child.parentElement = this;
        this.children.push(child);
      }
    }
  }

  focus() {}

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  getClientRects() {
    return this.visible ? [{ width: 10, height: 10 }] : [];
  }

  contains(other: unknown): boolean {
    let cursor = other as MockEl | null;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentElement;
    }
    return false;
  }

  matches(selector: string): boolean {
    return selector.split(',').map((s) => s.trim()).some((part) => this.matchesSingle(part));
  }

  private matchesSingle(part: string): boolean {
    if (part === ':disabled') return this.disabled;
    if (part === '[hidden]') return this.hidden;
    if (part === '[inert]') return this.inert;
    if (part === '[role="menu"]') return this.role === 'menu';
    if (part === '.menu-popup') return this.className.split(/\s+/).includes('menu-popup');
    if (part === '[role="dialog"]') return this.role === 'dialog';
    if (part === '[role="alertdialog"]') return this.role === 'alertdialog';
    if (part === '[role="region"]') return this.role === 'region';
    if (part === '[role="list"]') return this.role === 'list';
    if (part === 'a[href]') return this.tag === 'a' && 'href' in this.attrs;
    if (part === 'button:not(:disabled)') return this.tag === 'button' && !this.disabled;
    if (part === 'input:not(:disabled):not([type="hidden"])') return this.tag === 'input' && !this.disabled && this.attrs.type !== 'hidden';
    if (part === 'select:not(:disabled)') return this.tag === 'select' && !this.disabled;
    if (part === 'textarea:not(:disabled)') return this.tag === 'textarea' && !this.disabled;
    if (part === '[tabindex]:not([tabindex="-1"])') return 'tabindex' in this.attrs && this.attrs.tabindex !== '-1';
    const ariaControls = part.match(/^\[aria-controls="(.+)"\]$/);
    if (ariaControls) return this.attrs['aria-controls'] === ariaControls[1];
    return this.tag === part;
  }

  closest(selector: string): MockEl | null {
    let cursor: MockEl | null = this;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockEl[] {
    const found: MockEl[] = [];
    const visit = (node: MockEl) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string): MockEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  disconnectSubtree() {
    this.isConnected = false;
    for (const child of this.children) child.disconnectSubtree();
  }
}

class MockDoc {
  body: MockEl;
  documentElement: MockEl;
  activeElement: MockEl | null = null;

  constructor() {
    this.documentElement = new MockEl({ tag: 'html', doc: this });
    this.body = new MockEl({ tag: 'body', parent: this.documentElement, doc: this });
    this.activeElement = this.body;
  }

  getElementById(id: string): MockEl | null {
    const visit = (node: MockEl): MockEl | null => {
      if (node.id === id) return node;
      for (const child of node.children) {
        const match = visit(child);
        if (match) return match;
      }
      return null;
    };
    return visit(this.documentElement);
  }

  querySelector(selector: string): MockEl | null {
    return this.documentElement.querySelector(selector);
  }
}

function asDoc(doc: MockDoc): Document {
  return doc as unknown as Document;
}

function asEl(el: MockEl): HTMLElement {
  return el as unknown as HTMLElement;
}

afterEach(() => {
  releaseOverlayMenuTarget();
});

describe('overlay focus restoration', () => {
  it('restores focus to the captured opener when it remains connected', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const addButton = new MockEl({ tag: 'button', parent: main, doc });
    doc.activeElement = addButton;

    const captured = captureOverlayOpener(asDoc(doc));
    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(addButton);
  });

  it('falls back to the menu trigger when the opener was an unmounted menu item', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const trigger = new MockEl({
      tag: 'button',
      attrs: { 'aria-controls': 'actions-menu' },
      parent: main,
      doc,
    });
    const menu = new MockEl({ id: 'actions-menu', role: 'menu', className: 'menu-popup', parent: doc.body, doc });
    const item = new MockEl({ role: 'menuitem', parent: menu, doc });
    doc.activeElement = item;

    const captured = captureOverlayOpener(asDoc(doc));
    menu.disconnectSubtree();

    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(trigger);
  });

  it('walks through nested submenus to the top-level menu trigger', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const rootTrigger = new MockEl({
      tag: 'button',
      attrs: { 'aria-controls': 'root-menu' },
      parent: main,
      doc,
    });
    const rootMenu = new MockEl({ id: 'root-menu', role: 'menu', parent: doc.body, doc });
    new MockEl({
      role: 'menuitem',
      attrs: { 'aria-controls': 'sub-menu' },
      parent: rootMenu,
      doc,
    });
    const subMenu = new MockEl({ id: 'sub-menu', role: 'menu', parent: doc.body, doc });
    const subItem = new MockEl({ role: 'menuitem', parent: subMenu, doc });
    doc.activeElement = subItem;

    const captured = captureOverlayOpener(asDoc(doc));
    subMenu.disconnectSubtree();
    rootMenu.disconnectSubtree();

    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(rootTrigger);
  });

  it('falls back to a remembered ContextMenu target when the menu item unmounts', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const rowButton = new MockEl({ tag: 'button', parent: main, doc });
    const menu = new MockEl({ role: 'menu', className: 'menu-popup', parent: doc.body, doc });
    const item = new MockEl({ role: 'menuitem', parent: menu, doc });
    rememberOverlayMenuTarget(asEl(rowButton));
    doc.activeElement = item;

    const captured = captureOverlayOpener(asDoc(doc));
    menu.disconnectSubtree();

    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(rowButton);
  });

  it('falls back to a surviving section control when a deleted row opener unmounts', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const section = new MockEl({ tag: 'section', parent: main, doc });
    const addButton = new MockEl({ tag: 'button', parent: section, doc });
    const table = new MockEl({ tag: 'table', parent: section, doc });
    const row = new MockEl({ tag: 'tr', parent: table, doc });
    const revokeButton = new MockEl({ tag: 'button', parent: row, doc });
    doc.activeElement = revokeButton;

    const captured = captureOverlayOpener(asDoc(doc));
    row.disconnectSubtree();

    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(addButton);
  });

  it('falls back cleanly when opened with no opener (deep link) and skips hidden controls', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    new MockEl({ tag: 'a', attrs: { href: '/admin' }, visible: false, parent: main, doc });
    const visibleButton = new MockEl({ tag: 'button', parent: main, doc });
    doc.activeElement = doc.body;

    const captured = captureOverlayOpener(asDoc(doc));
    expect(resolveOverlayFinalFocus(captured, undefined, 'keyboard', asDoc(doc))).toBe(visibleButton);
  });

  it('honors explicit finalFocus opt-out and falls back if an explicit ref disconnected', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const opener = new MockEl({ tag: 'button', parent: main, doc });
    const staleExplicit = new MockEl({ tag: 'button', connected: false, parent: main, doc });
    doc.activeElement = opener;

    const captured = captureOverlayOpener(asDoc(doc));
    expect(resolveOverlayFinalFocus(captured, false, 'keyboard', asDoc(doc))).toBe(false);
    expect(resolveOverlayFinalFocus(captured, () => false, 'keyboard', asDoc(doc))).toBe(false);
    expect(resolveOverlayFinalFocus(captured, { current: asEl(staleExplicit) }, 'keyboard', asDoc(doc))).toBe(opener);
  });

  it('detects when focus has already moved outside a closing overlay popup', () => {
    const doc = new MockDoc();
    const main = new MockEl({ id: 'workspace-main', tag: 'main', tabIndex: -1, parent: doc.body, doc });
    const otherButton = new MockEl({ tag: 'button', parent: main, doc });
    const popup = new MockEl({ role: 'menu', className: 'menu-popup', parent: doc.body, doc });
    const menuItem = new MockEl({ role: 'menuitem', parent: popup, doc });

    doc.activeElement = menuItem;
    expect(hasFocusMovedOutsideOverlay(asEl(popup), asDoc(doc))).toBe(false);

    doc.activeElement = doc.body;
    expect(hasFocusMovedOutsideOverlay(asEl(popup), asDoc(doc))).toBe(false);

    doc.activeElement = otherButton;
    expect(hasFocusMovedOutsideOverlay(asEl(popup), asDoc(doc))).toBe(true);
  });
});
