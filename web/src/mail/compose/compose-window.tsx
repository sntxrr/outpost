import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Standalone } from '../../account/standalone';
import { preferencesQuery } from '../../api/queries';
import { APIError } from '../../api/result';
import { applyAppearance } from '../../appearance/use-appearance';
import { useMailAccounts } from '../accounts-query';
import { useMailIdentities } from '../identities';
import { ComposeSheet } from './compose-sheet';
import { getDraft } from './drafts';
import { seedFromDraft, type ComposeSession } from './store';
import './compose.css';

// A draft popped out of the docked sheet into its own browser window.
// Sending, closing or discarding closes the window.
export function ComposeWindow({ userID, draftID }: { userID: string; draftID: string }) {
  const [finished, setFinished] = useState(false);
  const [isNewSession] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return false;
    // Strip the flag after first read so reloads or reopened history entries
    // treat the draft as a reopened draft rather than a current-session new one.
    params.delete('new');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
    return true;
  });
  // Load accounts and identities in parallel with the draft so signature
  // matching is ready before a popped-out new draft can be closed.
  const accountsQuery = useMailAccounts(userID);
  const identitiesQuery = useMailIdentities(userID);
  const { data, error } = useQuery({
    queryKey: ['mail', 'drafts', draftID],
    queryFn: () => getDraft(draftID),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // Keep the pop-out window in sync with the user's saved Surface, theme and
  // mode even when opened directly without visiting the Workspace first.
  const { data: prefs } = useQuery(preferencesQuery(userID));
  useEffect(() => {
    if (prefs) applyAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs]);

  useEffect(() => {
    document.title = 'New message · Outpost';
  }, []);

  const session = useMemo<ComposeSession | null>(
    () => (data ? { key: 0, seed: seedFromDraft(data), placement: 'docked' } : null),
    [data],
  );

  if (finished) {
    return <Standalone title="This message is closed">You can close this window.</Standalone>;
  }
  if (error) {
    const gone = error instanceof APIError && error.status === 404;
    return <Standalone title={gone ? 'This draft is gone' : 'Could not open this draft'}>{gone ? 'It was sent or discarded.' : error.message}</Standalone>;
  }
  const waitingForIdentities = isNewSession && (accountsQuery.isPending || (accountsQuery.isSuccess && identitiesQuery.isPending));
  if (!session || waitingForIdentities) return <Standalone title="Opening draft…" loading />;

  return (
    <ComposeSheet userID={userID} session={session} mode="window" isNewSession={isNewSession}
      onDone={() => {
        setFinished(true);
        window.close();
      }} />
  );
}
