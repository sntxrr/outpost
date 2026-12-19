import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, File as FileIcon, Folder, FolderOpen, Link2, TriangleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { value } from '../../account/controls';
import { apiClient } from '../../api/client';
import { APIError, requireData } from '../../api/result';
import { LazyBoundary, lazyComponent } from '../../components/ui/lazy-boundary';
import { shouldBlockOverlayDismiss, useOverlayDirtyGuard, useSheetSwipeDismiss } from '../../components/ui/overlay-dirty-guard';
import '../../components/ui/dialog.css';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import type { Item } from '../../drive/listing';
import {
  EMPTY_CUSTOM_EXPIRY,
  focusCustomExpiryField,
  maximumLifetimeLabel,
  resolveExpiryISO,
  shareLifetime,
  ShareLinkCustomExpiryFields,
  SharePasswordInput,
  useSharePolicy,
  type CustomExpiryInvalidField,
  type CustomExpiryValue,
  type ExpiryPreset,
  type ShareLink,
} from '../../drive/shares';
import { formatSize } from '../../drive/format-size';
import { useDateTimePreferences } from '../../lib/date-time';
import { encodedSize } from './attachments';
import type { DriveAttachOutcome } from './drafts';
import './drive-attach.css';

const LazyDriveItemPicker = lazyComponent(() =>
  import('../../drive/item-picker').then((m) => ({ default: m.DriveItemPicker })),
);

type DialogMode =
  | { kind: 'attach' }
  | { kind: 'over-limit'; item: Item; reason: string; shareAvailable: boolean }
  | { kind: 'share-pick' }
  | { kind: 'share-options'; item: Item; fromOverLimit: boolean };

function errorMessage(reason: unknown) {
  return reason instanceof APIError || reason instanceof Error ? reason.message : 'That did not work. Try again.';
}

/**
 * Composer footer buttons for attaching a Drive file or inserting a Drive Share Link,
 * plus the top-layer modal dialog that hosts the shared Drive picker, the over-limit
 * Share Link offer, and the Share Link options form.
 */
