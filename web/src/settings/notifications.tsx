import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { RelativeTime } from '../components/ui/relative-time';
import { SavedMark, SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { showToast } from '../components/ui/toast';
import { apiClient } from '../api/client';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { checkResponse } from '../api/result';
import type { components } from '../api/schema';
import {
  isWebPushSupported,
  pushSubscriptionsQuery,
  pushSubscriptionsQueryKey,
  subscribeCurrentBrowser,
  unsubscribeCurrentBrowser,
} from '../notifications/web-push';
import { savePreferences } from './save-preferences';
import '../calendar/calendar.css';
import './notifications.css';

type PreferencesPatch = components['schemas']['PreferencePatch'];

/** Saves one change to the User's preferences with the current ETag. */
function usePreferencePatch(userID: string, onSaved: (key: string) => void) {
  const client = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return useMutation({
    scope: { id: `settings:notifications:${userID}` },
    onSuccess: (_data, body) => onSaved(Object.keys(body)[0] ?? ''),
    mutationFn: async (body: PreferencesPatch) => {
      const current = client.getQueryData(preferencesQuery(userID).queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(client, userID, await apiClient.PATCH('/api/v1/me/preferences', {
        body, params: { header: { 'If-Match': current.etag } },
      }), 'Preferences changed in another session. Try again.');
    },
  });
}

type NotificationPermissionState = ReturnType<typeof useNotificationPermission>;

/**
 * The browser's permission for desktop notifications, plus automatic Web Push
 * sign-up when Web Push is enabled on the Instance. It asks only when the User
 * flips a switch or clicks a button, never when the page loads.
 */
function useNotificationPermission(userID: string, webPushEnabled: boolean, currentBrowserSignedUp: boolean) {
  const queryClient = useQueryClient();
  const supported = window.isSecureContext && typeof window.Notification?.requestPermission === 'function';
  const pushSupported = isWebPushSupported();
  const [permission, setPermission] = useState<NotificationPermission>(supported ? Notification.permission : 'default');
  const [requesting, setRequesting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  useEffect(() => {
    if (!supported) return;
    const refreshPermission = () => setPermission(Notification.permission);
    window.addEventListener('focus', refreshPermission);
    return () => window.removeEventListener('focus', refreshPermission);
  }, [supported]);

  async function requestAndSubscribe(): Promise<boolean> {
    setFailed(false);
    setPushError(null);
    setRequesting(true);
    try {
      const result = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      setPermission(result);
      if (result !== 'granted') return false;
      if (webPushEnabled && pushSupported && !currentBrowserSignedUp) {
        try {
          await subscribeCurrentBrowser();
          await queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) });
        } catch (err) {
          // Keep tab-open notifications working even if the push service is unreachable.
          setPushError(err instanceof Error ? err.message : 'Could not sign this browser up for background notifications.');
        }
      }
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      setRequesting(false);
    }
  }
  return { supported, pushSupported, webPushEnabled, currentBrowserSignedUp, permission, requesting, failed, pushError, request: requestAndSubscribe };
}

export function NotificationSettings({ userID }: { userID: string }) {
  const { data: capabilities } = useCapabilities(userID);
  const webPushEnabled = capabilities?.features.web_push !== false;
  const subscriptions = useQuery(pushSubscriptionsQuery(userID));
  const currentBrowserSignedUp = Boolean(subscriptions.data?.items?.some((item) => item.current));
  const notifPermission = useNotificationPermission(userID, webPushEnabled, currentBrowserSignedUp);
  return (
    <>
      {capabilities && !capabilities.features.web_push && (
        <p className="muted notification-push-off-note" role="status" data-testid="web-push-disabled-notice">
          Background desktop notifications are turned off by your administrator. Desktop notifications arrive only while an Outpost tab is open.
        </p>
      )}
      <BadgeSettings userID={userID} />
      <CalendarNotificationSettings userID={userID} notifPermission={notifPermission} />
      {capabilities?.features.mail && <MailNotificationSettings userID={userID} notifPermission={notifPermission} />}
      <TasksNotificationSettings userID={userID} notifPermission={notifPermission} />
      <PushBrowsersSection
        userID={userID}
        webPushEnabled={capabilities ? capabilities.features.web_push : true}
        notifPermission={notifPermission}
        items={subscriptions.data?.items ?? []}
        isPending={subscriptions.isPending}
        error={subscriptions.error}
      />
    </>
  );
}

