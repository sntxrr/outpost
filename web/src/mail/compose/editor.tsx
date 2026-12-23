import { ALLOWED_LINK_PATTERN, messageFormatting } from '@outpost/mail-composer-core';
import { Placeholder } from '@tiptap/extensions';
import { EditorContent, Extension, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import {
  Bold,
  Check,
  Code,
  Heading,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  PenLine,
  Quote,
  Smile,
  Strikethrough,
  Underline,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { EmojiPickerPopover } from '../../components/emoji';
import { IconButton } from '../../components/ui/icon-button';
import { useSheetSwipeDismiss } from '../../components/ui/overlay-dirty-guard';
import '../../components/ui/dialog.css';
import '../../components/ui/menu.css';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import type { MailSignature } from '../api';
import { EMOJI_INSERT_META, FloatingEmojiShortcodeMenu, resolveEmojiPickerFinalFocus, useTipTapEmojiShortcode } from './compose-emoji';
import type { ComposeInlineImage } from './drafts';
import { InlineImage, type InlineImageSizePreset } from './inline-image';
import { InlineImageBar, selectedInlineImage, type InlineImageBarHandle } from './inline-image-bar';
import { Signature } from './signature-node';

export { messageFormatting };
const allowedLink = ALLOWED_LINK_PATTERN;

// Image files in a paste or drop. Anything else is left to the editor.
function imageFiles(data: DataTransfer | null): File[] {
  return Array.from(data?.files ?? []).filter((file) => file.type.startsWith('image/'));
}

// Rich text only: StarterKit carries the Markdown input rules the ticket asks
// for (**bold**, "- ", "> ", "# ", backticks), so typing Markdown formats as
// you go and there is no raw-source mode.
function extensions(
  onSubmit: () => void,
  onEscape: (editor: Editor) => boolean,
  onEnterImageToolbar: (editor: Editor) => boolean,
  emojiExtension: Extension,
) {
  return [
    messageFormatting(),
    InlineImage,
    Signature,
    Placeholder.configure({ placeholder: 'Write your message' }),
    emojiExtension,
    // Mod-Enter is a hard break in StarterKit; here it sends.
    // ProseMirror prevents default on Escape (keyCode 27), so the sheet's
    // onKeyDown would see defaultPrevented; handle Escape here directly.
    Extension.create({
      name: 'composeSubmit',
      priority: 1000,
      addKeyboardShortcuts: () => ({
        'Mod-Enter': () => {
          onSubmit();
          return true;
        },
        Enter: ({ editor }) => onEnterImageToolbar(editor),
        Tab: ({ editor }) => onEnterImageToolbar(editor),
        Escape: ({ editor }) => onEscape(editor),
      }),
    }),
  ];
}

export function ComposeEditor({
  initialHTML,
  initialSelection,
  onChange,
  onSubmit,
  onEscape,
  onImages,
  onReady,
  inlineImages,
  onPickInlineImagePreset,
  labelledBy,
  autoFocus = false,
  toolbarTrailing,
}: {
  initialHTML: string;
  initialSelection?: { from: number; to: number } | null;
  onChange: (html: string) => void;
  onSubmit: () => void;
  onEscape?: () => boolean;
  // Images pasted or dropped into the body. The sheet stores each on the
  // draft and puts it back in the body with insertInlineImage.
  onImages?: (files: File[]) => void;
  onReady?: (editor: Editor | null) => void;
  inlineImages?: readonly ComposeInlineImage[];
  onPickInlineImagePreset?: (preset: InlineImageSizePreset) => void;
  labelledBy: string;
  // A reply starts with the cursor in the body, above the quote.
  autoFocus?: boolean;
  toolbarTrailing?: ReactNode;
}) {
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onEscapeRef = useRef(onEscape);
  const onImagesRef = useRef(onImages);
  const imageBarRef = useRef<InlineImageBarHandle>(null);
  const initialSelectionRef = useRef(initialSelection ?? null);
  const autoFocusRef = useRef(autoFocus);
  const appliedInitialFocusRef = useRef(false);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
    onEscapeRef.current = onEscape;
    onImagesRef.current = onImages;
  }, [onChange, onSubmit, onEscape, onImages]);

  const emojiShortcode = useTipTapEmojiShortcode();
  const { bindEditor } = emojiShortcode;

  const editor = useEditor({
    extensions: extensions(
      () => onSubmitRef.current(),
      (current) => {
        const selected = selectedInlineImage(current);
        if (selected) {
          const node = current.state.doc.nodeAt(selected.pos);
          if (node) {
            const after = Math.min(selected.pos + node.nodeSize, current.state.doc.content.size);
            const nextSelection = TextSelection.near(current.state.doc.resolve(after));
            if (!nextSelection.eq(current.state.selection)) {
              current.view.dispatch(current.state.tr.setSelection(nextSelection));
              return true;
            }
          }
        }
        return onEscapeRef.current?.() ?? false;
      },
      (current) => {
        if (!selectedInlineImage(current)) return false;
        return imageBarRef.current?.focusToolbar() ?? false;
      },
      emojiShortcode.extension,
    ),
    content: initialHTML,
    immediatelyRender: true,
    autofocus: autoFocus && !initialSelection ? 'start' : false,
    editorProps: {
      attributes: {
        class: 'compose-editor-content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-labelledby': labelledBy,
        'data-testid': 'compose-body',
      },
      handleDOMEvents: {
        click: (view, event) => {
          if (event.button !== 0) return false;
          const target = event.target;
          if (!(target instanceof HTMLImageElement) || !target.classList.contains('compose-inline-image')) {
            return false;
          }
          let foundPos: number | null = null;
          view.state.doc.descendants((node, pos) => {
            if (foundPos !== null) return false;
            if (node.type.name === 'inlineImage' && view.nodeDOM(pos) === target) {
              foundPos = pos;
              return false;
            }
            return true;
          });
          if (foundPos === null) return false;
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, foundPos)));
          view.focus();
          return true;
        },
      },
      handlePaste: (_view, event) => {
        const files = imageFiles(event.clipboardData);
        if (files.length === 0 || !onImagesRef.current) return false;
        event.preventDefault();
        onImagesRef.current(files);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = moved ? [] : imageFiles(event.dataTransfer);
        if (files.length === 0 || !onImagesRef.current) return false;
        event.preventDefault();
        // The images land where they were dropped.
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (at) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos))));
        onImagesRef.current(files);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => onChangeRef.current(current.isEmpty ? '' : current.getHTML()),
  });

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    bindEditor(editor);
    onReadyRef.current?.(editor);
    return () => {
      bindEditor(null);
      onReadyRef.current?.(null);
    };
  }, [bindEditor, editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || appliedInitialFocusRef.current) return;
    appliedInitialFocusRef.current = true;
    const saved = initialSelectionRef.current;
    if (saved) {
      const size = editor.state.doc.content.size;
      const from = Math.max(0, Math.min(saved.from, size));
      const to = Math.max(from, Math.min(saved.to, size));
      const selection = from === to
        ? TextSelection.near(editor.state.doc.resolve(from))
        : TextSelection.between(editor.state.doc.resolve(from), editor.state.doc.resolve(to));
      if (!selection.eq(editor.state.selection)) {
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      }
      if (autoFocusRef.current) {
        editor.commands.focus();
      }
    } else if (autoFocusRef.current && document.activeElement !== editor.view.dom) {
      editor.commands.focus('start');
    }
  }, [editor]);

  return (
    <div className="compose-editor">
      <EditorContent editor={editor} className="compose-editor-scroll" />
      <InlineImageBar
        editor={editor}
        inlineImages={inlineImages ?? []}
        onPickPreset={onPickInlineImagePreset}
        barHandleRef={imageBarRef}
      />
      <FloatingEmojiShortcodeMenu
        controller={emojiShortcode.controller}
        anchorRect={emojiShortcode.anchorRect}
      />
      <Toolbar
        editor={editor}
        onImages={onImages}
        trailing={toolbarTrailing}
        onPickerOpen={emojiShortcode.closeMenu}
      />
    </div>
  );
}

