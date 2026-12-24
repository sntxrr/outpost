import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type Ref,
  type SyntheticEvent,
} from 'react';
import { applyShortcodeReplacement, findShortcodeTrigger, useEmojiShortcodeMenu } from '../../components/emoji';
import { FloatingEmojiShortcodeMenu, measureTextareaCaretRect, type AnchorRect } from './compose-emoji';
import { signatureSeparator, signatureTextToHTML } from './signature';

// Block elements end a line in the plain text.
const blockTags = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'LI', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'HR']);

// htmlToPlainText turns the editor's HTML into the text a plain-text message
// holds: one line per paragraph, "- " before list items and "> " before
// quoted lines. The HTML is parsed in an inert document, so nothing in it
// loads or runs.
export function htmlToPlainText(html: string): string {
  if (!html.trim()) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const lines: string[] = [];
  let line = '';
  const flush = () => {
    lines.push(line);
    line = '';
  };
  const walk = (node: Node, prefix: string) => {
    if (node.nodeType === Node.TEXT_NODE) {
      line += (node.textContent ?? '').replace(/\s+/gu, ' ');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') {
      flush();
      line = prefix;
      return;
    }
    if (node.tagName === 'IMG') return;
    if (node.hasAttribute('data-signature')) {
      // A signature starts after its own "-- " line.
      if (line.trim() !== prefix.trim()) flush();
      lines.push(prefix, `${prefix}${signatureSeparator}`);
      line = prefix;
    }
    const block = blockTags.has(node.tagName);
    let inner = prefix;
    if (node.tagName === 'BLOCKQUOTE') inner = `${prefix}> `;
    if (block && line.trim() !== prefix.trim()) flush();
    if (block) line = inner;
    if (node.tagName === 'LI') {
      const ordered = node.parentElement?.tagName === 'OL';
      const index = Array.prototype.indexOf.call(node.parentElement?.children ?? [], node) + 1;
      line += ordered ? `${index}. ` : '- ';
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      node.childNodes.forEach((child) => walk(child, inner));
      if (href && href !== node.textContent && !href.startsWith('mailto:')) line += ` <${href}>`;
      return;
    }
    node.childNodes.forEach((child) => walk(child, inner));
    if (block) {
      flush();
      line = prefix;
    }
  };
  doc.body.childNodes.forEach((child) => walk(child, ''));
  if (line.trim()) flush();
  const text = lines.map((value) => (value === signatureSeparator ? value : value.trimEnd())).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  // A message that is only its signature keeps a blank line above it to type on.
  return text.startsWith(`${signatureSeparator}\n`) ? `\n\n${text}` : text;
}

function escapeHTML(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// plainTextToHTML turns plain text back into editor paragraphs when the User
// switches formatting on again.
export function plainTextToHTML(text: string): string {
  return signatureTextToHTML(text, linesToHTML);
}

function linesToHTML(text: string): string {
  if (!text.trim()) return '';
  // The editor writes one paragraph per line, so each line becomes one.
  return text.split('\n').map((line) => (line ? `<p>${escapeHTML(line)}</p>` : '<p></p>')).join('');
}

// hasFormatting reports whether switching to plain text would lose
// something: any mark, list, heading, quote, link or image.
export function hasFormatting(html: string): boolean {
  if (!html.trim()) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.querySelector(':not(p, br, div[data-signature])') !== null;
}

// The Plain text switch in the composer footer.
export function PlainTextSwitch({ checked, onChange, disabled }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="compose-plain-switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)} />
      <span>Plain text</span>
    </label>
  );
}

// The warning shown before plain text removes the message's formatting.
export function PlainTextWarning({ images, onConfirm, onCancel }: {
  images: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="compose-plain-warning" role="alert" data-testid="compose-plain-warning">
      <p>
        {images
          ? 'Plain text removes the formatting and the images in the message body. Attached files stay.'
          : 'Plain text removes the formatting from this message.'}
      </p>
      <button type="button" className="secondary-button" onClick={onConfirm}>Switch to plain text</button>
      <button type="button" className="secondary-button" autoFocus onClick={onCancel}>Keep formatting</button>
    </div>
  );
}