/**
 * A desktop-notification switch. It is on only when the setting is on and the
 * browser allows it; turning it on asks the browser first and signs this
 * browser up for Web Push when enabled. When the browser blocks notifications
 * the switch is off and says how to allow them.
 */
function DesktopNotificationSwitch({ label, description, enabled, notifPermission, pending, saved, save }: {
  label: string; description: string; enabled: boolean; notifPermission: NotificationPermissionState;
  pending: boolean; saved: number; save: (on: boolean) => void;
}) {
  const { supported, pushSupported, webPushEnabled, currentBrowserSignedUp, permission, requesting, failed, pushError, request } = notifPermission;
  const unavailable = !supported || failed;
  const blocked = !unavailable && permission === 'denied';
  const note = unavailable ? 'This browser or connection can’t show desktop notifications.'
    : blocked ? 'Blocked by the browser. To allow it, set Notifications to Allow in the site settings next to the address bar.'
    : enabled && permission !== 'granted' ? 'On for your account, but this browser hasn’t allowed it yet. Turn it on to allow it here.'
    : enabled && permission === 'granted' && webPushEnabled && pushSupported && !currentBrowserSignedUp
      ? 'On for your account while a tab is open, but this browser isn’t signed up for background notifications yet. Click “Sign up this browser” below.'
    : pushError ?? undefined;
  return (
    <SwitchRow label={label} description={description} note={note}
      checked={enabled && permission === 'granted'} disabled={unavailable || blocked} busy={requesting || pending} saved={saved}
      onChange={(on) => {
        if (!on) save(false);
        else void request().then((granted) => { if (granted) save(true); });
      }} />
  );
}

function CalendarNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  // Show a change while it saves, so the switch moves as soon as it is pressed.
  const [draft, setDraft] = useState<boolean | null>(null);
  return (
    <section id="calendar-reminders" className="settings-group notification-settings" aria-labelledby="calendar-notifications-title">
      <h2 id="calendar-notifications-title">Calendar</h2>
      <p className="muted">Reminders always show inside Outpost while a tab is open.</p>
      {isError && <p role="alert">Could not load notification settings.</p>}
      {prefs && <DesktopNotificationSwitch label="Desktop notifications"
        description={notifPermission.webPushEnabled
          ? 'Show reminders on your desktop, even when no Outpost tab is open.'
          : 'Also show reminders on your desktop while an Outpost tab is open.'}
        enabled={draft ?? prefs.calendar_desktop_notifications === true}
        notifPermission={notifPermission} pending={change.isPending} saved={marks.count('calendar_desktop_notifications')}
        save={(on) => {
          setDraft(on);
          change.mutate({ calendar_desktop_notifications: on }, { onSettled: () => setDraft(null) });
        }} />}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

type BadgeMode = components['schemas']['Preferences']['badge_mode'];

const badgeChoices: { value: BadgeMode; label: string }[] = [
  { value: 'dot', label: 'Dot' },
  { value: 'count', label: 'Count' },
  { value: 'off', label: 'Off' },
];

function BadgeSettings({ userID }: { userID: string }) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  const badgeHelp = useId();
  // Show a change while it saves, so the control moves as soon as it is pressed.
  const [draft, setDraft] = useState<BadgeMode | null>(null);
  const badgeMode = draft ?? prefs?.badge_mode ?? 'dot';
  return (
    <section id="badge-settings" className="settings-group notification-settings" aria-labelledby="badge-settings-title" data-testid="badge-settings">
      <h2 id="badge-settings-title">Badges</h2>
      {isError && <p role="alert">Could not load badge settings.</p>}
      {prefs && (
        <fieldset className="badge-style-choices" disabled={change.isPending} aria-describedby={badgeHelp}>
          <legend>Badge style</legend>
          {/* Beside the legend, not in it, so the group's name stays the same. */}
          <SavedMark count={marks.count('badge_mode')} />
          <div className="badge-style-options">
            {badgeChoices.map((choice) => (
              <label key={choice.value} className="badge-style-choice">
                <input
                  type="radio"
                  name="badge_mode"
                  value={choice.value}
                  checked={badgeMode === choice.value}
                  onChange={() => {
                    setDraft(choice.value);
                    change.mutate({ badge_mode: choice.value }, { onSettled: () => setDraft(null) });
                  }}
                />
                <span>{choice.label}</span>
              </label>
            ))}
          </div>
          <p id={badgeHelp} className="muted">Applies to Mail and Tasks in the navigation rail, Mail Views and Follow-ups, and the Workbench button.</p>
        </fieldset>
      )}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

function MailNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  // Show a change while it saves, so the control moves as soon as it is pressed.
  const [draft, setDraft] = useState<PreferencesPatch | null>(null);
  const save = (body: PreferencesPatch) => {
    setDraft(body);
    change.mutate(body, { onSettled: () => setDraft(null) });
  };
  const titleCount = draft?.mail_tab_title_count ?? prefs?.mail_tab_title_count;
  const desktop = draft?.mail_desktop_notifications ?? prefs?.mail_desktop_notifications;
  const followUpDesktop = draft?.mail_followup_desktop_notifications ?? prefs?.mail_followup_desktop_notifications;
  return (
    <section id="mail-notifications" className="settings-group notification-settings mail-notification-settings" aria-labelledby="mail-notifications-title">
      <h2 id="mail-notifications-title">Mail</h2>
      {prefs && <>
        <DesktopNotificationSwitch label="New mail notifications"
          description={notifPermission.webPushEnabled
            ? 'Show a desktop notification when new mail reaches All Inboxes, even when no Outpost tab is open.'
            : 'Show a desktop notification when new mail reaches All Inboxes while an Outpost tab is open.'}
          enabled={desktop === true} notifPermission={notifPermission} pending={change.isPending}
          saved={marks.count('mail_desktop_notifications')}
          save={(on) => save({ mail_desktop_notifications: on })} />
        <div id="mail-followup-notifications" data-testid="mail-followup-notifications-setting">
          <DesktopNotificationSwitch label="Follow-up reminders"
            description={notifPermission.webPushEnabled
              ? 'Show a desktop notification when a Mail follow-up reminder becomes due, even when no Outpost tab is open.'
              : 'Show a desktop notification when a Mail follow-up reminder becomes due while an Outpost tab is open.'}
            enabled={followUpDesktop === true} notifPermission={notifPermission} pending={change.isPending}
            saved={marks.count('mail_followup_desktop_notifications')}
            save={(on) => save({ mail_followup_desktop_notifications: on })} />
        </div>
        <SwitchRow label="Unread count in the tab title"
          description="The browser tab reads “(3) Mail | Outpost” while you have unread mail."
          checked={titleCount === true} busy={change.isPending} saved={marks.count('mail_tab_title_count')}
          onChange={(on) => save({ mail_tab_title_count: on })} />
      </>}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

function TasksNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  // Show a change while it saves, so the control moves as soon as it is pressed.
  const [draft, setDraft] = useState<PreferencesPatch | null>(null);
  const save = (body: PreferencesPatch) => {
    setDraft(body);
    change.mutate(body, { onSettled: () => setDraft(null) });
  };
  const desktop = draft?.tasks_desktop_notifications ?? prefs?.tasks_desktop_notifications;
  return (
    <section id="tasks-notifications" className="settings-group notification-settings" aria-labelledby="tasks-notifications-title">
      <h2 id="tasks-notifications-title">Tasks</h2>
      <p className="muted">Task reminders always show inside Outpost while a tab is open.</p>
      {isError && <p role="alert">Could not load notification settings.</p>}
      {prefs && (
        <DesktopNotificationSwitch label="Task reminder notifications"
          description={notifPermission.webPushEnabled
            ? 'Show task reminders on your desktop, even when no Outpost tab is open.'
            : 'Show task reminders on your desktop while an Outpost tab is open.'}
          enabled={desktop === true} notifPermission={notifPermission} pending={change.isPending}
          saved={marks.count('tasks_desktop_notifications')}
          save={(on) => save({ tasks_desktop_notifications: on })} />
      )}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

function PushBrowsersSection({ userID, webPushEnabled, notifPermission, items, isPending, error }: {
  userID: string;
  webPushEnabled: boolean;
  notifPermission: NotificationPermissionState;
  items: components['schemas']['Subscription'][];
  isPending: boolean;
  error: Error | null;
}) {
  const queryClient = useQueryClient();
  const action = useAction();
  const sorted = [...items].sort((a, b) => Number(b.current) - Number(a.current));
  const canSignUpHere = webPushEnabled && notifPermission.pushSupported && notifPermission.permission !== 'denied' && !notifPermission.currentBrowserSignedUp;

  const removeBrowser = (sub: components['schemas']['Subscription']) => void action.run(async () => {
    checkResponse(await apiClient.DELETE('/api/v1/push/subscriptions/{id}', {
      params: { path: { id: sub.id } },
    }));
    if (sub.current) {
      await unsubscribeCurrentBrowser().catch(() => undefined);
    }
    await queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) });
    showToast({ message: 'Browser removed' });
  });

  const signUpHere = () => void action.run(async () => {
    const granted = await notifPermission.request();
    if (granted) {
      await queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) });
    }
  });

  if (!webPushEnabled && sorted.length === 0) return null;

  return (
    <section id="push-browsers" className="settings-group notification-settings" aria-labelledby="push-browsers-title" data-testid="push-browsers-section">
      <div className="settings-group-header">
        <h2 id="push-browsers-title">Browsers signed up for notifications</h2>
        {canSignUpHere && (
          <button type="button" className="secondary-button" disabled={action.pending || notifPermission.requesting} onClick={signUpHere}>
            Sign up this browser
          </button>
        )}
      </div>
      <p className="muted">
        {webPushEnabled
          ? 'These browsers receive desktop notifications even with every Outpost tab closed. Signing out removes a browser automatically.'
          : 'Background notifications are turned off by your administrator. You can still remove browsers below.'}
      </p>
      {error && <p role="alert">Could not load signed-up browsers.</p>}
      <ActionError error={action.error} />
      {!isPending && sorted.length === 0 && (
        <p className="muted" data-testid="push-browsers-empty">No browsers are signed up yet. Turn on a desktop notification switch above to sign this browser up.</p>
      )}
      {sorted.length > 0 && (
        <ul className="account-list" data-testid="push-browsers-list">
          {sorted.map((sub) => (
            <li key={sub.id} className="account-row" data-testid="push-browser-row" data-current={sub.current || undefined}>
              <div>
                <strong>{sub.device_label}</strong>
                {sub.current && <span className="push-browser-current">This browser</span>}
                <p className="muted">
                  Added <RelativeTime value={sub.created_at} />
                  {sub.last_used_at && <> · Last push <RelativeTime value={sub.last_used_at} /></>}
                </p>
              </div>
              <button
                type="button"
                className="secondary-button"
                disabled={action.pending}
                aria-label={`Remove ${sub.device_label}`}
                onClick={() => removeBrowser(sub)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
