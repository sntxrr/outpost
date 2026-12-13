import { Combobox } from '@base-ui/react/combobox';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { defaultZoneOptions, matchZones, zoneOption } from './time-zones';

const emptyToken = 'floating';
const defaultEmptyLabel = 'Floating (same clock time everywhere)';
const defaultEmptyKeywords = 'floating local wall time';

/**
 * A searchable time zone: typing "tok" finds "Japan Standard Time — Tokyo".
 * The value is an IANA zone ID, or empty for the default/floating option.
 */
export function TimeZoneField({
  id: explicitID,
  label = 'Time zone',
  labelNode,
  emptyLabel = defaultEmptyLabel,
  emptySublabel,
  emptyKeywords = defaultEmptyKeywords,
  showEmptyOnClear = false,
  inputTestID,
  value,
  zones,
  disabled,
  allowFloating = true,
  popoverList = false,
  showOptionsOnOpen = false,
  onChange,
}: {
  id?: string;
  label?: string;
  labelNode?: (htmlFor: string) => ReactNode;
  emptyLabel?: string;
  emptySublabel?: string;
  emptyKeywords?: string;
  showEmptyOnClear?: boolean;
  inputTestID?: string;
  value: string;
  zones: string[];
  disabled?: boolean;
  allowFloating?: boolean;
  /** Renders suggestions in a top-layer manual popover so overflow containers never clip them. */
  popoverList?: boolean;
  /**
   * Opt-in mode that renders suggestions in a top-layer popover and opens
   * immediate options (current + common/matching zones) on click/open without
   * requiring typing first.
   */
  showOptionsOnOpen?: boolean;
  onChange: (zone: string) => void;
}) {
  const generatedID = useId();
  const id = explicitID ?? generatedID;
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerInPopoverRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);
  const highlightedZoneRef = useRef<string | undefined>(undefined);
  // Undefined shows the chosen zone; typing searches.
  const [text, setText] = useState<string>();
  const [listOpen, setListOpen] = useState(false);
  const usePopoverList = popoverList || showOptionsOnOpen;
  const labelFor = (zone: string) => (zone === emptyToken || !zone ? emptyLabel : zoneOption(zone).label);
  const query = text?.trim().toLowerCase() ?? '';
  const emptySearch = `${emptySublabel ?? ''} ${emptyKeywords}`.toLowerCase();
  const emptyMatches = allowFloating && (query ? emptySearch.includes(query) : showEmptyOnClear || showOptionsOnOpen);

  const matches = (() => {
    if (text === undefined) {
      if (!showOptionsOnOpen || !listOpen || disabled) return [];
      const initial = defaultZoneOptions(zones, value);
      if (!allowFloating) return initial;
      if (!value) return [emptyToken, ...initial];
      return [initial[0]!, emptyToken, ...initial.slice(1)];
    }
    if (!query && showOptionsOnOpen) {
      const initial = defaultZoneOptions(zones, value);
      return allowFloating ? [emptyToken, ...initial] : initial;
    }
    return [
      ...(emptyMatches ? [emptyToken] : []),
      ...matchZones(value && !zones.includes(value) ? [value, ...zones] : zones, text).map(({ zone }) => zone),
    ];
  })();
  const showPopover = usePopoverList && matches.length > 0;

  const positionPopover = () => {
    const input = inputRef.current;
    const popup = popoverRef.current;
    if (!input || !popup) return;
    const rect = input.getBoundingClientRect();
    if (!showOptionsOnOpen) {
      popup.style.insetBlockStart = `${Math.round(rect.bottom + 4)}px`;
      popup.style.insetInlineStart = `${Math.round(rect.left)}px`;
      popup.style.inlineSize = `${Math.round(rect.width)}px`;
      return;
    }
    const gap = 4;
    const pad = 8;
    const maxHeight = 224;
    const spaceBelow = window.innerHeight - rect.bottom - gap - pad;
    const spaceAbove = rect.top - gap - pad;
    const flipAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const availableHeight = Math.max(96, Math.min(maxHeight, Math.floor(flipAbove ? spaceAbove : spaceBelow)));
    const width = Math.min(Math.round(rect.width), Math.max(160, window.innerWidth - pad * 2));
    const left = Math.max(pad, Math.min(Math.round(rect.left), window.innerWidth - pad - width));
    popup.style.setProperty('--zone-popover-max-height', `${availableHeight}px`);
    popup.style.left = `${left}px`;
    popup.style.right = 'auto';
    popup.style.inlineSize = `${width}px`;
    if (flipAbove) {
      popup.style.insetBlockStart = 'auto';
      popup.style.insetBlockEnd = `${Math.max(pad, Math.round(window.innerHeight - rect.top + gap))}px`;
    } else {
      popup.style.insetBlockStart = `${Math.max(pad, Math.round(rect.bottom + gap))}px`;
      popup.style.insetBlockEnd = 'auto';
    }
  };

  useLayoutEffect(() => {
    if (!usePopoverList) return;
    const popup = popoverRef.current;
    if (!popup) return;
    if (showPopover) {
      positionPopover();
      if (!popup.matches(':popover-open')) popup.showPopover();
    } else if (popup.matches(':popover-open')) {
      popup.hidePopover();
    }
  }, [usePopoverList, showPopover, matches.length]);

  useEffect(() => {
    if (!showPopover) return undefined;
    const onMove = () => positionPopover();
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (!showOptionsOnOpen) return;
      const target = event.target instanceof Node ? event.target : null;
      if (target && (fieldRef.current?.contains(target) || popoverRef.current?.contains(target))) {
        return;
      }
      pointerInPopoverRef.current = false;
      setText(undefined);
      setListOpen(false);
    };
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    if (showOptionsOnOpen) {
      window.addEventListener('pointerdown', onOutsidePointerDown, true);
    }
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
      if (showOptionsOnOpen) {
        window.removeEventListener('pointerdown', onOutsidePointerDown, true);
      }
    };
  }, [showPopover, showOptionsOnOpen]);

  useEffect(() => {
    if (disabled) {
      setListOpen(false);
      setText(undefined);
    }
  }, [disabled]);

  const suppressNextFocusOpen = () => {
    suppressFocusOpenRef.current = true;
    queueMicrotask(() => {
      suppressFocusOpenRef.current = false;
    });
  };

  const selectedToken = value || (allowFloating ? emptyToken : 'UTC');

  const list = (
    <Combobox.List className="calendar-attendee-suggestions calendar-zone-suggestions">
      {(zone: string) => (
        <Combobox.Item
          key={zone}
          value={zone}
          className="calendar-attendee-suggestion"
          onClick={() => {
            if (zone === selectedToken) {
              pointerInPopoverRef.current = false;
              setText(undefined);
              setListOpen(false);
            }
          }}
        >
          <bdi>{labelFor(zone)}</bdi>
          {zone === emptyToken
            ? (emptySublabel && <small><bdi>{emptySublabel}</bdi></small>)
            : <small><bdi>{zone}</bdi></small>}
        </Combobox.Item>
      )}
    </Combobox.List>
  );

  return (
    <div
      ref={fieldRef}
      className="calendar-zone-field"
      onBlur={(event) => {
        if (!showOptionsOnOpen || pointerInPopoverRef.current) return;
        const nextFocus = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (nextFocus && (fieldRef.current?.contains(nextFocus) || popoverRef.current?.contains(nextFocus))) return;
        setText(undefined);
        setListOpen(false);
      }}
    >
      {labelNode ? labelNode(id) : <label htmlFor={id}>{label}</label>}
      <Combobox.Root items={matches} filter={null} inline autoHighlight
        value={selectedToken} itemToStringLabel={labelFor}
        onItemHighlighted={(highlighted) => {
          highlightedZoneRef.current = highlighted;
        }}
        onValueChange={(zone: string | null) => {
          if (zone === null) return;
          if (!allowFloating && zone === emptyToken) return;
          pointerInPopoverRef.current = false;
          suppressNextFocusOpen();
          onChange(zone === emptyToken ? '' : zone);
          setText(undefined);
          setListOpen(false);
        }}
        inputValue={text ?? labelFor(selectedToken)} onInputValueChange={(next, details) => {
          if (details.reason === 'input-change' || details.reason === 'input-clear') {
            setText(next);
            if (showOptionsOnOpen) setListOpen(true);
          }
        }}>
        <Combobox.Input ref={inputRef} id={id} data-testid={inputTestID} disabled={disabled} spellCheck={false} autoComplete="off"
          aria-description={value || emptySublabel || undefined}
          onClick={() => {
            if (showOptionsOnOpen && !disabled) setListOpen(true);
          }}
          onFocus={(event) => {
            event.currentTarget.select();
            if (showOptionsOnOpen && !disabled && !suppressFocusOpenRef.current) {
              setListOpen(true);
            }
          }}
          onBlur={(event) => {
            if (pointerInPopoverRef.current) return;
            if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.calendar-zone-suggestions')) return;
            setText(undefined);
            setListOpen(false);
          }}
          onKeyDown={(event) => {
            if (showOptionsOnOpen && !disabled && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && !listOpen) {
              setListOpen(true);
              return;
            }
            if (showOptionsOnOpen && event.key === 'Enter' && listOpen && highlightedZoneRef.current === selectedToken) {
              event.preventDefault();
              setText(undefined);
              setListOpen(false);
              return;
            }
            // Escape puts the chosen zone back and closes the list before it can close the editor.
            if (event.key === 'Escape' && (text !== undefined || listOpen)) {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopPropagation();
              setText(undefined);
              setListOpen(false);
            }
          }} />
        {usePopoverList ? (
          <div
            ref={popoverRef}
            popover="manual"
            className="calendar-zone-popover"
            onPointerDown={() => {
              pointerInPopoverRef.current = true;
              const release = () => { pointerInPopoverRef.current = false; };
              window.addEventListener('pointerup', release, { once: true });
              window.addEventListener('pointercancel', release, { once: true });
            }}
          >
            {list}
          </div>
        ) : list}
        {text !== undefined && query && matches.length === 0 && <small role="status">No time zone matches “{text.trim()}”.</small>}
      </Combobox.Root>
    </div>
  );
}