interface MarkButton {
  name: string;
  label: string;
  icon: LucideIcon;
  run: (editor: Editor) => void;
  active: (editor: Editor) => boolean;
}

const buttons: readonly MarkButton[] = [
  { name: 'bold', label: 'Bold', icon: Bold, run: (e) => e.chain().focus().toggleBold().run(), active: (e) => e.isActive('bold') },
  { name: 'italic', label: 'Italic', icon: Italic, run: (e) => e.chain().focus().toggleItalic().run(), active: (e) => e.isActive('italic') },
  { name: 'underline', label: 'Underline', icon: Underline, run: (e) => e.chain().focus().toggleUnderline().run(), active: (e) => e.isActive('underline') },
  { name: 'strike', label: 'Strikethrough', icon: Strikethrough, run: (e) => e.chain().focus().toggleStrike().run(), active: (e) => e.isActive('strike') },
  { name: 'heading', label: 'Heading', icon: Heading, run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(), active: (e) => e.isActive('heading') },
  { name: 'bulletList', label: 'Bulleted list', icon: List, run: (e) => e.chain().focus().toggleBulletList().run(), active: (e) => e.isActive('bulletList') },
  { name: 'orderedList', label: 'Numbered list', icon: ListOrdered, run: (e) => e.chain().focus().toggleOrderedList().run(), active: (e) => e.isActive('orderedList') },
  { name: 'blockquote', label: 'Quote', icon: Quote, run: (e) => e.chain().focus().toggleBlockquote().run(), active: (e) => e.isActive('blockquote') },
  { name: 'code', label: 'Code', icon: Code, run: (e) => e.chain().focus().toggleCode().run(), active: (e) => e.isActive('code') },
];

