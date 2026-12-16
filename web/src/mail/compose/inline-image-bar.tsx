import { NodeSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { Trash2 } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { formatSize } from '../../drive/format-size';
import type { ComposeInlineImage } from './drafts';
import {
  activePresetForWidth,
  enabledPresetsForWidth,
  estimatedInlineImageBytes,
  INLINE_IMAGE_PRESETS,
  isInsideSignature,
  isPresetDisabled,
  presetWidthFor,
  sanitizeInlineImageWidth,
  stepEnabledPreset,
  targetImageDimensions,
  type InlineImageSizePreset,
} from './inline-image';

export interface SelectedInlineImage {
  pos: number;
  src: string;
  alt: string;
  width: number | null;
}

export interface InlineImageBarHandle {
  focusToolbar: () => boolean;
  containsElement: (node: Node | null) => boolean;
}

export function selectedInlineImage(editor: Editor | null): SelectedInlineImage | null {
  if (!editor || editor.isDestroyed) return null;
  const { selection, doc } = editor.state;
  if (!(selection instanceof NodeSelection)) return null;
  const node = selection.node;
  if (node.type.name !== 'inlineImage') return null;
  if (isInsideSignature(doc, selection.from)) return null;
  return {
    pos: selection.from,
    src: typeof node.attrs.src === 'string' ? node.attrs.src : '',
    alt: typeof node.attrs.alt === 'string' ? node.attrs.alt : '',
    width: sanitizeInlineImageWidth(node.attrs.width),
  };
}

function findImageElement(editor: Editor | null, pos: number): HTMLImageElement | null {
  if (!editor || editor.isDestroyed) return null;
  const dom = editor.view.nodeDOM(pos);
  if (dom instanceof HTMLImageElement) return dom;
  if (dom instanceof HTMLElement) return dom.querySelector('img');
  return null;
}

function formatImageReadout({
  displayWidth,
  naturalWidth,
  naturalHeight,
  meta,
}: {
  displayWidth: number | null;
  naturalWidth: number | null;
  naturalHeight: number | null;
  meta: ComposeInlineImage | undefined;
}): string {
  const parts: string[] = [];
  const dims = targetImageDimensions(displayWidth, naturalWidth, naturalHeight);
  if (dims) {
    parts.push(dims.height !== null ? `${dims.width} × ${dims.height} px` : `${dims.width} px`);
  }
  if (meta && meta.sizeBytes > 0) {
    const estimate = estimatedInlineImageBytes(
      {
        ...meta,
        width: meta.width ?? naturalWidth ?? undefined,
        height: meta.height ?? naturalHeight ?? undefined,
      },
      displayWidth,
    );
    parts.push(estimate.estimated ? `~${formatSize(estimate.bytes)}` : formatSize(estimate.bytes));
  }
  return parts.join(' · ');
}

export function InlineImageBar({
  editor,
  inlineImages,
  onPickPreset,
  barHandleRef,
}: {
  editor: Editor | null;
  inlineImages: readonly ComposeInlineImage[];
  onPickPreset?: (preset: InlineImageSizePreset) => void;
  barHandleRef?: Ref<InlineImageBarHandle>;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const presetGroupRef = useRef<HTMLDivElement | null>(null);
  const presetButtonRefs = useRef<Partial<Record<InlineImageSizePreset, HTMLButtonElement | null>>>({});
  const altButtonRef = useRef<HTMLButtonElement | null>(null);
  const altInputRef = useRef<HTMLInputElement | null>(null);
  const removeButtonRef = useRef<HTMLButtonElement | null>(null);
  const altPanelID = useId();
  const altInputID = useId();

  const [selected, setSelected] = useState<SelectedInlineImage | null>(null);
  const [focusActive, setFocusActive] = useState(false);
  const [altOpen, setAltOpen] = useState(false);
  const [domNaturalSize, setDomNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [outOfView, setOutOfView] = useState(false);
  const lastSelectionKeyRef = useRef<string>('');

  const syncSelection = useCallback(() => {
    const next = selectedInlineImage(editor);
    if (next) {
      const imgEl = findImageElement(editor, next.pos);
      if (imgEl?.closest('[data-signature]')) {
        setSelected(null);
        return;
      }
      const key = `${next.pos}:${next.src}`;
      if (key !== lastSelectionKeyRef.current) {
        lastSelectionKeyRef.current = key;
        setAltOpen(false);
        setDomNaturalSize(null);
      }
      setSelected(next);
      return;
    }
    lastSelectionKeyRef.current = '';
    setSelected(null);
    setAltOpen(false);
  }, [editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setSelected(null);
      setFocusActive(false);
      return;
    }
    const checkFocus = () => {
      const active = document.activeElement;
      const inEditor = editor.view.hasFocus();
      const inBar = Boolean(active && hostRef.current?.contains(active));
      setFocusActive(inEditor || inBar);
    };
    const onSelectionOrTx = () => {
      syncSelection();
      checkFocus();
    };
    const onFocus = () => {
      syncSelection();
      setFocusActive(true);
    };
    const onBlur = ({ event }: { event: globalThis.FocusEvent }) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && hostRef.current?.contains(nextTarget)) {
        setFocusActive(true);
        return;
      }
      queueMicrotask(() => {
        if (editor.isDestroyed) return;
        const active = document.activeElement;
        const inEditor = editor.view.hasFocus();
        const inBar = Boolean(active && hostRef.current?.contains(active));
        setFocusActive(inEditor || inBar);
      });
    };

    onSelectionOrTx();
    editor.on('selectionUpdate', onSelectionOrTx);
    editor.on('transaction', onSelectionOrTx);
    editor.on('focus', onFocus);
    editor.on('blur', onBlur);
    return () => {
      editor.off('selectionUpdate', onSelectionOrTx);
      editor.off('transaction', onSelectionOrTx);
      editor.off('focus', onFocus);
      editor.off('blur', onBlur);
    };
  }, [editor, syncSelection]);

  const meta = useMemo(
    () => (selected ? inlineImages.find((item) => item.url === selected.src) : undefined),
    [inlineImages, selected],
  );

  // Fall back to DOM naturalWidth/naturalHeight if the server attachment lacks dimensions.
  useEffect(() => {
    if (!editor || !selected) return;
    const imgEl = findImageElement(editor, selected.pos);
    if (!imgEl) return;
    const readSize = () => {
      if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
        setDomNaturalSize((prev) => (
          prev?.width === imgEl.naturalWidth && prev?.height === imgEl.naturalHeight
            ? prev
            : { width: imgEl.naturalWidth, height: imgEl.naturalHeight }
        ));
      }
    };
    readSize();
    imgEl.addEventListener('load', readSize);
    return () => imgEl.removeEventListener('load', readSize);
  }, [editor, selected?.pos, selected?.src]);

  const naturalWidth = (meta?.width && meta.width > 0 ? meta.width : null) ?? domNaturalSize?.width ?? null;
  const naturalHeight = (meta?.height && meta.height > 0 ? meta.height : null) ?? domNaturalSize?.height ?? null;

  const activePreset = selected ? activePresetForWidth(selected.width) : null;
  const enabledPresets = useMemo(() => enabledPresetsForWidth(naturalWidth), [naturalWidth]);
  const tabStopPreset: InlineImageSizePreset = useMemo(() => {
    if (activePreset && enabledPresets.some((option) => option.key === activePreset)) {
      return activePreset;
    }
    return enabledPresets[0]?.key ?? 'original';
  }, [activePreset, enabledPresets]);

  const visible = selected !== null && focusActive;

  useImperativeHandle(barHandleRef, () => ({
    focusToolbar: () => {
      if (!selected) return false;
      setFocusActive(true);
      const button = presetButtonRefs.current[tabStopPreset]
        ?? enabledPresets.map((option) => presetButtonRefs.current[option.key]).find(Boolean);
      if (button) {
        button.focus();
        return true;
      }
      queueMicrotask(() => {
        const delayed = presetButtonRefs.current[tabStopPreset]
          ?? enabledPresets.map((option) => presetButtonRefs.current[option.key]).find(Boolean);
        delayed?.focus();
      });
      return true;
    },
    containsElement: (node: Node | null) => Boolean(node && hostRef.current?.contains(node)),
  }), [enabledPresets, selected, tabStopPreset]);

  const reposition = useCallback(() => {
    const host = hostRef.current;
    if (!host || !visible || !selected || !editor || editor.isDestroyed) return;
    const imgEl = findImageElement(editor, selected.pos);
    if (!imgEl || imgEl.closest('[data-signature]')) {
      setOutOfView(true);
      return;
    }
    const imgRect = imgEl.getBoundingClientRect();
    const scrollEl = imgEl.closest('.compose-editor-scroll');
    const scrollRect = scrollEl?.getBoundingClientRect();
    const focusedInBar = Boolean(document.activeElement && host.contains(document.activeElement));
    if (
      (imgRect.width === 0 && imgRect.height === 0)
      || (scrollRect && (scrollRect.width === 0 || scrollRect.height === 0))
      || (!focusedInBar && scrollRect && (imgRect.bottom < scrollRect.top || imgRect.top > scrollRect.bottom))
    ) {
      setOutOfView(true);
      return;
    }
    setOutOfView(false);

    const barRect = host.getBoundingClientRect();
    const barWidth = barRect.width || 360;
    const barHeight = barRect.height || 36;
    const margin = 8;
    const gap = 6;
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;

    const visibleBottom = scrollRect ? Math.min(imgRect.bottom, scrollRect.bottom) : imgRect.bottom;
    const visibleTop = scrollRect ? Math.max(imgRect.top, scrollRect.top) : imgRect.top;
    const belowTop = visibleBottom + gap;
    const aboveTop = visibleTop - barHeight - gap;

    let top = belowTop;
    if (belowTop + barHeight > viewportHeight - margin && aboveTop >= margin) {
      top = aboveTop;
    } else if (belowTop + barHeight > viewportHeight - margin && visibleTop > viewportHeight - visibleBottom) {
      top = Math.max(margin, aboveTop);
    } else {
      top = Math.max(margin, Math.min(belowTop, viewportHeight - barHeight - margin));
    }
    const left = Math.max(margin, Math.min(imgRect.left, viewportWidth - barWidth - margin));

    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
  }, [editor, selected, visible]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !visible || typeof host.showPopover !== 'function') return;
    try {
      if (!host.matches(':popover-open')) host.showPopover();
    } catch {
      return;
    }
    return () => {
      try {
        if (host.matches(':popover-open')) host.hidePopover();
      } catch {
        // Ignore if already disconnected.
      }
    };
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible || !selected || !editor || editor.isDestroyed) return;
    reposition();
    const imgEl = findImageElement(editor, selected.pos);
    const host = hostRef.current;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reposition) : null;
    if (observer && imgEl) observer.observe(imgEl);
    if (observer && host) observer.observe(host);
    imgEl?.addEventListener('load', reposition);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      observer?.disconnect();
      imgEl?.removeEventListener('load', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [altOpen, editor, reposition, selected, visible]);

  useEffect(() => {
    if (!altOpen) return;
    const input = altInputRef.current;
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [altOpen]);

  const applyPreset = useCallback((preset: InlineImageSizePreset) => {
    if (!editor || editor.isDestroyed || !selected) return;
    if (isPresetDisabled(preset, naturalWidth)) return;
    const nextWidth = presetWidthFor(preset);
    const { doc } = editor.state;
    const node = doc.nodeAt(selected.pos);
    if (!node || node.type.name !== 'inlineImage') return;
    const tr = editor.state.tr.setNodeAttribute(selected.pos, 'width', nextWidth);
    tr.setSelection(NodeSelection.create(tr.doc, selected.pos));
    editor.view.dispatch(tr);
    onPickPreset?.(preset);
  }, [editor, naturalWidth, onPickPreset, selected]);

  const updateAlt = useCallback((nextAlt: string) => {
    if (!editor || editor.isDestroyed || !selected) return;
    const { doc } = editor.state;
    const node = doc.nodeAt(selected.pos);
    if (!node || node.type.name !== 'inlineImage') return;
    const tr = editor.state.tr.setNodeAttribute(selected.pos, 'alt', nextAlt);
    tr.setSelection(NodeSelection.create(tr.doc, selected.pos));
    editor.view.dispatch(tr);
  }, [editor, selected]);

  const removeImage = useCallback(() => {
    if (!editor || editor.isDestroyed || !selected) return;
    const { doc } = editor.state;
    const node = doc.nodeAt(selected.pos);
    if (!node || node.type.name !== 'inlineImage') return;
    setAltOpen(false);
    editor.view.dispatch(editor.state.tr.delete(selected.pos, selected.pos + node.nodeSize));
    editor.view.focus();
  }, [editor, selected]);

  const returnFocusToImage = useCallback(() => {
    setAltOpen(false);
    if (!editor || editor.isDestroyed || !selected) return;
    const { doc } = editor.state;
    const node = doc.nodeAt(selected.pos);
    if (node && node.type.name === 'inlineImage') {
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(doc, selected.pos)));
    }
    editor.view.focus();
  }, [editor, selected]);

  const onBarFocusOut = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && hostRef.current?.contains(next)) return;
    if (next && editor && !editor.isDestroyed && (next === editor.view.dom || editor.view.dom.contains(next))) return;
    setFocusActive(false);
    setAltOpen(false);
  };

  const onBarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      returnFocusToImage();
      return;
    }
    if (
      (event.key === 'Backspace' || event.key === 'Delete')
      && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
    ) {
      event.preventDefault();
      event.stopPropagation();
      removeImage();
    }
  };

  const onPresetKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rtl = presetGroupRef.current ? getComputedStyle(presetGroupRef.current).direction === 'rtl' : false;
    let direction: 'prev' | 'next' | 'first' | 'last' | null = null;
    if (event.key === 'ArrowRight') direction = rtl ? 'prev' : 'next';
    else if (event.key === 'ArrowLeft') direction = rtl ? 'next' : 'prev';
    else if (event.key === 'Home') direction = 'first';
    else if (event.key === 'End') direction = 'last';
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const targetPresetAttr = (document.activeElement as HTMLElement | null)?.dataset.preset as InlineImageSizePreset | undefined;
    const currentKey = targetPresetAttr ?? activePreset;
    const next = stepEnabledPreset(currentKey, direction, naturalWidth);
    applyPreset(next.key);
    presetButtonRefs.current[next.key]?.focus();
  };

  if (!visible || !selected) return null;

  const readout = formatImageReadout({
    displayWidth: selected.width,
    naturalWidth,
    naturalHeight,
    meta,
  });

  return (
    <div
      ref={hostRef}
      popover="manual"
      role="toolbar"
      aria-label="Inline image sizing"
      className="compose-inline-image-bar"
      data-testid="compose-inline-image-bar"
      data-hidden-anchor={outOfView ? '' : undefined}
      onFocus={() => setFocusActive(true)}
      onBlur={onBarFocusOut}
      onKeyDown={onBarKeyDown}
    >
      <div className="compose-inline-image-bar-row">
        <div
          ref={presetGroupRef}
          role="group"
          aria-label="Image size"
          className="compose-inline-image-presets"
          onKeyDown={onPresetKeyDown}
        >
          {INLINE_IMAGE_PRESETS.map((preset) => {
            const disabled = isPresetDisabled(preset.key, naturalWidth);
            const pressed = activePreset === preset.key;
            const title = preset.width !== null
              ? `${preset.label} (${preset.width} px)`
              : naturalWidth
                ? `Original (${naturalWidth} px)`
                : 'Original size';
            return (
              <button
                key={preset.key}
                ref={(el) => { presetButtonRefs.current[preset.key] = el; }}
                type="button"
                className="compose-inline-image-preset"
                data-preset={preset.key}
                aria-pressed={pressed}
                disabled={disabled}
                tabIndex={disabled ? -1 : tabStopPreset === preset.key ? 0 : -1}
                title={title}
                onClick={() => applyPreset(preset.key)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        {readout && (
          <>
            <span className="compose-inline-image-sep" role="separator" aria-orientation="vertical" />
            <span className="compose-inline-image-meta" data-testid="compose-inline-image-meta">
              {readout}
            </span>
          </>
        )}
        <span className="compose-inline-image-sep" role="separator" aria-orientation="vertical" />
        <button
          ref={altButtonRef}
          type="button"
          className="compose-inline-image-alt-toggle"
          aria-expanded={altOpen}
          aria-controls={altPanelID}
          title="Alt text"
          data-has-alt={selected.alt.trim() !== '' ? '' : undefined}
          data-testid="compose-inline-image-alt-toggle"
          onClick={() => setAltOpen((open) => !open)}
          onKeyDown={(event) => {
            if (altOpen && event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault();
              altInputRef.current?.focus();
            }
          }}
        >
          Alt
        </button>
        <button
          ref={removeButtonRef}
          type="button"
          className="icon-button compose-inline-image-remove"
          aria-label="Remove image"
          title="Remove image"
          data-testid="compose-inline-image-remove"
          onClick={removeImage}
          onKeyDown={(event) => {
            if (altOpen && event.key === 'Tab' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault();
              altInputRef.current?.focus();
            }
          }}
        >
          <Trash2 size={14} aria-hidden="true" />
        </button>
      </div>
      {altOpen && (
        <div id={altPanelID} className="compose-inline-image-alt-row">
          <label htmlFor={altInputID} className="compose-inline-image-alt-label">
            Alt text
          </label>
          <input
            ref={altInputRef}
            id={altInputID}
            type="text"
            className="compose-inline-image-alt-input"
            placeholder="Describe this image"
            value={selected.alt}
            data-testid="compose-inline-image-alt-input"
            onChange={(event) => updateAlt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
                event.preventDefault();
                if (event.shiftKey) {
                  altButtonRef.current?.focus();
                } else {
                  removeButtonRef.current?.focus();
                }
                return;
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                setAltOpen(false);
                altButtonRef.current?.focus();
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