const NON_TYPING_INPUT_TYPES = new Set([
  'insertFromPaste',
  'insertFromPasteAsQuotation',
  'insertFromDrop',
  'insertReplacementText',
  'historyUndo',
  'historyRedo',
  'deleteByCut',
  'deleteByDrag',
]);

export function isNonTypingPlainTextInput(inputType: string | undefined): boolean {
  return Boolean(inputType && NON_TYPING_INPUT_TYPES.has(inputType));
}

export function applyPlainTextInsert(
  current: string,
  rawStart: number,
  rawEnd: number,
  text: string,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(rawStart, current.length));
  const end = Math.max(start, Math.min(rawEnd, current.length));
  return {
    text: current.slice(0, start) + text + current.slice(end),
    caret: start + text.length,
  };
}

export interface PlainTextBodyHandle {
  insertText: (text: string) => void;
  closeShortcodeMenu: () => void;
  getElement: () => HTMLTextAreaElement | null;
}

// The body in plain-text mode: a plain text box, sent as text/plain only.
export function PlainTextBody({ ref, value, initialSelection, onChange, onSubmit, labelledBy, autoFocus }: {
  ref?: Ref<PlainTextBodyHandle>;
  value: string;
  initialSelection?: { from: number; to: number } | null;
  onChange: (text: string) => void;
  onSubmit: () => void;
  labelledBy: string;
  autoFocus?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const initialSelectionRef = useRef(initialSelection ?? null);
  const autoFocusRef = useRef(Boolean(autoFocus));
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const pendingCaretRef = useRef<number | null>(null);
  const skipNextChangeRef = useRef(false);
  const [caretTick, setCaretTick] = useState(0);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const saved = initialSelectionRef.current;
    if (saved) {
      const from = Math.max(0, Math.min(saved.from, el.value.length));
      const to = Math.max(from, Math.min(saved.to, el.value.length));
      selectionRef.current = { start: from, end: to };
      if (autoFocusRef.current) {
        el.focus();
        el.setSelectionRange(from, to);
      }
      return;
    }
    if (autoFocusRef.current && document.activeElement !== el) {
      el.focus();
    }
  }, []);

  const shortcode = useEmojiShortcodeMenu({
    onInsert: (emoji, trigger) => {
      const { text: nextText, cursorPos } = applyShortcodeReplacement(latestValueRef.current, trigger, emoji);
      selectionRef.current = { start: cursorPos, end: cursorPos };
      pendingCaretRef.current = cursorPos;
      setCaretTick((tick) => tick + 1);
      setAnchorRect(null);
      onChangeRef.current(nextText);
    },
  });

  const shortcodeRef = useRef(shortcode);
  shortcodeRef.current = shortcode;

  const updateAnchorForTrigger = useCallback((el: HTMLTextAreaElement, text: string, cursorPos: number) => {
    const match = findShortcodeTrigger(text, cursorPos);
    if (!match) {
      setAnchorRect(null);
      return;
    }
    setAnchorRect(measureTextareaCaretRect(el, match.from));
  }, []);

  useImperativeHandle(ref, () => ({
    insertText(text: string) {
      shortcodeRef.current.reset();
      setAnchorRect(null);
      const current = latestValueRef.current;
      const el = textareaRef.current;
      const rawStart = el ? (el.selectionStart ?? selectionRef.current.start) : selectionRef.current.start;
      const rawEnd = el ? (el.selectionEnd ?? selectionRef.current.end) : selectionRef.current.end;
      const { text: next, caret: nextCaret } = applyPlainTextInsert(current, rawStart, rawEnd, text);
      selectionRef.current = { start: nextCaret, end: nextCaret };
      pendingCaretRef.current = nextCaret;
      setCaretTick((tick) => tick + 1);
      onChangeRef.current(next);
    },
    closeShortcodeMenu() {
      shortcodeRef.current.reset();
      setAnchorRect(null);
    },
    getElement() {
      return textareaRef.current;
    },
  }), []);

  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return;
    const pos = pendingCaretRef.current;
    pendingCaretRef.current = null;
    const el = textareaRef.current;
    if (!el) return;
    const clamped = Math.max(0, Math.min(pos, el.value.length));
    el.setSelectionRange(clamped, clamped);
  }, [value, caretTick]);

  useLayoutEffect(() => {
    if (!shortcode.isOpen || !shortcode.trigger) return;
    const refresh = () => {
      const el = textareaRef.current;
      const trigger = shortcodeRef.current.trigger;
      if (!el || !trigger) return;
      setAnchorRect(measureTextareaCaretRect(el, trigger.from));
    };
    refresh();
    window.addEventListener('scroll', refresh, true);
    window.addEventListener('resize', refresh);
    return () => {
      window.removeEventListener('scroll', refresh, true);
      window.removeEventListener('resize', refresh);
    };
  }, [shortcode.isOpen, shortcode.trigger]);

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const el = event.currentTarget;
    const nextValue = el.value;
    const start = el.selectionStart ?? nextValue.length;
    const end = el.selectionEnd ?? start;
    selectionRef.current = { start, end };
    onChange(nextValue);

    const native = event.nativeEvent as InputEvent;
    if (skipNextChangeRef.current) {
      skipNextChangeRef.current = false;
      shortcode.reset();
      setAnchorRect(null);
      return;
    }
    if (native.isComposing) return;
    if (isNonTypingPlainTextInput(native.inputType)) {
      shortcode.reset();
      setAnchorRect(null);
      return;
    }
    if (start !== end) {
      shortcode.reset();
      setAnchorRect(null);
      return;
    }
    shortcode.updateFromText(nextValue, start, { fromInput: true });
    updateAnchorForTrigger(el, nextValue, start);
  }

  function handleCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>) {
    const el = event.currentTarget;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    selectionRef.current = { start, end };
    if (start !== end) {
      shortcode.reset();
      setAnchorRect(null);
      return;
    }
    shortcode.updateFromText(el.value, start, { fromInput: true });
    updateAnchorForTrigger(el, el.value, start);
  }

  function handleSelectionMove(event: SyntheticEvent<HTMLTextAreaElement>) {
    const el = event.currentTarget;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    selectionRef.current = { start, end };
    if (start !== end) {
      shortcode.reset();
      setAnchorRect(null);
      return;
    }
    shortcode.updateFromText(el.value, start, { fromInput: false });
    if (shortcodeRef.current.trigger) {
      updateAnchorForTrigger(el, el.value, start);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    skipNextChangeRef.current = false;
    if (shortcode.handleKeyDown(event)) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
    }
  }

  return (
    <>
      <textarea
        ref={textareaRef}
        className="compose-plain-body"
        value={value}
        aria-labelledby={labelledBy}
        aria-expanded={shortcode.isOpen ? true : undefined}
        aria-controls={shortcode.isOpen ? shortcode.menuId : undefined}
        aria-activedescendant={shortcode.activeOptionId}
        data-testid="compose-plain-body"
        placeholder="Write your message"
        autoFocus={autoFocus}
        spellCheck
        onChange={handleChange}
        onCompositionEnd={handleCompositionEnd}
        onSelect={handleSelectionMove}
        onKeyDown={onKeyDown}
        onPaste={() => { skipNextChangeRef.current = true; }}
        onDrop={() => { skipNextChangeRef.current = true; }}
        onCut={() => { skipNextChangeRef.current = true; }}
        onBlur={() => {
          shortcode.reset();
          setAnchorRect(null);
        }}
      />
      <FloatingEmojiShortcodeMenu controller={shortcode} anchorRect={anchorRect} />
    </>
  );
}
