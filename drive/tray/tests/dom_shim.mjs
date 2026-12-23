// Minimal DOM shim for zero-dependency component & XSS rendering unit tests under `node --test`.

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) {
      if (n) this._set.add(n);
    }
    this._sync();
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
    this._sync();
  }
  toggle(name, force) {
    if (force === true) this._set.add(name);
    else if (force === false) this._set.delete(name);
    else if (this._set.has(name)) this._set.delete(name);
    else this._set.add(name);
    this._sync();
  }
  contains(name) {
    return this._set.has(name);
  }
  _setFromString(str) {
    this._set = new Set(String(str ?? "").split(/\s+/).filter(Boolean));
  }
  _sync() {
    this._el._attrs.set("class", [...this._set].join(" "));
  }
}

export class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this._textContent = "";
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.hidden = false;
    this.open = false;
    this.returnValue = "";
    this.tabIndex = 0;
    this.classList = new FakeClassList(this);
    this.innerHTMLAssigned = false;
  }

  get className() {
    return this._attrs.get("class") ?? "";
  }
  set className(val) {
    this._attrs.set("class", String(val ?? ""));
    this.classList._setFromString(val);
  }

  get id() {
    return this._attrs.get("id") ?? "";
  }
  set id(val) {
    this._attrs.set("id", String(val ?? ""));
  }

  get type() {
    return this._attrs.get("type") ?? "";
  }
  set type(val) {
    this._attrs.set("type", String(val ?? ""));
  }

  get innerHTML() {
    throw new Error("innerHTML must not be used in Offline Manager UI components");
  }
  set innerHTML(_val) {
    this.innerHTMLAssigned = true;
    throw new Error("innerHTML must not be assigned in Offline Manager UI components");
  }

  get textContent() {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    this.children = [];
    this._textContent = String(val ?? "");
  }

  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name === "class") this.classList._setFromString(str);
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  appendChild(child) {
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx >= 0) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === "string") {
        const span = this.ownerDocument.createTextNode(n);
        this.appendChild(span);
      } else if (n) {
        this.appendChild(n);
      }
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }

  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(event) {
    const ev = event ?? { type: "" };
    ev.target = ev.target ?? this;
    ev.currentTarget = this;
    ev.preventDefault = ev.preventDefault ?? (() => { ev.defaultPrevented = true; });
    const list = this._listeners.get(ev.type) ?? [];
    for (const fn of [...list]) {
      fn(ev);
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
    this._attrs.set("open", "");
  }

  close(returnVal = "") {
    this.open = false;
    this.returnValue = returnVal;
    this._attrs.delete("open");
    this.dispatchEvent({ type: "close" });
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class FakeTextNode {
  constructor(text) {
    this.nodeName = "#text";
    this.tagName = "#TEXT";
    this.children = [];
    this.textContent = String(text ?? "");
    this.parentNode = null;
  }
}

function matchesSelector(el, selector) {
  if (!el || el.nodeName === "#text") return false;
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((part) => matchesSingleSelector(el, part));
}

function matchesSingleSelector(el, part) {
  // Supports tag, #id, .class, [attr], [attr="val"], and combinations thereof.
  let remaining = part;
  const tagMatch = remaining.match(/^[a-zA-Z0-9-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }
  while (remaining.length > 0) {
    if (remaining.startsWith("#")) {
      const m = remaining.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      remaining = remaining.slice(m[0].length);
    } else if (remaining.startsWith(".")) {
      const m = remaining.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      remaining = remaining.slice(m[0].length);
    } else if (remaining.startsWith("[")) {
      const m = remaining.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]);
      if (m[2] !== undefined) {
        if (attrVal !== m[2]) return false;
      } else if (attrVal === null) {
        return false;
      }
      remaining = remaining.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

export function createFakeDocument() {
  const doc = {
    activeElement: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      return new FakeTextNode(text);
    },
    querySelector(selector) {
      return doc.documentElement.querySelector(selector);
    },
    querySelectorAll(selector) {
      return doc.documentElement.querySelectorAll(selector);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.head = new FakeElement("head", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  const meta = doc.createElement("meta");
  meta.setAttribute("name", "color-scheme");
  meta.setAttribute("content", "light dark");
  doc.head.appendChild(meta);
  return doc;
}
