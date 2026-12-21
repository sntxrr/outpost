import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { SavedMark, SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { apiClient } from '../api/client';
import { preferencesQuery, useCapabilities } from '../api/queries';
import type { components } from '../api/schema';
import {
  isWebPushSupported,
  pushDevicesQuery,
  pushDevicesQueryKey,
  pushSubscriptionsQueryKey,
  subscribeCurrentBrowser,
} from '../notifications/web-push';
import { PushDevicesSection } from './push-devices-section';
import { savePreferences } from './save-preferences';
import '../calendar/calendar.css';
import './notifications.css';

type PreferencesPatch = components['schemas']['PreferencePatch'];

export type NotificationCategory = 'calendar' | 'mail' | 'mail_followup' | 'tasks';

/**
 * Returns plain-English copy for each Workspace notification category switch,
 * covering browsers, phones, and tablets accurately for the Instance's active
 * Web Push and Mobile Push states.
 */
export function notificationCategoryDescription(
  category: NotificationCategory,
  { webPushEnabled, mobilePushEnabled }: { webPushEnabled: boolean; mobilePushEnabled: boolean },
): string {
  switch (category) {
    case 'calendar':
      if (webPushEnabled && mobilePushEnabled) {
        return 'Show calendar reminders on your signed-up browsers, phones, and tablets, even when Outpost isn’t open.';
      }
      if (webPushEnabled) {
        return 'Show calendar reminders on your signed-up browsers, even when Outpost isn’t open, and as local reminders on phones and tablets.';
      }
      if (mobilePushEnabled) {
        return 'Show calendar reminders on your signed-up phones and tablets even when Outpost isn’t open, and in browsers while an Outpost tab is open.';
      }
      return 'Show calendar reminders in browsers while an Outpost tab is open, and as local reminders on phones and tablets.';
    case 'mail':
      if (webPushEnabled && mobilePushEnabled) {
        return 'Show a notification on your signed-up browsers, phones, and tablets when new mail reaches All Inboxes, even when Outpost isn’t open.';
      }
      if (webPushEnabled) {
        return 'Show a notification on your signed-up browsers when new mail reaches All Inboxes. Phones and tablets require mobile push to be enabled by your administrator.';
      }
      if (mobilePushEnabled) {
        return 'Show a notification on your signed-up phones and tablets when new mail reaches All Inboxes, and in browsers while an Outpost tab is open.';
      }
      return 'Show a notification in browsers while an Outpost tab is open when new mail reaches All Inboxes. Phones and tablets require mobile push to be enabled by your administrator.';
    case 'mail_followup':
      if (webPushEnabled && mobilePushEnabled) {
        return 'Show a notification on your signed-up browsers, phones, and tablets when a Mail follow-up reminder becomes due, even when Outpost isn’t open.';
      }
      if (webPushEnabled) {
        return 'Show a notification on your signed-up browsers when a Mail follow-up reminder becomes due, and as local reminders on phones and tablets.';
      }
      if (mobilePushEnabled) {
        return 'Show a notification on your signed-up phones and tablets when a Mail follow-up reminder becomes due, and in browsers while an Outpost tab is open.';
      }
      return 'Show a notification in browsers while an Outpost tab is open when a Mail follow-up reminder becomes due, and as local reminders on phones and tablets.';
    case 'tasks':
      if (webPushEnabled && mobilePushEnabled) {
        return 'Show task reminders on your signed-up browsers, phones, and tablets, even when Outpost isn’t open.';
      }
      if (webPushEnabled) {
        return 'Show task reminders on your signed-up browsers, even when Outpost isn’t open, and as local reminders on phones and tablets.';
      }
      if (mobilePushEnabled) {
        return 'Show task reminders on your signed-up phones and tablets even when Outpost isn’t open, and in browsers while an Outpost tab is open.';
      }
      return 'Show task reminders in browsers while an Outpost tab is open, and as local reminders on phones and tablets.';
  }
}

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
 * The browser's permission for notifications, plus automatic Web Push sign-up
 * when Web Push is enabled on the Instance. It asks only when the User flips a
 * switch or clicks a button, never when the page loads.
 */
function useNotificationPermission(
  userID: string,
  webPushEnabled: boolean,
  mobilePushEnabled: boolean,
  hasMobileCoverage: boolean,
  currentBrowserSignedUp: boolean,
) {
  const queryClient = useQueryClient();
  const supported =
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof window.Notification?.requestPermission === 'function';
  const pushSupported = isWebPushSupported();
  const [permission, setPermission] = useState<NotificationPermission>(
    supported ? Notification.permission : 'default',
  );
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
      const result =
        Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
      setPermission(result);
      if (result !== 'granted') return false;
      if (webPushEnabled && pushSupported && !currentBrowserSignedUp) {
        try {
          await subscribeCurrentBrowser();
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: pushDevicesQueryKey(userID) }),
            queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) }),
          ]);
        } catch (err) {
          // Keep tab-open notifications working even if the push service is unreachable.
          setPushError(
            err instanceof Error
              ? err.message
              : 'Could not sign this browser up for background notifications.',
          );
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
  return {
    supported,
    pushSupported,
    webPushEnabled,
    mobilePushEnabled,
    hasMobileCoverage,
    currentBrowserSignedUp,
    permission,
    requesting,
    failed,
    pushError,
    request: requestAndSubscribe,
  };
}

