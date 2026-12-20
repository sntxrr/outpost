import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { savePreferences } from './save-preferences';
import './settings.css';

/**
 * Synced privacy preference controlling optional external lookups and handoffs
 * (such as opening Calendar event locations in Maps). When the Instance Admin
 * disables `external_lookups.enabled`, the control clearly reflects the
 * Instance-wide ceiling and stays read-only.
 */
export function PrivacySettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const { data: capabilities } = useCapabilities(userID);
  const marks = useSavedMarks();
  const [draft, setDraft] = useState<boolean | undefined>(undefined);
  const mutationKey = ['settings', 'privacy', userID];

  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (enabled: boolean) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body: { external_lookups_enabled: enabled },
          params: { header: { 'If-Match': current.etag } },
        }),
        'Privacy preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => {
      marks.saved('external_lookups_enabled');
    },
    onError: () => {
      setDraft(undefined);
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) setDraft(undefined);
    },
  });

  const adminDisabled = capabilities?.features.external_lookups === false;
  const userEnabled = draft ?? prefs?.external_lookups_enabled ?? true;
  const checked = adminDisabled ? false : userEnabled;

  return (
    <section
      id="external-lookups"
      className="settings-group"
      aria-labelledby="privacy-title"
      data-testid="privacy-settings"
      data-admin-disabled={adminDisabled ? 'true' : undefined}
      data-settings-loading={!prefs ? 'true' : undefined}
    >
      <h2 id="privacy-title">Privacy</h2>
      {isError && <p role="alert">Could not load privacy preferences.</p>}
      <SwitchRow
        label="Allow optional external lookups"
        description="Allow optional external lookups and handoffs across your devices, such as opening Calendar event locations in Maps."
        note={adminDisabled ? 'Disabled by your Admin for this Instance.' : undefined}
        checked={checked}
        disabled={!prefs || adminDisabled}
        busy={change.isPending}
        saved={marks.count('external_lookups_enabled')}
        onChange={(next) => {
          setDraft(next);
          change.mutate(next);
        }}
      />
      {change.error && <p role="alert" className="inline-error">{change.error.message}</p>}
    </section>
  );
}
