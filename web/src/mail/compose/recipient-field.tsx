import { X } from 'lucide-react';
import { flushSync } from 'react-dom';
import { useEffect, useId, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import {
  formatRecipient, RecipientSuggestions, suggestionMatchesQuery, suggestionOptionID, useRecipientSuggestions,
  type RecipientSuggestion,
} from './recipient-suggestions';

// A loose check: the server does the real parsing. This only flags chips that
// are plainly not an address so the user sees it before sending.
const looksLikeAddress = /^[^\s@<>]+@[^\s@<>]+$/u;

export function addressOf(entry: string): string {
  const match = /<([^<>]+)>\s*$/u.exec(entry);
  return (match?.[1] ?? entry).trim();
}

export function isValidRecipient(entry: string): boolean {
  const address = addressOf(entry);
  const local = address.slice(0, address.lastIndexOf('@'));
  // A dot may not start or end the part before @, or sit beside another dot.
  return looksLikeAddress.test(address) && !/^\.|\.\.|\.$/u.test(local);
}

export function splitRecipients(text: string): string[] {
  // Split on commas and semicolons that sit outside quotes and angle brackets,
  // so "Doe, Jane" <jane@example.com> stays one entry.
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === '<') angle++;
    else if (!quoted && char === '>') angle = Math.max(0, angle - 1);
    if (!quoted && angle === 0 && (char === ',' || char === ';' || char === '\n')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function RecipientField({
  userID,
  label,
  values,
  onChange,
  autoFocus,
  inputRef,
  trailing,
}: {
  userID: string;
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  trailing?: ReactNode;
}) {
  const inputID = useId();
  const listID = `${inputID}-suggestions`;
  const [text, setText] = useState('');
  // Track the highlighted suggestion by lowercased email address so a refresh
  // that reorders the list stays on the same person rather than jumping by index.
  const [activeAddress, setActiveAddress] = useState<string | null>(null);
  // Whether the user moved the highlight; until then a complete address they
  // typed is kept as typed rather than swapped for the first suggestion.
  const [navigated, setNavigated] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const q = text.trim();
  const { items: suggestions, isFresh } = useRecipientSuggestions(
    userID,
    text,
    new Set(values.map((value) => addressOf(value).toLowerCase())),
  );
  const open = !dismissed && suggestions.length > 0;
  const activeIndex = activeAddress !== null
    ? suggestions.findIndex(({ address }) => address.toLowerCase() === activeAddress)
    : -1;
  const activeMissing = activeAddress !== null && activeIndex === -1;
  if (activeMissing) {
    setActiveAddress(null);
    setNavigated(false);
  }
  const isNavigated = navigated && !activeMissing;
  const defaultHighlight = !open
    ? -1
    : isFresh
      ? 0
      : suggestions.findIndex((item) => suggestionMatchesQuery(item, q));
  const highlighted = !open
    ? -1
    : activeIndex >= 0
      ? activeIndex
      : defaultHighlight;

  // Debounce only the screen-reader count announcement so assistive technology
  // is not spammed on every keystroke while visual results update immediately.
  const [announcedStatus, setAnnouncedStatus] = useState('');
  useEffect(() => {
    if (!open) {
      setAnnouncedStatus('');
      return;
    }
    if (!isFresh) return;
    const timer = window.setTimeout(() => {
      setAnnouncedStatus(`${suggestions.length} ${suggestions.length === 1 ? 'suggestion' : 'suggestions'}`);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [open, isFresh, suggestions.length]);

  function resetHighlight() {
    setActiveAddress(null);
    setNavigated(false);
  }

  function commit(raw: string) {
    const entries = splitRecipients(raw);
    if (entries.length > 0) onChange([...values, ...entries]);
    setText('');
    resetHighlight();
    setDismissed(false);
  }

  function pick(item: RecipientSuggestion) {
    onChange([...values, formatRecipient(item)]);
    setText('');
    resetHighlight();
    setDismissed(false);
  }

  function hover(index: number) {
    const item = suggestions[index];
    if (!item) return;
    setActiveAddress(item.address.toLowerCase());
    setNavigated(true);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const nextIndex = highlighted < 0
        ? (event.key === 'ArrowDown' ? 0 : suggestions.length - 1)
        : (highlighted + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length;
      const nextItem = suggestions[nextIndex];
      if (nextItem) {
        setActiveAddress(nextItem.address.toLowerCase());
        setNavigated(true);
      }
      return;
    }
    if (open && event.key === 'Escape') {
      // Close the list only; the composer stays open.
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      resetHighlight();
      return;
    }
    const highlightedItem = highlighted >= 0 ? suggestions[highlighted] : undefined;
    if (open && event.key === 'Tab' && !event.shiftKey) {
      const typed = addressOf(text).toLowerCase();
      const exact = suggestions.find(({ address }) => address.toLowerCase() === typed);
      // Accept an explicitly chosen or exact-matching suggestion while letting
      // Tab move focus to the next field.
      const item = isNavigated ? highlightedItem : exact;
      if (item) flushSync(() => pick(item));
      return;
    }
    if (open && event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
      const typed = addressOf(text).toLowerCase();
      const exact = suggestions.find(({ address }) => address.toLowerCase() === typed);
      // An explicitly highlighted suggestion wins; otherwise a complete typed
      // address stays as typed unless it matches a suggestion verbatim, and
      // carried-over suggestions only auto-pick if they match the current text.
      const canAutoPick = highlightedItem !== undefined
        && !isValidRecipient(q)
        && (isFresh || suggestionMatchesQuery(highlightedItem, q));
      const item = isNavigated
        ? highlightedItem
        : exact ?? (canAutoPick ? highlightedItem : undefined);
      if (item) {
        event.preventDefault();
        pick(item);
        return;
      }
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      // Sending with an address still being typed: make it a chip first, and
      // render it now so the send that this key starts includes it.
      if (text.trim()) flushSync(() => commit(text));
      return;
    }
    if ((event.key === 'Enter' && !event.metaKey && !event.ctrlKey) || event.key === ',' || event.key === ';') {
      if (text.trim()) {
        event.preventDefault();
        commit(text);
      } else if (event.key !== 'Enter') {
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'Backspace' && text === '' && values.length > 0) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text');
    if (splitRecipients(pasted).length > 1) {
      event.preventDefault();
      commit(text + pasted);
    }
  }

  return (
    <div className="compose-field compose-recipients">
      <label htmlFor={inputID} className="compose-field-label">{label}</label>
      <ul className="compose-chips" aria-label={`${label} recipients`}>
        {values.map((value, index) => {
          const valid = isValidRecipient(value);
          return (
            <li key={`${value}-${index}`} className="compose-chip" data-invalid={valid ? undefined : 'true'}
              title={valid ? value : `${value} is not an email address`}>
              <span className="compose-chip-text">{value}</span>
              <button type="button" className="compose-chip-remove" aria-label={`Remove ${value}`}
                onClick={() => onChange(values.filter((_, i) => i !== index))}>
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
        <li className="compose-chip-input">
          <input
            ref={inputRef}
            id={inputID}
            type="text"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            autoFocus={autoFocus}
            data-recipient-field={label.toLowerCase()}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listID}
            aria-activedescendant={open && highlighted >= 0 ? suggestionOptionID(listID, highlighted) : undefined}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              resetHighlight();
              setDismissed(false);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={(event) => {
              const remaining = event.currentTarget.value;
              if (remaining.trim()) commit(remaining);
            }}
          />
        </li>
      </ul>
      <RecipientSuggestions listID={listID} label={label} items={open ? suggestions : []} active={highlighted}
        onHover={hover} onPick={pick} />
      <span className="sr-only" role="status" aria-live="polite">
        {announcedStatus}
      </span>
      {trailing}
    </div>
  );
}