export function NotificationSettings({ userID }: { userID: string }) {
  const { data: capabilities } = useCapabilities(userID);
  const pushDevices = useQuery(pushDevicesQuery(userID));
  const webPushEnabled =
    pushDevices.data?.web_push_enabled ?? (capabilities?.features.web_push !== false);
  const mobilePushEnabled =
    pushDevices.data?.mobile_push_enabled ?? capabilities?.features.mobile_push === true;
  const mobilePushRevoked = pushDevices.data?.mobile_push_revoked ?? false;
  const devices = pushDevices.data?.items ?? [];
  const hasMobileCoverage =
    mobilePushEnabled || devices.some((item) => item.kind === 'ios' || item.kind === 'android');
  const currentBrowserSignedUp = devices.some((item) => item.kind === 'browser' && item.current);
  const notifPermission = useNotificationPermission(
    userID,
    webPushEnabled,
    mobilePushEnabled,
    hasMobileCoverage,
    currentBrowserSignedUp,
  );
  const canSignUpCurrentBrowser =
    webPushEnabled &&
    notifPermission.pushSupported &&
    notifPermission.permission !== 'denied' &&
    !notifPermission.currentBrowserSignedUp;
  const showWebPushDisabledNotice =
    ((capabilities && !capabilities.features.web_push) ||
      pushDevices.data?.web_push_enabled === false) &&
    !webPushEnabled;

  return (
    <>
      {showWebPushDisabledNotice && (
        <p className="muted notification-push-off-note" role="status" data-testid="web-push-disabled-notice">
          {mobilePushEnabled
            ? 'Background browser notifications are turned off by your administrator. Browser notifications arrive only while an Outpost tab is open; mobile push notifications stay active on phones and tablets.'
            : 'Background browser notifications are turned off by your administrator. Browser notifications arrive only while an Outpost tab is open.'}
        </p>
      )}
      <BadgeSettings userID={userID} />
      <CalendarNotificationSettings userID={userID} notifPermission={notifPermission} />
      {capabilities?.features.mail && (
        <MailNotificationSettings userID={userID} notifPermission={notifPermission} />
      )}
      <TasksNotificationSettings userID={userID} notifPermission={notifPermission} />
      <PushDevicesSection
        userID={userID}
        webPushEnabled={webPushEnabled}
        mobilePushEnabled={mobilePushEnabled}
        mobilePushRevoked={mobilePushRevoked}
        canSignUpCurrentBrowser={canSignUpCurrentBrowser}
        signingUpCurrentBrowser={notifPermission.requesting}
        onSignUpCurrentBrowser={async () => {
          await notifPermission.request();
        }}
        devices={devices}
        isPending={pushDevices.isPending}
        error={pushDevices.error}
      />
    </>
  );
}

/**
 * A Workspace notification category switch. When mobile push is enabled or
 * mobile devices are signed up, the switch always reflects and saves the shared
 * Workspace preference even if this browser blocks or lacks notifications; on
 * browser-only setups it requires browser notification permission first.
 */
function DesktopNotificationSwitch({
  label,
  description,
  enabled,
  notifPermission,
  pending,
  saved,
  save,
}: {
  label: string;
  description: string;
  enabled: boolean;
  notifPermission: NotificationPermissionState;
  pending: boolean;
  saved: number;
  save: (on: boolean) => void;
}) {
  const {
    supported,
    pushSupported,
    webPushEnabled,
    hasMobileCoverage,
    currentBrowserSignedUp,
    permission,
    requesting,
    failed,
    pushError,
    request,
  } = notifPermission;
  const unavailable = !supported || failed;
  const blocked = !unavailable && permission === 'denied';
  const note = unavailable
    ? hasMobileCoverage
      ? 'This browser or connection can’t show desktop notifications; phones and tablets still follow this setting.'
      : 'This browser or connection can’t show desktop notifications.'
    : blocked
      ? hasMobileCoverage
        ? 'Blocked by the browser. To allow it here, set Notifications to Allow in the site settings next to the address bar. Phones and tablets still follow this setting.'
        : 'Blocked by the browser. To allow it, set Notifications to Allow in the site settings next to the address bar.'
      : enabled && permission !== 'granted'
        ? hasMobileCoverage
          ? 'On for your account (including phones and tablets), but this browser hasn’t allowed notifications yet.'
          : 'On for your account, but this browser hasn’t allowed it yet. Turn it on to allow it here.'
        : enabled && permission === 'granted' && webPushEnabled && pushSupported && !currentBrowserSignedUp
          ? 'On for your account while a tab is open, but this browser isn’t signed up for background notifications yet. Click “Sign up this browser” below.'
          : pushError ?? undefined;
  return (
    <SwitchRow
      label={label}
      description={description}
      note={note}
      checked={hasMobileCoverage ? enabled : enabled && permission === 'granted'}
      disabled={!hasMobileCoverage && (unavailable || blocked)}
      busy={requesting || pending}
      saved={saved}
      onChange={(on) => {
        if (!on) {
          save(false);
          return;
        }
        if (hasMobileCoverage) {
          if (unavailable || blocked) {
            save(true);
            return;
          }
          void request().finally(() => save(true));
          return;
        }
        void request().then((granted) => {
          if (granted) save(true);
        });
      }}
    />
  );
}