export function Toolbar({
  editor,
  onImages,
  trailing,
  onPickerOpen,
}: {
  editor: Editor;
  onImages?: (files: File[]) => void;
  trailing?: ReactNode;
  onPickerOpen?: () => void;
}) {
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      ...Object.fromEntries(buttons.map((button) => [button.name, button.active(current)])),
      link: current.isActive('link'),
    }) as Record<string, boolean>,
  });
  const [linkOpen, setLinkOpen] = useState(false);
  const [href, setHref] = useState('');
  const imageInputRef = useRef<HTMLInputElement>(null);
  const savedSelectionRef = useRef<{ from: number; to: number } | null>(null);

  useEffect(() => {
    if (!onImages || !editor || editor.isDestroyed) return undefined;
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean; mapping: { map: (pos: number, assoc?: number) => number } } }) => {
      const saved = savedSelectionRef.current;
      if (!saved || !transaction.docChanged) return;
      savedSelectionRef.current = {
        from: transaction.mapping.map(saved.from, -1),
        to: transaction.mapping.map(saved.to, -1),
      };
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, onImages]);

  useEffect(() => {
    const input = imageInputRef.current;
    if (!onImages || !input) return undefined;
    const onCancel = () => {
      savedSelectionRef.current = null;
    };
    input.addEventListener('cancel', onCancel);
    return () => input.removeEventListener('cancel', onCancel);
  }, [onImages]);

  const keepFocus = (event: MouseEvent) => {
    if (event.button === 0) event.preventDefault();
  };

  function openImagePicker() {
    setLinkOpen(false);
    onPickerOpen?.();
    if (editor && !editor.isDestroyed) {
      const { from, to } = editor.state.selection;
      savedSelectionRef.current = { from, to };
    }
    imageInputRef.current?.click();
  }

  function handleImageFilesSelected(files: File[]) {
    const saved = savedSelectionRef.current;
    savedSelectionRef.current = null;
    if (files.length === 0 || !onImages) return;
    if (saved && editor && !editor.isDestroyed) {
      const size = editor.state.doc.content.size;
      const from = Math.max(0, Math.min(saved.from, size));
      const to = Math.max(from, Math.min(saved.to, size));
      const selection = from === to
        ? TextSelection.near(editor.state.doc.resolve(from))
        : TextSelection.between(editor.state.doc.resolve(from), editor.state.doc.resolve(to));
      if (!selection.eq(editor.state.selection)) {
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      }
    }
    onImages(files);
  }

  function applyLink() {
    const value = href.trim();
    const url = value && !/^[a-z][a-z0-9+.-]*:/iu.test(value) ? `https://${value}` : value;
    if (url && allowedLink.test(url)) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    }
    setLinkOpen(false);
    setHref('');
  }

  function insertEmoji(emoji: string) {
    if (!editor || editor.isDestroyed) return;
    editor
      .chain()
      .focus()
      .command(({ tr, dispatch }) => {
        if (dispatch) {
          tr.insertText(emoji).setMeta(EMOJI_INSERT_META, true).scrollIntoView();
        }
        return true;
      })
      .run();
  }

  return (
    <div className="compose-toolbar" role="toolbar" aria-label="Formatting">
      {buttons.map(({ name, label, icon: Icon, run }) => (
        <button key={name} type="button" className="icon-button compose-tool" aria-label={label} title={label}
          aria-pressed={active[name] ?? false} onMouseDown={(event) => event.preventDefault()} onClick={() => run(editor)}>
          <Icon size={15} aria-hidden="true" />
        </button>
      ))}
      <button type="button" className="icon-button compose-tool" aria-label="Link" title="Link"
        aria-pressed={active.link ?? false} onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (editor.isActive('link')) editor.chain().focus().extendMarkRange('link').unsetLink().run();
          else setLinkOpen((open) => !open);
        }}>
        <Link2 size={15} aria-hidden="true" />
      </button>
      {onImages && (
        <>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            data-testid="compose-insert-image-input"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              handleImageFilesSelected(files);
            }}
          />
          <IconButton
            icon={ImagePlus}
            label="Insert image"
            size={15}
            className="compose-tool"
            data-testid="compose-insert-image"
            onMouseDown={keepFocus}
            onClick={openImagePicker}
          />
        </>
      )}
      <EmojiPickerPopover
        label="Insert emoji"
        side="top"
        align="start"
        finalFocus={() => resolveEmojiPickerFinalFocus(editor && !editor.isDestroyed ? editor.view.dom : null)}
        onOpenChange={(open) => {
          if (open) {
            setLinkOpen(false);
            onPickerOpen?.();
          }
        }}
        onSelect={insertEmoji}
        trigger={
          <IconButton
            icon={Smile}
            label="Insert emoji"
            size={15}
            className="compose-tool"
            data-testid="compose-insert-emoji"
            onMouseDown={keepFocus}
          />
        }
      />
      {trailing && (
        <>
          <span className="compose-toolbar-sep" aria-hidden="true" />
          {trailing}
        </>
      )}
      {linkOpen && (
        // Not a <form>: this toolbar also sits inside the Settings signature
        // form, and a nested form would submit the page.
        <div
          className="compose-link-form"
          role="group"
          aria-label="Add a link"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setLinkOpen(false);
              editor.commands.focus();
            }
          }}
        >
          <input type="url" aria-label="Link address" placeholder="https://" autoFocus value={href}
            onChange={(event) => setHref(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); applyLink(); }
            }} />
          <button type="button" className="secondary-button" onClick={applyLink}>Add</button>
        </div>
      )}
    </div>
  );
}

