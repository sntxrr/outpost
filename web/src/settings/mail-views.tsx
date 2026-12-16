import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Crown, RotateCcw } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import {
  mailViewDescription,
  mailViewsPrefixKey,
  useMailViews,
  useResetPurchasesLearning,
} from '../mail/views-api';
import { useMailVIPs } from '../mail/vips-api';
import { ManageVIPsDialog } from '../mail/vips-dialog';
import { savePreferences } from './save-preferences';

/**
 * Built-in Mail View visibility toggles (`mail_hidden_views`), Manage VIPs,
 * and Purchases settings (`#mail-purchases-shipping`, `#mail-purchases-reset`)
 * in User Settings -> Mail -> Mail views (`#mail-views`).
 */
export function MailViewsSettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const prefOptions = preferencesQuery(userID);
  const { data: prefs } = useQuery(prefOptions);
  const viewsQuery = useMailViews(userID, { includeHidden: true });
  const vipsQuery = useMailVIPs(userID);
  const resetPurchasesLearning = useResetPurchasesLearning(userID);
  const [manageVIPsOpen, setManageVIPsOpen] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetNotice, setResetNotice] = useState<string | null>(null);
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

  const shippingToggle = useMutation({
    scope: { id: `settings:mail-views:${userID}` },
    mutationFn: async (includeShipping: boolean) => {
      const current = queryClient.getQueryData(prefOptions.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: { mail_purchases_include_shipping: includeShipping },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => {
      marks.saved('mail_purchases_include_shipping');
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
  });

  const builtInViews = (viewsQuery.data ?? []).filter((view) => view.kind === 'builtin');
  const savedHidden = prefs?.mail_hidden_views ?? [];
  const effectiveHidden = draftHidden ?? savedHidden;
  const hiddenSet = new Set(effectiveHidden);
  const includeShipping = prefs?.mail_purchases_include_shipping ?? true;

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

      <div
        id="mail-purchases-shipping"
        className="mail-purchases-setting-row"
        data-testid="mail-purchases-shipping-setting"
      >
        <SwitchRow
          label="Include shipping & delivery updates in Purchases"
          description="Show shipping and delivery updates in Purchases. When off, pure shipping updates route to Notifications."
          checked={includeShipping}
          disabled={!prefs}
          busy={shippingToggle.isPending}
          saved={marks.count('mail_purchases_include_shipping')}
          onChange={(next) => shippingToggle.mutate(next)}
        />
      </div>

      {shippingToggle.error && (
        <p role="alert" className="inline-error mt-1">
          {shippingToggle.error.message}
        </p>
      )}

      <div
        id="mail-purchases-reset"
        className="mail-views-action-row"
        data-testid="mail-purchases-reset-setting"
      >
        <div className="mail-views-action-copy">
          <span className="mail-views-action-title">Purchases learning</span>
          <span className="muted mail-views-action-desc">
            Clear sender corrections learned from moving mail in or out of Purchases. Individual manual overrides stay intact.
          </span>
          {resetNotice && (
            <span role="status" className="muted mail-views-action-desc" data-testid="mail-purchases-reset-status">
              {resetNotice}
            </span>
          )}
        </div>
        <button
          type="button"
          className="secondary-button mail-views-action-button"
          data-testid="settings-reset-purchases-learning-button"
          disabled={resetPurchasesLearning.isPending}
          onClick={() => {
            setResetNotice(null);
            setConfirmResetOpen(true);
          }}
        >
          <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
          Reset Purchases learning
        </button>
      </div>

      {confirmResetOpen && (
        <ConfirmDialog
          title="Reset Purchases learning?"
          message="This clears learned sender preferences for Purchases and re-evaluates automatic Purchases sorting. Messages you manually added or removed keep their individual overrides."
          confirmLabel="Reset learning"
          testID="reset-purchases-learning-dialog"
          pending={resetPurchasesLearning.isPending}
          error={resetPurchasesLearning.error instanceof Error ? resetPurchasesLearning.error.message : undefined}
          onConfirm={async () => {
            await resetPurchasesLearning.mutateAsync();
            setResetNotice('Purchases learning reset.');
            marks.saved('mail_purchases_reset');
          }}
          close={() => setConfirmResetOpen(false)}
        />
      )}
    </section>
  );
}
