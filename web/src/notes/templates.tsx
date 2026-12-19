import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { newIdempotencyKey } from '../api/idempotency';
import { Dialog } from '../components/ui/dialog';
import { ListEnd } from '../components/ui/list-end';
import { SettingName } from '../components/ui/switch-row';
import { useListing } from '../drive/listing';
import { createNoteRequest, isMarkdownFile, renderNoteTemplate, toMarkdownFilename, type NoteDocument } from './api';

function TemplateSelect({ userID, folderID, label, value, onChange, emptyLabel, disabled }: {
  userID: string; folderID: string; label: string; value: string;
  onChange: (id: string) => void; emptyLabel: string; disabled?: boolean;
}) {
  const id = useId();
  const query = useListing(userID, folderID, false);
  const items = query.data?.pages.flatMap((page) => (page.items ?? []).filter((item) => item.kind === 'file' && isMarkdownFile(item.name))) ?? [];
  const missingSelection = value && !items.some((item) => item.id === value);
  const list = disabled ? { ...query, isFetching: true } : query;
  return (
    <>
      <div className="account-field">
        <SettingName htmlFor={id}>{label}</SettingName>
        <select id={id} value={value} disabled={disabled || query.isPending} onChange={(event) => onChange(event.currentTarget.value)}>
          <option value="">{emptyLabel}</option>
          {missingSelection && <option value={value} disabled>{query.hasNextPage ? 'Selected template on another page' : 'Selected template unavailable'}</option>}
          {items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
      {query.isPending && <p role="status">Loading templates…</p>}
      {query.isSuccess && !items.length && !query.hasNextPage && <p className="muted">Add a Markdown file to this folder in Drive.</p>}
      {query.isError && !query.data && <p className="drive-error" role="alert">{query.error.message}</p>}
      {(query.hasNextPage || query.isFetchingNextPage || query.isFetchNextPageError) && (
        <ListEnd
          list={list}
          loading="Loading more templates…"
          error="Could not load more templates."
          compact
          className="notes-templates-list-end"
          testID="notes-templates-list-end"
        />
      )}
    </>
  );
}

type TemplateAction =
  | { kind: 'create'; parentID: string; onCreate: (note: NoteDocument) => void }
  | { kind: 'insert'; itemID: string; insert: (content: string) => void };

export function NoteTemplateDialog({ action, userID, folderID, close }: {
  action: TemplateAction; userID: string; folderID: string; close: () => void;
}) {
  const [templateID, setTemplateID] = useState('');
  const [title, setTitle] = useState('');
  const attempt = useRef<{ name: string; templateID: string; key: string }>(null);
  const apply = useMutation({
    mutationFn: async () => {
      if (action.kind === 'insert') {
        action.insert(await renderNoteTemplate(action.itemID, templateID));
      } else {
        const name = toMarkdownFilename(title);
        if (attempt.current?.name !== name || attempt.current.templateID !== templateID) {
          attempt.current = { name, templateID, key: newIdempotencyKey() };
        }
        action.onCreate(await createNoteRequest({ parentID: action.parentID, name, templateID, idempotencyKey: attempt.current.key }));
      }
    },
    onSuccess: close,
  });
  const creating = action.kind === 'create';
  return (
    <Dialog title={creating ? 'New from Template' : 'Insert Template'} testID="note-template-dialog" variant="account"
      dirty={apply.isPending ? true : undefined}
      close={() => { if (apply.isPending) return false; close(); }}>
      <form className="account-form" onSubmit={(event) => { event.preventDefault(); if (templateID && !apply.isPending) apply.mutate(); }}>
        {creating && <label className="account-field">Note title
          <input value={title} onChange={(event) => setTitle(event.currentTarget.value)} disabled={apply.isPending} autoComplete="off" />
        </label>}
        <TemplateSelect userID={userID} folderID={folderID} label="Template" value={templateID} onChange={setTemplateID}
          emptyLabel="Choose a template" disabled={apply.isPending} />
        {apply.error && <p className="drive-error" role="alert">{apply.error.message}</p>}
        <div className="account-actions">
          <button type="submit" className="primary-button" disabled={!templateID || apply.isPending}>{creating ? 'Create note' : 'Insert template'}</button>
          <button type="button" className="secondary-button" disabled={apply.isPending} onClick={close}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}