/**
 * Popover menu button in the composer (rich-text toolbar or plain-text footer)
 * for inserting, swapping, or removing a Workspace email signature.
 */
export function SignatureMenu({
  signatures,
  activeSignatureID,
  disabled = false,
  variant,
  onSelect,
}: {
  signatures: readonly MailSignature[];
  /** Matching signature ID, '' for No signature, or null when edited/custom. */
  activeSignatureID: string | null;
  disabled?: boolean;
  variant: 'toolbar' | 'footer';
  onSelect: (signature: MailSignature | null) => void;
}) {
  const isPhone = useIsPhone();
  const menuID = useId();
  const triggerID = useId();
  const headingID = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuEl, setMenuEl] = useState<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const enterOnOpen = useRef(false);

  const setCombinedMenuRef = useCallback((node: HTMLDivElement | null) => {
    menuRef.current = node;
    setMenuEl(node);
  }, []);

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? []);

  const close = useCallback(() => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  }, []);

  useOverlayHistory({
    open: isPhone && expanded,
    onClose: close,
    phoneOnly: true,
  });

  useSheetSwipeDismiss({
    enabled: isPhone && expanded,
    dirty: false,
    popupEl: menuEl,
    onDismiss: close,
  });

  const openFromKeyboard = () => {
    const menu = menuRef.current;
    if (!menu || menu.matches(':popover-open')) {
      items()[0]?.focus();
      return;
    }
    enterOnOpen.current = true;
    triggerRef.current?.click();
  };

  const choose = (signature: MailSignature | null) => {
    close();
    onSelect(signature);
    triggerRef.current?.focus();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
      return;
    }
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = (at + 1) % list.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    else if (event.key === 'Tab') close();
    if (next >= 0) {
      event.preventDefault();
      list[next]?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        id={triggerID}
        type="button"
        className={variant === 'toolbar' ? 'icon-button compose-tool' : 'icon-button'}
        aria-label="Insert signature"
        title="Insert signature"
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled}
        popoverTarget={menuID}
        data-testid="compose-insert-signature"
        onClick={(event) => {
          if (disabled) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && menuRef.current?.matches(':popover-open')) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            openFromKeyboard();
            return;
          }
          if ((event.key === 'Enter' || event.key === ' ') && !menuRef.current?.matches(':popover-open')) {
            enterOnOpen.current = true;
          }
        }}
      >
        <PenLine size={15} aria-hidden="true" />
      </button>
      <div
        ref={setCombinedMenuRef}
        id={menuID}
        popover="auto"
        className={isPhone ? `compose-signature-menu ${PHONE_OVERLAY_CLASSES.sheet}` : 'compose-signature-menu'}
        data-phone-form={isPhone ? 'sheet' : undefined}
        data-testid="compose-signature-menu"
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened && enterOnOpen.current) {
            const list = items();
            const checked = list.find((item) => item.getAttribute('aria-checked') === 'true');
            (checked ?? list[0])?.focus();
          }
          enterOnOpen.current = false;
        }}
      >
        {isPhone && <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="compose-signature-menu-handle" />}
        <p id={headingID} className="compose-signature-heading">Insert signature</p>
        {signatures.length === 0 && (
          <p className="compose-signature-empty">No signatures yet. Add one in Settings → Mail.</p>
        )}
        <div role="menu" aria-labelledby={headingID} className="compose-signature-list" onKeyDown={onMenuKeyDown}>
          {signatures.map((sig) => {
            const checked = activeSignatureID === sig.id;
            return (
              <button
                key={sig.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                className="compose-signature-item"
                onClick={() => choose(sig)}
                onPointerMove={(event) => event.currentTarget.focus()}
              >
                <span className="compose-signature-item-check" aria-hidden="true">
                  {checked && <Check size={14} />}
                </span>
                <span className="compose-signature-item-name">{sig.name}</span>
              </button>
            );
          })}
          {signatures.length > 0 && <hr aria-hidden="true" className="compose-signature-sep" />}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={activeSignatureID === ''}
            className="compose-signature-item"
            onClick={() => choose(null)}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span className="compose-signature-item-check" aria-hidden="true">
              {activeSignatureID === '' && <Check size={14} />}
            </span>
            <span className="compose-signature-item-name">No signature</span>
          </button>
        </div>
        {isPhone && (
          <div className="menu-sheet-footer" role="presentation">
            <button type="button" className="secondary-button menu-sheet-cancel" onClick={close}>
              Cancel
            </button>
          </div>
        )}
      </div>
    </>
  );
}