export function ComposeDriveActions({
  userID,
  disabled,
  maxFileBytes,
  messageBytes,
  regularEncodedBytes = 0,
  inlineRawBytes = 0,
  limitBytes,
  onAttachDriveItem,
  onInsertShareLink,
}: {
  userID: string;
  disabled?: boolean;
  maxFileBytes: number;
  messageBytes: number;
  regularEncodedBytes?: number;
  inlineRawBytes?: number;
  limitBytes: number;
  onAttachDriveItem: (item: Item) => Promise<DriveAttachOutcome>;
  onInsertShareLink: (link: ShareLink) => void;
}) {
  const isPhone = useIsPhone();
  const [mode, setMode] = useState<DialogMode | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const backdropPressRef = useRef(false);
  const titleID = useId();
  const { enabled: sharingEnabled, maxHours } = useSharePolicy(userID);

  const setCombinedDialogRef = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (mode && !dialog.open) {
      dialog.showModal();
    } else if (!mode && dialog.open) {
      dialog.close();
    }
  }, [mode]);

  function openMode(next: DialogMode) {
    setError('');
    setPending(false);
    setMode(next);
  }

  const close = useCallback(() => {
    if (pending) return;
    setError('');
    setMode(null);
  }, [pending]);

  const isOpen = mode !== null;
  const effectiveDirty = useOverlayDirtyGuard({
    open: isOpen && isPhone,
    popupEl: dialogEl,
  });

  useOverlayHistory({
    open: isOpen,
    onClose: () => {
      if (pending) return false;
      close();
    },
    phoneOnly: true,
    nativeDialog: true,
  });

  useSheetSwipeDismiss({
    enabled: isOpen && isPhone,
    dirty: effectiveDirty || pending,
    popupEl: dialogEl,
    onDismiss: close,
  });

  function itemHint(item: Item): string | undefined {
    if (item.kind !== 'file') return undefined;
    if (maxFileBytes > 0 && item.size_bytes > maxFileBytes) return 'Over limit';
    const fileEncoded = encodedSize(item.size_bytes);
    if (limitBytes > 0 && messageBytes + fileEncoded > limitBytes) return 'Over limit';
    if (limitBytes > 0 && inlineRawBytes > 0 && regularEncodedBytes + fileEncoded + inlineRawBytes > limitBytes * 2) {
      return 'Over limit';
    }
    return undefined;
  }

  async function handleAttach(item: Item) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const outcome = await onAttachDriveItem(item);
      if (outcome.kind === 'too_large') {
        setMode({
          kind: 'over-limit',
          item,
          reason: outcome.detail,
          shareAvailable: outcome.shareLinkAvailable && sharingEnabled,
        });
      } else {
        setMode(null);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  const title =
    mode?.kind === 'attach'
      ? 'Attach from Drive'
      : mode?.kind === 'over-limit'
        ? 'File is too large to attach'
        : mode?.kind === 'share-pick'
          ? 'Insert Share Link'
          : mode?.kind === 'share-options'
            ? 'Insert Share Link'
            : '';

  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label="Attach from Drive"
        title="Attach from Drive"
        data-testid="compose-attach-drive"
        disabled={disabled}
        onClick={() => openMode({ kind: 'attach' })}
      >
        <FolderOpen size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Insert Share Link"
        title="Insert Share Link"
        data-testid="compose-insert-share-link"
        disabled={disabled}
        onClick={() => openMode({ kind: 'share-pick' })}
      >
        <Link2 size={15} aria-hidden="true" />
      </button>
      <dialog
        ref={setCombinedDialogRef}
        className={isPhone ? `compose-drive-dialog ${PHONE_OVERLAY_CLASSES.sheet}` : 'compose-drive-dialog'}
        data-phone-form={isPhone ? 'sheet' : undefined}
        data-testid="compose-drive-dialog"
        aria-labelledby={titleID}
        // Keys typed here belong to the dialog: Cmd/Ctrl+Enter must not
        // reach the composer and send the message before the link is in it.
        onKeyDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => {
          if (!isPhone) {
            backdropPressRef.current = false;
            return;
          }
          const dialog = event.currentTarget;
          if (event.target !== dialog) {
            backdropPressRef.current = false;
            return;
          }
          const rect = dialog.getBoundingClientRect();
          const outside =
            event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom;
          backdropPressRef.current = outside;
        }}
        onPointerUp={(event) => {
          const startedOutside = backdropPressRef.current;
          backdropPressRef.current = false;
          if (!isPhone || !startedOutside || event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const outside =
            event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom;
          if (!outside) return;
          if (pending || shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: 'outside-press', isPhoneSheet: true })) {
            return;
          }
          close();
        }}
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
        onClose={() => {
          if (mode) {
            setError('');
            setPending(false);
            setMode(null);
          }
        }}
      >
        {mode && (
          <>
            {isPhone && <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="compose-drive-dialog-handle" />}
            <div className="dialog-heading">
              <h2 id={titleID}>{title}</h2>
              <button
                type="button"
                className="icon-button"
                aria-label="Close dialog"
                disabled={pending}
                onClick={close}
              >
                <X size={17} aria-hidden="true" />
              </button>
            </div>
            <div className="compose-drive-body">
              {mode.kind === 'attach' && (
                <LazyBoundary
                  label="Drive picker"
                  fallback={<p className="muted" role="status">Loading Drive…</p>}
                  resetKey={mode}
                  onError={close}
                >
                  <LazyDriveItemPicker
                    userID={userID}
                    selection="file"
                    pending={pending}
                    error={error}
                    confirmLabel="Attach"
                    rememberAs="mail-attach-drive"
                    itemHint={itemHint}
                    close={close}
                    submit={handleAttach}
                  />
                </LazyBoundary>
              )}
              {mode.kind === 'over-limit' && (
                <OverLimitOffer
                  item={mode.item}
                  reason={mode.reason}
                  shareAvailable={mode.shareAvailable}
                  onSendAsShareLink={() => openMode({ kind: 'share-options', item: mode.item, fromOverLimit: true })}
                  onPickAnother={() => openMode({ kind: 'attach' })}
                  onCancel={close}
                />
              )}
              {mode.kind === 'share-pick' && (
                <LazyBoundary
                  label="Drive picker"
                  fallback={<p className="muted" role="status">Loading Drive…</p>}
                  resetKey={mode}
                  onError={close}
                >
                  <LazyDriveItemPicker
                    userID={userID}
                    selection="any"
                    pending={pending}
                    error={error}
                    confirmLabel="Continue"
                    rememberAs="mail-share-link"
                    close={close}
                    submit={(item) => openMode({ kind: 'share-options', item, fromOverLimit: false })}
                  />
                </LazyBoundary>
              )}
              {mode.kind === 'share-options' && (
                <ShareLinkOptionsStep
                  userID={userID}
                  item={mode.item}
                  sharingEnabled={sharingEnabled}
                  maxHours={maxHours}
                  pending={pending}
                  setPending={setPending}
                  onChangeItem={() => openMode({ kind: mode.fromOverLimit ? 'attach' : 'share-pick' })}
                  onCancel={close}
                  onCreated={(link) => {
                    dialogRef.current?.close();
                    setMode(null);
                    onInsertShareLink(link);
                  }}
                />
              )}
            </div>
          </>
        )}
      </dialog>
    </>
  );
}

