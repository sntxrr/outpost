import { Check, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { newIdempotencyKey } from '../api/idempotency';
import type { components } from '../api/schema';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { Sheet } from '../components/ui/sheet';
import { useIsPhone } from '../lib/phone';
import { PillarBar } from '../shell/pillar-frame';
import { addressFields, detailName } from './contact-card';
import {
  buildContactChanges,
  contactGrowingKinds,
  contactLabelChoices,
  createContactDraftFields,
  ensureBlankGrowingRows,
  isBlankGrowingRow,
  nextLabelForKind,
  shouldAutoSaveContactOnBack,
  validateContactDraft,
  type ContactDraftFields,
  type ContactDraftRow,
  type ContactDraftSession,
  type ContactDraftValidationError,
  type ContactNameField,
} from './contact-draft-store';
import { avatarLook } from './contact-list';
import { ContactPhotoEditor } from './contact-photo';

type Card = components['schemas']['ContactOutputBody'];
type Detail = components['schemas']['Detail'];
type Edit = components['schemas']['Edit'];
type Address = components['schemas']['Address'];
type Row = ContactDraftRow;
type NameField = ContactNameField;

const mainNames = [
  ['first_name', 'First name', 'given-name'],
  ['last_name', 'Last name', 'family-name'],
  ['organization', 'Company', 'organization'],
] as const;
const moreNames = [
  ['name_prefix', 'Name prefix', 'honorific-prefix'],
  ['middle_name', 'Middle name', 'additional-name'],
  ['name_suffix', 'Name suffix', 'honorific-suffix'],
  ['department', 'Department', 'off'],
] as const;

const inputTypes: Partial<Record<Detail['kind'], string>> = { EMAIL: 'email', TEL: 'tel', URL: 'url', 'X-SOCIALPROFILE': 'url' };
const autocomplete: Partial<Record<Detail['kind'], string>> = { EMAIL: 'email', TEL: 'tel', URL: 'url' };
// The rarer fields, behind "Add…".
const common: { kind: Detail['kind']; text: string }[] = [
  { kind: 'ADR', text: 'Add address' },
  { kind: 'BDAY', text: 'Add birthday' },
  { kind: 'URL', text: 'Add website' },
  { kind: 'NOTE', text: 'Add note' },
];
const rare: { kind: Detail['kind']; other?: boolean; text: string }[] = [
  { kind: 'NICKNAME', text: 'Nickname' },
  { kind: 'TITLE', text: 'Job title' },
  { kind: 'ANNIVERSARY', text: 'Anniversary' },
  { kind: 'ANNIVERSARY', other: true, text: 'Other important date' },
  { kind: 'IMPP', text: 'Instant messaging' },
  { kind: 'X-SOCIALPROFILE', text: 'Social profile' },
];

export function ContactForm({ card, etag, pending, saveDisabled = false, changed, photos, save, saveError, onClearSaveError, cancel, dismiss, onDirty, restoredDraft, onDraftChange, initial, extra, asSheet = false, history = true, barReplaced, detailRef, staleNotice }: {
  card?: Card; etag: string; pending: boolean; saveDisabled?: boolean; changed: boolean; photos: boolean;
  save: (body: Edit, key: string, ifMatch: string) => void;
  saveError?: Error | null;
  onClearSaveError?: () => void;
  cancel: () => void;
  /** Closes directly without asking (used on phone clean/untouched Back). */
  dismiss?: () => void;
  /** Tells the page whether leaving would lose edits. */
  onDirty: (dirty: boolean) => void;
  /** Restored in-session draft when returning to Contacts from another Pillar. */
  restoredDraft?: ContactDraftSession;
  /** Reports current field values and dirty state to the shell draft store. */
  onDraftChange?: (fields: ContactDraftFields, dirty: boolean) => void;
  /** Fills a new Contact's form, as from a mail sender. */
  initial?: { first_name?: string; last_name?: string; email?: string };
  /** Shown above the fields, such as where the Contact is saved. */
  extra?: ReactNode;
  /** Opens in a sheet on desktop too, as over Mail. */
  asSheet?: boolean;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
  barReplaced?: boolean;
  detailRef?: Ref<HTMLDivElement>;
  staleNotice?: ReactNode;
}) {
  const [ifMatch] = useState(() => restoredDraft ? restoredDraft.ifMatch : etag);
  const [original] = useState(() => restoredDraft ? restoredDraft.original : card);
  const [initialFields] = useState<ContactDraftFields>(() =>
    restoredDraft ? restoredDraft.fields : createContactDraftFields(card, initial));
  const nextKey = useRef(initialFields.nextKey);
  const newKey = () => nextKey.current++;
  // Rows whose label was typed or chosen, which keep it.
  const pickedLabels = useRef(new Set<number>(initialFields.pickedLabels));
  const [names, setNames] = useState<Record<NameField, string>>(() => initialFields.names);
  const [rows, setRows] = useState<Row[]>(() => initialFields.rows);
  const [photo, setPhoto] = useState<string | undefined>(() => initialFields.photo);
  const [userEdited, setUserEdited] = useState(false);
  const [validationError, setValidationError] = useState<ContactDraftValidationError | null>(null);
  const [focusKey, setFocusKey] = useState<number>();
  const lastAttempt = useRef<{ signature: string; key: string }>(undefined);
  const formRef = useRef<HTMLFormElement>(null);
  const firstNameRef = useRef<HTMLInputElement>(null);
  const body = useMemo(() => buildContactChanges(original, { names, rows, photo }), [original, names, rows, photo]);
  const dirty = Object.keys(body).length > 0;
  const autoSaveOnBack = shouldAutoSaveContactOnBack({
    dirty,
    userEdited,
    hasInitialSeed: Boolean(initial),
    restoredDirty: Boolean(restoredDraft?.dirty),
  });
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  useEffect(() => {
    onDraftChange?.(
      { names, rows, photo, pickedLabels: [...pickedLabels.current], nextKey: nextKey.current },
      dirty,
    );
  }, [names, rows, photo, dirty, onDraftChange]);

  function markEdited() {
    setUserEdited(true);
    setValidationError(null);
    onClearSaveError?.();
  }

  function focusInvalidField(error: ContactDraftValidationError) {
    requestAnimationFrame(() => {
      if (error.field === 'first_name') {
        firstNameRef.current?.focus();
        return;
      }
      formRef.current?.querySelector<HTMLElement>(`#contact-value-${error.field}`)?.focus();
    });
  }

  function attemptSave(): boolean {
    if (changed || pending || saveDisabled) return false;
    const invalid = validateContactDraft(original, { names, rows, photo });
    if (invalid) {
      setValidationError(invalid);
      focusInvalidField(invalid);
      return false;
    }
    setValidationError(null);
    const signature = JSON.stringify(body);
    if (lastAttempt.current?.signature !== signature) lastAttempt.current = { signature, key: newIdempotencyKey() };
    save(body, lastAttempt.current.key, ifMatch);
    return true;
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    attemptSave();
  }
  function update(key: number, patch: Partial<Row>) {
    markEdited();
    if (patch.label !== undefined) pickedLabels.current.add(key);
    setRows((all) => ensureBlankGrowingRows(all.map((row) => row.key === key ? { ...row, ...patch } : row), newKey, pickedLabels.current));
  }
  function add(kind: Detail['kind'], other?: boolean) {
    const key = newKey();
    const row: Row = { kind, line: -1, label: '', value: '', key, removed: false };
    if (other) row.other_date = true;
    setRows((all) => [...all, { ...row, label: nextLabelForKind(kind, all) }]);
    setFocusKey(key);
  }
  function saveShortcut(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
  const live = rows.filter((row) => !row.removed);
  const rest = live.filter((row) => !(contactGrowingKinds as readonly string[]).includes(row.kind));
  const name = [names.first_name, names.last_name].filter(Boolean).join(' ') || names.organization;
  const moreOpen = moreNames.some(([field]) => !!card?.[field] || !!names[field]);
  const hasBirthday = live.some((row) => row.kind === 'BDAY');
  const phone = useIsPhone();
  const sheet = phone || asSheet;
  const formID = useId();
  const errorID = useId();
  const title = card ? 'Edit contact' : 'New contact';
  const activeError = validationError?.message ?? (changed ? undefined : saveError?.message);
  const closeDirectly = dismiss ?? cancel;
  const showTopPhoneDiscard = phone && autoSaveOnBack && (Boolean(activeError) || changed || saveDisabled);
  const showBottomPhoneDiscard = phone && autoSaveOnBack && !showTopPhoneDiscard;

  function handleSheetClose(): boolean | void {
    if (!phone) {
      cancel();
      return;
    }
    if (pending) return false;
    if (!autoSaveOnBack) {
      closeDirectly();
      return;
    }
    if (changed || saveDisabled) return false;
    attemptSave();
    // Stay mounted and keep the phone Back entry armed until validation passes
    // and the async save completes (onSuccess unmounts and pops/replaces cleanly).
    return false;
  }

  const cancelButton = (
    <Tip side="bottom" label="Cancel">
      <button type="button" className="secondary-button" onClick={cancel}>
        <X size={16} strokeWidth={1.5} aria-hidden="true" />Cancel
      </button>
    </Tip>
  );
  const saveButton = (
    <Tip side="bottom" label="Save" shortcut="mod+Enter">
      <button type="submit" form={formID} className="primary-button" disabled={changed || pending || saveDisabled}>
        <Check size={16} strokeWidth={1.5} aria-hidden="true" />Save
      </button>
    </Tip>
  );

  const errorBanner = activeError ? (
    <div id={errorID} className="contact-edit-error" role="alert">
      <span>{activeError}</span>
      {showTopPhoneDiscard && (
        <button type="button" className="secondary-button" disabled={pending} onClick={cancel}>
          Discard changes
        </button>
      )}
    </div>
  ) : showTopPhoneDiscard ? (
    <div className="contact-edit-discard-row">
      <button type="button" className="secondary-button" disabled={pending} onClick={cancel}>
        Discard changes
      </button>
    </div>
  ) : null;

  const bottomDiscard = showBottomPhoneDiscard ? (
    <div className="contact-edit-discard-footer">
      <button type="button" className="secondary-button contact-edit-discard-button" disabled={pending} onClick={cancel}>
        Discard changes
      </button>
    </div>
  ) : null;

  const fields = (
    <fieldset className="contact-edit-body" disabled={pending || saveDisabled}>
      {extra}
      <div className="contact-edit-names">
        <ContactPhotoEditor src={photo ?? original?.photo_url} editable={photos}
          hasPhoto={photo === undefined ? !!original?.has_photo : !!photo}
          onChange={(nextPhoto) => { markEdited(); setPhoto(nextPhoto); }}
          {...avatarLook(original?.id ?? 'new', name)} />
        <div className="contact-edit-fields">
          {mainNames.map(([field, label, complete]) => (
            <NameInput key={field} field={field} label={label} complete={complete} value={names[field]}
              inputRef={field === 'first_name' ? firstNameRef : undefined}
              invalid={field === 'first_name' && validationError?.field === 'first_name'}
              describedBy={field === 'first_name' && validationError?.field === 'first_name' ? errorID : undefined}
              autoFocus={!card && field === 'first_name'}
              onChange={(value) => { markEdited(); setNames((all) => ({ ...all, [field]: value })); }} />
          ))}
          <details className="contact-edit-more" open={moreOpen}>
            <summary>More name fields</summary>
            {moreNames.map(([field, label, complete]) => (
              <NameInput key={field} field={field} label={label} complete={complete} value={names[field]}
                onChange={(value) => { markEdited(); setNames((all) => ({ ...all, [field]: value })); }} />
            ))}
          </details>
        </div>
      </div>
      {contactGrowingKinds.map((kind) => (
        <div key={kind} className="contact-edit-rows" role="group" aria-label={kind === 'EMAIL' ? 'Email addresses' : 'Phone numbers'}>
          <span className="contact-edit-group-name" aria-hidden="true">{kind === 'EMAIL' ? 'Email' : 'Phone'}</span>
          {live.filter((row) => row.kind === kind).map((row) => (
            <DetailRow key={row.key} row={row} focus={row.key === focusKey}
              invalid={validationError?.field === row.key}
              describedBy={validationError?.field === row.key ? errorID : undefined}
              update={update}
              remove={isBlankGrowingRow(row) ? undefined : () => removeRow(row)} />
          ))}
        </div>
      ))}
      {rest.length > 0 && <div className="contact-edit-rows">
        {rest.map((row) => (
          <DetailRow key={row.key} row={row} focus={row.key === focusKey}
            invalid={validationError?.field === row.key}
            describedBy={validationError?.field === row.key ? errorID : undefined}
            update={update} remove={() => removeRow(row)} />
        ))}
      </div>}
      <div className="contact-edit-add" role="group" aria-label="Add a field">
        {common.filter(({ kind }) => kind !== 'BDAY' || !hasBirthday).map(({ kind, text }) => (
          <button key={kind} type="button" className="contact-edit-add-button" onClick={() => add(kind)}>
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />{text}
          </button>
        ))}
        <Menu side="bottom" align="start" trigger={<MenuTrigger className="contact-edit-add-button">
          <Plus size={14} strokeWidth={1.75} aria-hidden="true" />More fields
        </MenuTrigger>}>
          {rare.map(({ kind, other, text }) => (
            <MenuItem key={text} className="menu-item" onClick={() => add(kind, other)}>{text}</MenuItem>
          ))}
        </Menu>
      </div>
    </fieldset>
  );

  if (sheet) {
    return (
      <Sheet
        title={title}
        testID="contact-form-sheet"
        phoneForm={phone ? 'page' : 'sheet'}
        history={history}
        close={handleSheetClose}
        leading={phone ? undefined : cancelButton}
        trailing={phone ? undefined : saveButton}
        primaryAction={phone ? saveButton : undefined}
      >
        <form ref={formRef} id={formID} className="contact-edit" aria-label={title} noValidate onSubmit={submit} onKeyDown={saveShortcut}>
          {staleNotice}
          {errorBanner}
          {fields}
          {bottomDiscard}
        </form>
      </Sheet>
    );
  }
  return (
    <form ref={formRef} id={formID} className="contact-edit-pane" aria-label={title} noValidate onSubmit={submit} onKeyDown={saveShortcut}>
      <PillarBar className="contacts-detail-bar contact-edit-head" replaced={barReplaced}>
        {cancelButton}
        <h2 className="contact-edit-title">{title}</h2>
        {saveButton}
      </PillarBar>
      <div className="contacts-detail-body" ref={detailRef}>
        {staleNotice}
        <div className="contact-edit">
          {errorBanner}
          {fields}
        </div>
      </div>
    </form>
  );

  function removeRow(row: Row) {
    markEdited();
    if (row.line < 0) setRows((all) => ensureBlankGrowingRows(all.filter((item) => item.key !== row.key), newKey, pickedLabels.current));
    else update(row.key, { removed: true });
  }
}

function NameInput({ field, label, complete, value, autoFocus, inputRef, invalid, describedBy, onChange }: {
  field: NameField; label: string; complete: string; value: string; autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>; invalid?: boolean; describedBy?: string; onChange: (value: string) => void;
}) {
  return (
    <div className="contact-edit-field">
      <label htmlFor={'contact-' + field}>{label}</label>
      <input ref={inputRef} id={'contact-' + field} name={field} autoComplete={complete} value={value} maxLength={512}
        aria-invalid={invalid || undefined} aria-describedby={describedBy}
        autoFocus={autoFocus} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

function DetailRow({ row, focus, invalid, describedBy, update, remove }: {
  row: Row; focus: boolean; invalid?: boolean; describedBy?: string; update: (key: number, patch: Partial<Row>) => void; remove?: () => void;
}) {
  const name = detailName(row);
  const choices = contactLabelChoices[row.kind];
  const listID = choices ? 'contact-labels-' + row.kind : undefined;
  const id = 'contact-value-' + row.key;
  return (
    <div className="contact-edit-row" data-kind={row.kind}>
      <label className="contact-edit-row-name" htmlFor={id}>{name}</label>
      <input className="contact-edit-label" aria-label={name + ' label'} placeholder="Label" value={row.label} maxLength={128}
        list={listID} onChange={(event) => update(row.key, { label: event.target.value })} />
      {listID && <datalist id={listID}>{choices!.map((choice) => <option key={choice} value={choice} />)}</datalist>}
      {row.kind === 'ADR' ? (
        <div className="contact-edit-address" id={id} role="group" aria-label={name}>
          {addressFields.map(([field, label]) => (
            <textarea key={field} aria-label={label} placeholder={label} value={row.address?.[field] ?? ''}
              rows={field === 'street' ? 2 : 1} maxLength={4000} data-field={field} autoFocus={focus && field === 'street'}
              onChange={(event) => {
                const address: Address = { ...row.address, [field]: event.target.value };
                update(row.key, { address });
              }} />
          ))}
        </div>
      ) : row.kind === 'NOTE' ? (
        <textarea id={id} value={row.value} maxLength={4000} rows={3} autoFocus={focus}
          aria-invalid={invalid || undefined} aria-describedby={describedBy}
          onChange={(event) => update(row.key, { value: event.target.value })} />
      ) : (
        <input id={id} type={inputTypes[row.kind] ?? 'text'} autoComplete={autocomplete[row.kind] ?? 'off'} value={row.value}
          maxLength={4000} autoFocus={focus}
          aria-invalid={invalid || undefined} aria-describedby={describedBy}
          placeholder={row.kind === 'BDAY' || row.kind === 'ANNIVERSARY' ? 'YYYY-MM-DD' : (contactGrowingKinds as readonly string[]).includes(row.kind) ? name : undefined}
          onChange={(event) => update(row.key, { value: event.target.value })} />
      )}
      {remove
        ? <IconButton icon={X} className="contact-edit-remove" label={'Remove ' + name.toLowerCase()} onClick={remove} />
        : <span className="contact-edit-remove" aria-hidden="true" />}
    </div>
  );
}
