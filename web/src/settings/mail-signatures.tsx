import { PenLine, Plus } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { ActionError, Field, submit, SubmitButton, value } from '../account/controls';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { EmptyState } from '../components/ui/empty-state';
import { showToast } from '../components/ui/toast';
import {
  type MailSignature,
  useCreateMailSignature,
  useDeleteMailSignature,
  useMailSignatures,
  useUpdateMailSignature,
} from '../mail/api';
import { SignatureEditor } from '../mail/compose/signature-editor';
import '../mail/compose/compose.css';
import './mail-signatures.css';

/** Workspace-wide named email signature library in User Settings → Mail. */
export function MailSignatures({ userID }: { userID: string }) {
  const signaturesQuery = useMailSignatures(userID);
  const deleteMutation = useDeleteMailSignature(userID);
  // Signature ID being edited, 'new' while creating one, or null.
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [deleting, setDeleting] = useState<MailSignature | null>(null);

  const signatures = signaturesQuery.data ?? [];
  const activeEditing =
    editing && editing !== 'new' && signaturesQuery.isSuccess && !signatures.some((s) => s.id === editing)
      ? null
      : editing;

  return (
    <section
      id="mail-signatures"
      className="settings-group mail-settings-section mail-signatures"
      aria-labelledby="mail-signatures-title"
      data-testid="mail-signatures"
    >
      <div className="settings-group-header">
        <h2 id="mail-signatures-title">Signatures</h2>
        {signatures.length > 0 && activeEditing === null && (
          <button
            type="button"
            className="secondary-button"
            data-testid="mail-signature-new"
            onClick={() => setEditing('new')}
          >
            <Plus size={15} aria-hidden="true" />New signature
          </button>
        )}
      </div>

      <p className="muted settings-help">
        Create named signatures to reuse across your mail accounts and sending addresses.
      </p>

      {signaturesQuery.isPending && <p role="status">Loading signatures…</p>}
      {signaturesQuery.isError && (
        <p role="alert" className="inline-error">Could not load signatures.</p>
      )}

      {signaturesQuery.isSuccess && signatures.length === 0 && activeEditing !== 'new' && (
        <EmptyState
          icon={PenLine}
          message="No signatures yet"
          testID="mail-signatures-empty"
          detail="Create a named signature to reuse across your mail accounts and addresses."
          action={
            <button
              type="button"
              className="primary-button"
              data-testid="mail-signature-new"
              onClick={() => setEditing('new')}
            >
              <Plus size={15} aria-hidden="true" />New signature
            </button>
          }
        />
      )}

      {signatures.length > 0 && (
        <ul className="mail-signatures-list" aria-label="Mail signatures">
          {signatures.map((signature) => (
            <li
              key={signature.id}
              className="mail-signature-item"
              data-testid="mail-signature-item"
            >
              {activeEditing === signature.id ? (
                <SignatureForm
                  key={signature.id}
                  userID={userID}
                  signature={signature}
                  onCancel={() => setEditing(null)}
                  onSaved={(saved) => {
                    setEditing(null);
                    showToast({ message: `Saved signature "${saved.name}"` });
                  }}
                />
              ) : (
                <SignatureRow
                  signature={signature}
                  disabled={activeEditing !== null}
                  onEdit={() => setEditing(signature.id)}
                  onDelete={() => {
                    deleteMutation.reset();
                    setDeleting(signature);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {activeEditing === 'new' && (
        <div className="mail-signature-item" data-testid="mail-signature-create-card">
          <SignatureForm
            key="new"
            userID={userID}
            onCancel={() => setEditing(null)}
            onSaved={(created) => {
              setEditing(null);
              showToast({ message: `Created signature "${created.name}"` });
            }}
          />
        </div>
      )}

      {deleting && (
        <ConfirmDialog
          title={`Delete "${deleting.name}" permanently?`}
          message="Any mail address using this signature will stop adding it automatically."
          confirmLabel="Delete signature permanently"
          destructive
          pending={deleteMutation.isPending}
          error={deleteMutation.error?.message}
          close={() => {
            deleteMutation.reset();
            setDeleting(null);
          }}
          onConfirm={() => {
            const target = deleting;
            deleteMutation.mutate(target, {
              onSuccess: () => {
                setDeleting(null);
                showToast({ message: `Deleted signature "${target.name}"` });
              },
            });
          }}
        />
      )}
    </section>
  );
}

function SignatureRow({
  signature,
  disabled,
  onEdit,
  onDelete,
}: {
  signature: MailSignature;
  disabled: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="mail-signature-row">
      <div className="mail-signature-summary">
        <strong>{signature.name}</strong>
        <span className="mail-signature-preview">
          {signature.body_text || 'Empty signature'}
        </span>
      </div>
      <div className="mail-signature-row-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={disabled}
          onClick={onEdit}
          aria-label={`Edit ${signature.name}`}
        >
          Edit
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={disabled}
          onClick={onDelete}
          aria-label={`Delete ${signature.name} permanently`}
        >
          Delete permanently
        </button>
      </div>
    </div>
  );
}

function SignatureForm({
  userID,
  signature,
  onCancel,
  onSaved,
}: {
  userID: string;
  signature?: MailSignature;
  onCancel: () => void;
  onSaved: (saved: MailSignature) => void;
}) {
  const formID = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const createMutation = useCreateMailSignature(userID);
  const updateMutation = useUpdateMailSignature(userID);
  // Pin the ETag the form opened with so a background refetch can't silently
  // overwrite a newer save from another tab.
  const [initialETag] = useState(signature?.etag ?? '');
  const [bodyHTML, setBodyHTML] = useState(signature?.body_html ?? '');
  const [validationError, setValidationError] = useState<Error | null>(null);

  const pending = createMutation.isPending || updateMutation.isPending;
  const serverError = createMutation.error ?? updateMutation.error;
  const displayError = validationError ?? (serverError instanceof Error ? serverError : null);

  const handleSubmit = submit((data) => {
    if (pending) return;
    const trimmedName = value(data, 'name').trim();
    if (!trimmedName) {
      setValidationError(new Error('Enter a name for the signature.'));
      nameRef.current?.focus();
      return;
    }
    setValidationError(null);
    if (signature) {
      updateMutation.mutate(
        { id: signature.id, etag: initialETag, patch: { name: trimmedName, body_html: bodyHTML } },
        { onSuccess: onSaved },
      );
    } else {
      createMutation.mutate(
        { name: trimmedName, body_html: bodyHTML },
        { onSuccess: onSaved },
      );
    }
  });

  return (
    <form
      className="mail-signature-form"
      aria-labelledby={`${formID}-title`}
      data-testid="mail-signature-form"
      noValidate
      onSubmit={handleSubmit}
    >
      <h3 id={`${formID}-title`} className="mail-signature-form-title">
        {signature ? `Edit ${signature.name}` : 'New signature'}
      </h3>
      <Field
        ref={nameRef}
        label="Name"
        name="name"
        autoComplete="off"
        maxLength={100}
        required
        autoFocus
        defaultValue={signature?.name ?? ''}
        placeholder="e.g. Work, Personal, Support"
        aria-invalid={validationError ? 'true' : undefined}
        onChange={() => {
          if (validationError) setValidationError(null);
        }}
      />
      <div className="account-field">
        <span id={`${formID}-body`} className="mail-signature-label">Signature</span>
        <SignatureEditor
          initialHTML={bodyHTML}
          onChange={setBodyHTML}
          labelledBy={`${formID}-body`}
        />
      </div>
      <div className="mail-signature-actions">
        <SubmitButton pending={pending}>
          {signature ? 'Save changes' : 'Create signature'}
        </SubmitButton>
        <button type="button" className="secondary-button" disabled={pending} onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ActionError error={displayError} />
    </form>
  );
}
