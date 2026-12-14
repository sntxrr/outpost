import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
import { Dialog } from '../components/ui/dialog';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { ListStatus, useCursorList } from '../account/pagination';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { securityActivityKey } from './activity';

export const appPasswordsKey = (userID: string) => ['settings', 'app-passwords', userID];

/**
 * Creates an App Password in a dialog and shows it once. Settings ->
 * Calendar & contacts opens it from "Use on other devices".
 */
export function CreateAppPasswordDialog({ userID, close, finalFocus }: {
  userID: string; close: () => void; finalFocus?: RefObject<HTMLElement | null>;
}) {
  const queryClient = useQueryClient();
  const [secret, setSecret] = useState<{ label: string; password: string }>();
  const action = useAction();
  const stepUp = useStepUp();
  return (
    <Dialog title={secret ? 'App password created' : 'Create app password'} testID="create-app-password" variant="account"
      close={() => { if (!action.pending) close(); }} finalFocus={finalFocus}>
      {secret ? <div className="secret-result" data-testid="app-password-result">
        <p>Enter this as the password for {secret.label}. It is shown only once.</p>
        <CopyValue label="New App Password" value={secret.password} />
        <div className="calendar-event-actions">
          <button type="button" className="primary-button" onClick={close}>Done</button>
        </div>
      </div> : <form method="post" action="/api/v1/me/app-passwords" className="account-form" aria-label="Create App Password"
        onSubmit={submit((form) => {
          const access = value(form, 'access') === 'read_only' ? 'read_only' : 'read_write';
          const label = value(form, 'label').trim();
          void action.run(() => stepUp(async () => {
            const created = requireData(await apiClient.POST('/api/v1/me/app-passwords', { body: { label, access } }));
            setSecret({ label, password: created.password });
            await queryClient.invalidateQueries({ queryKey: appPasswordsKey(userID) });
            await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
          }));
        })}>
        <p className="muted">Each device gets its own password, so you can sign one out without the others.</p>
        <Field name="label" label="Device name" placeholder="e.g. Jane's iPhone" maxLength={128} required autoFocus />
        <SelectField label="Access" name="access">
          <option value="read_write">Read and write</option>
          <option value="read_only">Read only</option>
        </SelectField>
        <ActionError error={action.error} />
        <div className="calendar-event-actions">
          <button type="button" className="secondary-button" disabled={action.pending} onClick={close}>Cancel</button>
          <SubmitButton pending={action.pending}>Create</SubmitButton>
        </div>
      </form>}
    </Dialog>
  );
}

type AppPassword = components['schemas']['AppPasswordRepresentation'];

/** Settings -> Connected apps: the app passwords a User has, with create, rename and revoke. */
export function AppPasswords({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = appPasswordsKey(userID);
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/app-passwords', { signal, params: { query: { cursor } } })));
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
  };
  const [creating, setCreating] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);

  return (
    <section id="app-passwords" className="settings-group" aria-labelledby="app-passwords-title" data-testid="app-password-settings">
      <div className="settings-group-header">
        <h2 id="app-passwords-title">App passwords</h2>
        <button ref={createButton} type="button" className="secondary-button" onClick={() => setCreating(true)}>
          <Plus size={15} aria-hidden="true" />Create app password
        </button>
      </div>
      <p className="muted">Calendar and contacts apps sign in with one of these instead of your password. The server
        address is under <Link to="/settings/calendar-contacts" hash="dav-address">Calendar &amp; contacts</Link>.</p>
      <ul className="account-list">
        {list.items.map((password) => <AppPasswordRow key={password.id} password={password} refresh={refresh} />)}
      </ul>
      <ListStatus list={list} empty="No app passwords yet." testID="app-passwords-list-end" />
      {creating && <CreateAppPasswordDialog userID={userID} close={() => setCreating(false)} finalFocus={createButton} />}
    </section>
  );
}

function AppPasswordRow({ password, refresh }: { password: AppPassword; refresh: () => Promise<void> }) {
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const action = useAction();
  const endpoint = '/api/v1/me/app-passwords/{id}' as const;
  const path = { id: password.id };

  return (
    <li className="account-list-item" data-testid="app-password-row">
      <div className="account-row">
        <div>
          <strong>{password.label}</strong>
          <p className="muted">{password.access === 'read_only' ? 'Read only' : 'Read and write'}
            {' · '}Created <RelativeTime value={password.created_at} midSentence />
            {' · '}{password.last_used_at ? <>Last used <RelativeTime value={password.last_used_at} midSentence /></> : 'Never used'}</p>
        </div>
        <div className="account-actions">
          <button ref={renameButton} type="button" className="secondary-button" disabled={action.pending}
            aria-label={'Rename ' + password.label} onClick={() => { setRenaming(true); action.clearError(); }}>Rename</button>
          <ConfirmButton title={`Revoke ${password.label}?`} description={password.label + ' will lose access immediately.'}
            disabled={action.pending} confirm={() => void action.run(async () => {
              checkResponse(await apiClient.DELETE(endpoint, { params: { path } }));
              await refresh();
              showToast({ message: `Revoked ${password.label}` });
            })}>Revoke</ConfirmButton>
        </div>
      </div>
      {!renaming && <ActionError error={action.error} />}
      {renaming && <Dialog title="Rename app password" testID="rename-app-password" variant="account"
        close={() => { if (!action.pending) setRenaming(false); }} finalFocus={renameButton}>
        <form method="post" className="account-form" aria-label={'Rename ' + password.label}
          onSubmit={submit((form) => void action.run(async () => {
            checkResponse(await apiClient.PATCH(endpoint, { params: { path }, body: { label: value(form, 'label').trim() } }));
            await refresh();
            setRenaming(false);
          }))}>
          <Field label="Device name" name="label" defaultValue={password.label} maxLength={128} required autoFocus />
          <ActionError error={action.error} />
          <div className="calendar-event-actions">
            <button type="button" className="secondary-button" disabled={action.pending} onClick={() => setRenaming(false)}>Cancel</button>
            <SubmitButton pending={action.pending}>Save</SubmitButton>
          </div>
        </form>
      </Dialog>}
    </li>
  );
}