function CalendarNotificationSettings({
  userID,
  notifPermission,
}: {
  userID: string;
  notifPermission: NotificationPermissionState;
}) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  // Show a change while it saves, so the switch moves as soon as it is pressed.
  const [draft, setDraft] = useState<boolean | null>(null);
  return (
    <section
      id="calendar-reminders"
      className="settings-group notification-settings"
      aria-labelledby="calendar-notifications-title"
    >
      <h2 id="calendar-notifications-title">Calendar</h2>
      <p className="muted">Reminders always show inside Outpost while a tab is open.</p>
      {isError && <p role="alert">Could not load notification settings.</p>}
      {prefs && (
        <DesktopNotificationSwitch
          label="Desktop notifications"
          description={notificationCategoryDescription('calendar', notifPermission)}
          enabled={draft ?? prefs.calendar_desktop_notifications === true}
          notifPermission={notifPermission}
          pending={change.isPending}
          saved={marks.count('calendar_desktop_notifications')}
          save={(on) => {
            setDraft(on);
            change.mutate({ calendar_desktop_notifications: on }, { onSettled: () => setDraft(null) });
          }}
        />
      )}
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
    <section
      id="badge-settings"
      className="settings-group notification-settings"
      aria-labelledby="badge-settings-title"
      data-testid="badge-settings"
    >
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
          <p id={badgeHelp} className="muted">
            Applies to Mail and Tasks in the navigation rail, Mail Views and Follow-ups, and the Workbench button.
          </p>
        </fieldset>
      )}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

function MailNotificationSettings({
  userID,
  notifPermission,
}: {
  userID: string;
  notifPermission: NotificationPermissionState;
}) {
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
  const followUpDesktop =
    draft?.mail_followup_desktop_notifications ?? prefs?.mail_followup_desktop_notifications;
  return (
    <section
      id="mail-notifications"
      className="settings-group notification-settings mail-notification-settings"
      aria-labelledby="mail-notifications-title"
    >
      <h2 id="mail-notifications-title">Mail</h2>
      {prefs && (
        <>
          <DesktopNotificationSwitch
            label="New mail notifications"
            description={notificationCategoryDescription('mail', notifPermission)}
            enabled={desktop === true}
            notifPermission={notifPermission}
            pending={change.isPending}
            saved={marks.count('mail_desktop_notifications')}
            save={(on) => save({ mail_desktop_notifications: on })}
          />
          <div id="mail-followup-notifications" data-testid="mail-followup-notifications-setting">
            <DesktopNotificationSwitch
              label="Follow-up reminders"
              description={notificationCategoryDescription('mail_followup', notifPermission)}
              enabled={followUpDesktop === true}
              notifPermission={notifPermission}
              pending={change.isPending}
              saved={marks.count('mail_followup_desktop_notifications')}
              save={(on) => save({ mail_followup_desktop_notifications: on })}
            />
          </div>
          <SwitchRow
            label="Unread count in the tab title"
            description="The browser tab reads “(3) Mail | Outpost” while you have unread mail."
            checked={titleCount === true}
            busy={change.isPending}
            saved={marks.count('mail_tab_title_count')}
            onChange={(on) => save({ mail_tab_title_count: on })}
          />
        </>
      )}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

function TasksNotificationSettings({
  userID,
  notifPermission,
}: {
  userID: string;
  notifPermission: NotificationPermissionState;
}) {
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
    <section
      id="tasks-notifications"
      className="settings-group notification-settings"
      aria-labelledby="tasks-notifications-title"
    >
      <h2 id="tasks-notifications-title">Tasks</h2>
      <p className="muted">Task reminders always show inside Outpost while a tab is open.</p>
      {isError && <p role="alert">Could not load notification settings.</p>}
      {prefs && (
        <DesktopNotificationSwitch
          label="Task reminder notifications"
          description={notificationCategoryDescription('tasks', notifPermission)}
          enabled={desktop === true}
          notifPermission={notifPermission}
          pending={change.isPending}
          saved={marks.count('tasks_desktop_notifications')}
          save={(on) => save({ tasks_desktop_notifications: on })}
        />
      )}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}
