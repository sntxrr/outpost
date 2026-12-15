import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Crown } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import {
  mailViewDescription,
  mailViewsPrefixKey,
  useMailViews,
} from '../mail/views-api';
import { useMailVIPs } from '../mail/vips-api';
import { ManageVIPsDialog } from '../mail/vips-dialog';
import { savePreferences } from './save-preferences';

/**
 * Built-in Mail View visibility toggles (`mail_hidden_views`) in
 * User Settings -> Mail -> Mail views (`#mail-views`).
 */
export function MailViewsSettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const prefOptions = preferencesQuery(userID);
  const { data: prefs } = useQuery(prefOptions);
  const viewsQuery = useMailViews(userID, { includeHidden: true });
  const vipsQuery = useMailVIPs(userID);
  const [manageVIPsOpen, setManageVIPsOpen] = useState(false);
  const marks = useSavedMarks();
  const [draftHidden, setDraftHidden] = useState<string[] | null>(null);
  const draftHiddenRef = useRef<string[] | null>(null);
  const inFlightRef = useRef(0);

  const change = useMutation({
    scope: { id: `settings:mail-views:${userID}` },
    mutationFn: async ({ nextHidden }: { viewID: string; nextHidden: string[] }) => {
      const current = queryClient.getQueryData(prefOptions.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: { mail_hidden_views: nextHidden },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
    onSuccess: (_data, vars) => {
      marks.saved(vars.viewID);
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
  });

  const builtInViews = (viewsQuery.data ?? []).filter((view) => view.kind === 'builtin');
  const savedHidden = prefs?.mail_hidden_views ?? [];
  const effectiveHidden = draftHidden ?? savedHidden;
  const hiddenSet = new Set(effectiveHidden);

  function toggleBuiltInView(viewID: string, visible: boolean) {
    const current = queryClient.getQueryData(prefOptions.queryKey) ?? prefs;
    const base = draftHiddenRef.current ?? current?.mail_hidden_views ?? [];
    const next = visible
      ? base.filter((slug) => slug !== viewID)
      : base.includes(viewID)
        ? base
        : [...base, viewID];
    draftHiddenRef.current = next;
    setDraftHidden(next);
    inFlightRef.current += 1;
    change.mutate(
      { viewID, nextHidden: next },
      {
        onSettled: () => {
          inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          if (inFlightRef.current === 0) {
            draftHiddenRef.current = null;
            setDraftHidden(null);
          }
        },
      },
    );
  }

  return (
    <section
      id="mail-views"
      className="settings-group mail-settings-section mail-views-settings"
      aria-labelledby="mail-views-title"
      aria-busy={viewsQuery.isPending || undefined}
      data-settings-loading={viewsQuery.isPending ? 'true' : undefined}
      data-testid="mail-views-settings"
    >
      <h2 id="mail-views-title">Mail views</h2>
      <p className="muted settings-help">
        Choose which built-in Mail Views appear in Email&apos;s Views sidebar. Hiding a view keeps your mail and saved overrides intact.
      </p>

      {viewsQuery.isPending && <p role="status" className="muted">Loading mail views…</p>}
      {viewsQuery.isError && <p role="alert" className="inline-error">Could not load mail views.</p>}

      {builtInViews.length > 0 && (
        <div className="mail-views-toggles" data-testid="mail-views-toggles">
          {builtInViews.map((view) => {
            const visible = !hiddenSet.has(view.id);
            return (
              <div
                key={view.id}
                className="mail-views-toggle-row"
                data-testid={`mail-view-toggle-${view.id}`}
              >
                <SwitchRow
                  label={view.name}
                  description={mailViewDescription(view.id)}
                  checked={visible}
                  disabled={!prefs}
                  busy={change.isPending && change.variables?.viewID === view.id}
                  saved={marks.count(view.id)}
                  onChange={(nextVisible) => toggleBuiltInView(view.id, nextVisible)}
                />
              </div>
            );
          })}
        </div>
      )}

      {change.error && (
        <p role="alert" className="inline-error mt-1">
          {change.error.message}
        </p>
      )}

      <div id="mail-vips" className="mail-vips-setting-row" data-testid="mail-vips-setting">
        <div className="mail-vips-setting-copy">
          <span className="mail-vips-setting-title">VIP senders</span>
          <span className="muted mail-vips-setting-desc">
            {vipsQuery.isPending
              ? 'Loading VIP senders…'
              : (vipsQuery.data?.items.length ?? 0) === 0
                ? 'No VIP senders added yet.'
                : vipsQuery.data?.items.length === 1
                  ? '1 VIP sender'
                  : `${vipsQuery.data?.items.length ?? 0} VIP senders`}
          </span>
        </div>
        <button
          type="button"
          className="secondary-button mail-vips-settings-button"
          data-testid="settings-manage-vips-button"
          onClick={() => setManageVIPsOpen(true)}
        >
          <Crown size={14} strokeWidth={1.75} aria-hidden="true" />
          Manage VIPs
        </button>
      </div>

      {manageVIPsOpen && (
        <ManageVIPsDialog
          userID={userID}
          onClose={() => setManageVIPsOpen(false)}
        />
      )}
    </section>
  );
}