function OverLimitOffer({
  item,
  reason,
  shareAvailable,
  onSendAsShareLink,
  onPickAnother,
  onCancel,
}: {
  item: Item;
  reason: string;
  shareAvailable: boolean;
  onSendAsShareLink: () => void;
  onPickAnother: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="compose-drive-over-limit" data-testid="compose-drive-over-limit">
      <div className="compose-drive-over-limit-head">
        <TriangleAlert size={16} aria-hidden="true" />
        <span>
          <bdi>{item.name}</bdi> ({formatSize(item.size_bytes)})
        </span>
      </div>
      <p>{reason}</p>
      {shareAvailable ? (
        <p>You can create a read-only Share Link for this file and insert it into your message instead.</p>
      ) : (
        <p role="status">
          Share Links are currently paused by an Admin, so this file cannot be sent as a Share Link right now.
        </p>
      )}
      <div className="account-actions">
        {shareAvailable && (
          <button type="button" className="primary-button" onClick={onSendAsShareLink}>
            <Link2 size={15} aria-hidden="true" />
            Send as Share Link instead
          </button>
        )}
        <button type="button" className="secondary-button" onClick={onPickAnother}>
          Choose another file
        </button>
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ShareLinkOptionsStep({
  userID,
  item,
  sharingEnabled,
  maxHours,
  pending,
  setPending,
  onChangeItem,
  onCancel,
  onCreated,
}: {
  userID: string;
  item: Item;
  sharingEnabled: boolean;
  maxHours: number;
  pending: boolean;
  setPending: (next: boolean) => void;
  onChangeItem: () => void;
  onCancel: () => void;
  onCreated: (link: ShareLink) => void;
}) {
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const [label, setLabel] = useState('');
  const [preset, setPreset] = useState<ExpiryPreset>('never');
  const [customExpiry, setCustomExpiry] = useState<CustomExpiryValue>(EMPTY_CUSTOM_EXPIRY);
  const [customError, setCustomError] = useState('');
  const [customInvalidField, setCustomInvalidField] = useState<CustomExpiryInvalidField>();
  const [passwordInput, setPasswordInput] = useState('');
  const [copiedPassword, setCopiedPassword] = useState(false);
  const [formError, setFormError] = useState('');
  // One retry key per set of choices, so retrying after a lost response
  // returns the link already made instead of a second one. The expiry is
  // resolved once per key: a relative choice ("7 days") resolved again on
  // retry would differ and the server would refuse the retry.
  const retryKey = useRef<{ key: string; snapshot: string; expiresAt: string | undefined } | null>(null);

  const labelID = useId();
  const presetID = useId();
  const customFieldset = useRef<HTMLFieldSetElement>(null);
  const timeValidRef = useRef(true);
  const passwordName = useId() + '-compose-share-password';

  async function copyPassword() {
    if (!passwordInput) return;
    try {
      await navigator.clipboard.writeText(passwordInput);
      setCopiedPassword(true);
      setTimeout(() => setCopiedPassword(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !sharingEnabled) return;
    setFormError('');
    setCustomError('');
    setCustomInvalidField(undefined);

    if (preset === 'custom' && !timeValidRef.current) {
      focusCustomExpiryField(customFieldset.current, 'time');
      return;
    }

    const resolved = resolveExpiryISO(preset, customExpiry, dateTimePrefs.timezone);
    if (resolved.error) {
      setCustomError(resolved.error);
      setCustomInvalidField(resolved.invalidField);
      focusCustomExpiryField(customFieldset.current, resolved.invalidField);
      return;
    }

    const password = value(new FormData(event.currentTarget), passwordName);
    const snapshot = JSON.stringify({ item_id: item.id, label: label.trim(), preset, customExpiry, password });
    if (retryKey.current?.snapshot !== snapshot) {
      retryKey.current = { key: crypto.randomUUID(), snapshot, expiresAt: resolved.iso };
    }
    const body = {
      item_id: item.id,
      label: label.trim() || undefined,
      expires_at: retryKey.current.expiresAt,
      password: password || undefined,
    };

    setPending(true);
    try {
      const created = requireData(
        await apiClient.POST('/api/v1/shares', {
          params: { header: { 'Idempotency-Key': retryKey.current.key } },
          body,
        }),
      );
      void queryClient.invalidateQueries({ queryKey: ['shares', userID] });
      onCreated(created);
    } catch (reason) {
      setFormError(reason instanceof APIError ? reason.message : 'Could not create Share Link.');
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="compose-drive-share-form" method="post" onSubmit={(event) => void handleSubmit(event)} data-testid="compose-share-link-form">
      <div className="compose-drive-selected">
        <span className="compose-drive-selected-info">
          {item.kind === 'folder' ? <Folder size={16} aria-hidden="true" /> : <FileIcon size={16} aria-hidden="true" />}
          <bdi>{item.name}</bdi>
          {item.kind === 'file' && <span className="compose-drive-selected-size">{formatSize(item.size_bytes)}</span>}
        </span>
        <button type="button" className="text-button" disabled={pending} onClick={onChangeItem}>
          Change
        </button>
      </div>
      <p className="muted">
        {item.kind === 'folder'
          ? 'Creates a read-only Share Link so recipients can browse and download visible files in this folder.'
          : 'Creates a read-only Share Link so recipients can preview and download this file.'}
      </p>
      {!sharingEnabled && (
        <p className="share-paused-notice" role="status">
          Sharing is paused Instance-wide by an Admin. Existing links cannot be opened and new links cannot be created.
        </p>
      )}
      <div className="account-field">
        <label htmlFor={labelID}>Link name (optional)</label>
        <input
          id={labelID}
          name="label"
          maxLength={128}
          autoComplete="off"
          value={label}
          onChange={(event) => setLabel(event.currentTarget.value)}
          disabled={pending || !sharingEnabled}
          placeholder={item.name}
        />
      </div>
      <div className="account-field">
        <label htmlFor={presetID}>Expiration</label>
        {maxHours > 0 && <small id={`${presetID}-policy`}>Links expire within {shareLifetime(maxHours)}.</small>}
        <select
          id={presetID}
          name="expiration_preset"
          value={preset}
          disabled={pending || !sharingEnabled}
          aria-describedby={maxHours ? `${presetID}-policy` : undefined}
          onChange={(event) => {
            setPreset(event.currentTarget.value as ExpiryPreset);
            setCustomError('');
            setCustomInvalidField(undefined);
            timeValidRef.current = true;
          }}
        >
          <option value="never">{maxHours ? maximumLifetimeLabel(maxHours) : 'Never expires'}</option>
          <option value="1h">1 hour</option>
          <option value="24h">24 hours</option>
          <option value="7d">7 days</option>
          <option value="30d">30 days</option>
          <option value="custom">Custom date and time</option>
        </select>
      </div>
      {preset === 'custom' && (
        <ShareLinkCustomExpiryFields
          containerRef={customFieldset}
          value={customExpiry}
          timezone={dateTimePrefs.timezone}
          dateFormat={dateTimePrefs.dateFormat}
          timeFormat={dateTimePrefs.timeFormat}
          weekStart={dateTimePrefs.weekStart}
          disabled={pending || !sharingEnabled}
          error={customError}
          invalidField={customInvalidField}
          dateTestID="compose-share-expiry-date"
          timeTestID="compose-share-expiry-time"
          onTimeValidityChange={(valid) => {
            timeValidRef.current = valid;
            if (!valid && customError) {
              setCustomError('');
              setCustomInvalidField(undefined);
            }
          }}
          onChange={(next) => {
            setCustomExpiry(next);
            if (customError) {
              setCustomError('');
              setCustomInvalidField(undefined);
            }
          }}
        />
      )}
      {sharingEnabled && (
        <div className="compose-drive-password-tools">
          <SharePasswordInput
            name={passwordName}
            label="Password (optional)"
            required={false}
            password={passwordInput}
            setPassword={(next) => {
              setPasswordInput(next);
              setCopiedPassword(false);
            }}
            disabled={pending}
          />
          {passwordInput && (
            <button type="button" className="secondary-button" disabled={pending} onClick={() => void copyPassword()}>
              {copiedPassword ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedPassword ? 'Copied password' : 'Copy password'}
            </button>
          )}
        </div>
      )}
      {formError && <p className="drive-error" role="alert">{formError}</p>}
      <div className="account-actions">
        <button type="button" className="secondary-button" disabled={pending} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={pending || !sharingEnabled}>
          <Link2 size={15} aria-hidden="true" />
          {pending ? 'Creating…' : 'Insert Share Link'}
        </button>
      </div>
    </form>
  );
}
