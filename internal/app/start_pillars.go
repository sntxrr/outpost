package app

import (
	"context"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/pushcoord"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

// startWebPush initializes the Web Push service, registers its delivery job,
// and ensures the Instance VAPID key exists. Must run before startPushCoord.
func (i *Instance) startWebPush(
	ctx context.Context,
	store *db.Store,
	cryptoSvc *crypto.Service,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
) (*webpush.Service, error) {
	webpushSvc, err := webpush.NewService(webpush.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Config:            i.Config,
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "webpush"),
		ProviderNetwork:   i.opts.ProviderNetwork,
		OnWorkspaceChange: syncSvc.NotifyChange,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init web push service: %w", err)
	}
	if err := webpushSvc.RegisterJobs(jobsMgr); err != nil {
		return nil, fmt.Errorf("app: register web push jobs: %w", err)
	}
	if err := webpushSvc.EnsureVAPIDKey(ctx); err != nil {
		return nil, fmt.Errorf("app: ensure web push VAPID key: %w", err)
	}
	return webpushSvc, nil
}

// startMobilePush initializes the Mobile Push service and registers its weekly
// Push Relay heartbeat periodic job on PoolMaintenance.
func (i *Instance) startMobilePush(
	store *db.Store,
	cryptoSvc *crypto.Service,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
	settingsSvc *settings.Service,
	adminStream *adminstream.Hub,
) (*mobilepush.Service, error) {
	mobilepushSvc, err := mobilepush.NewService(mobilepush.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Config:            i.Config,
		ApplyConfig:       i.applyConfig,
		SettingsLock:      settingsSvc,
		AuthorizeMutation: i.authorizeMutation,
		AdminStream:       adminStream,
		OnWorkspaceChange: syncSvc.NotifyChange,
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "mobilepush"),
		ProviderNetwork:   i.opts.ProviderNetwork,
		WorkspacePreferences: func(prefCtx context.Context, wsID string) (mobilepush.WorkspacePreferences, error) {
			if settingsSvc == nil {
				return mobilepush.WorkspacePreferences{}, nil
			}
			prefs, perr := settingsSvc.Preferences(prefCtx, wsID)
			if perr != nil {
				return mobilepush.WorkspacePreferences{}, perr
			}
			return mobilepush.WorkspacePreferences{
				BadgeMode: prefs.BadgeMode,
				Timezone:  prefs.CalendarTimezone,
			}, nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("app: init mobile push service: %w", err)
	}
	if err := mobilepushSvc.RegisterJobs(jobsMgr); err != nil {
		mobilepushSvc.Close()
		return nil, fmt.Errorf("app: register mobile push jobs: %w", err)
	}
	return mobilepushSvc, nil
}

type compositeOAuthPushRelayHook struct {
	hooks []auth.OAuthPushRelayHook
}

func (c compositeOAuthPushRelayHook) OnOAuthFamiliesTeardownTx(ctx context.Context, q *sqlcgen.Queries, revoked []auth.RevokedOAuthFamily) error {
	for _, h := range c.hooks {
		if h == nil {
			continue
		}
		if err := h.OnOAuthFamiliesTeardownTx(ctx, q, revoked); err != nil {
			return err
		}
	}
	return nil
}

func (c compositeOAuthPushRelayHook) OnOAuthFamilyRevoked(revoked auth.RevokedOAuthFamily) {
	for _, h := range c.hooks {
		if h == nil {
			continue
		}
		h.OnOAuthFamilyRevoked(revoked)
	}
}

// startPushCoord initializes the unified push coordinator across pluggable
// push transports (Web Push and Mobile Push), registers the shared Calendar
// and Task reminder pollers, wires cross-device mobile dismissal dispatch, and
// subscribes the debounced Workspace dismissal observer to syncSvc. Must run
// before startMail.
func (i *Instance) startPushCoord(
	store *db.Store,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
	settingsSvc *settings.Service,
	webpushSvc *webpush.Service,
	mobilepushSvc *mobilepush.Service,
) (*pushcoord.Coordinator, error) {
	coord, err := pushcoord.NewCoordinator(pushcoord.Options{
		Store:  store,
		Sync:   syncSvc,
		Clock:  i.clock,
		Logger: logging.WithSubsystem(i.logger, "pushcoord"),
		Transports: []pushcoord.Transport{
			pushcoord.NewWebPushTransport(webpushSvc),
			pushcoord.NewMobilePushTransport(mobilepushSvc),
		},
		DismissalListeners: []pushcoord.DismissalListener{
			pushcoord.NewMobilePushDismissalListener(mobilepushSvc),
		},
		Preferences: func(prefCtx context.Context, wsID string) (pushcoord.WorkspacePreferences, error) {
			prefs, perr := settingsSvc.Preferences(prefCtx, wsID)
			if perr != nil {
				return pushcoord.WorkspacePreferences{}, perr
			}
			return pushcoord.WorkspacePreferences{
				MailNotifications:         prefs.MailDesktopNotifications,
				MailFollowUpNotifications: prefs.MailFollowUpDesktopNotifications,
				CalendarNotifications:     prefs.CalendarDesktopNotifications,
				TasksNotifications:        prefs.TasksDesktopNotifications,
				Timezone:                  prefs.CalendarTimezone,
				TasksDateReminderTime:     prefs.TasksDateReminderTime,
			}, nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("app: init push coordinator: %w", err)
	}
	if err := coord.RegisterJobs(jobsMgr); err != nil {
		coord.Close()
		return nil, fmt.Errorf("app: register push coordinator jobs: %w", err)
	}
	return coord, nil
}

// startMail constructs the Email service with new-mail and follow-up push
// triggers wired through the unified push coordinator.
func (i *Instance) startMail(
	store *db.Store,
	cryptoSvc *crypto.Service,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
	sseHub *sse.Hub,
	driveSvc *drive.Service,
	sharesSvc *shares.Service,
	providerOAuthSvc *provideroauth.Service,
	settingsSvc *settings.Service,
	pushCoord *pushcoord.Coordinator,
	authSvc *auth.Service,
) (*mail.Service, error) {
	mailSvc, err := mail.NewService(mail.Options{
		Config:             i.Config,
		Store:              store,
		Crypto:             cryptoSvc,
		Clock:              i.clock,
		Logger:             logging.WithSubsystem(i.logger, "mail"),
		Sync:               syncSvc,
		Jobs:               jobsMgr,
		SSE:                sseHub,
		Drive:              driveSvc,
		Shares:             sharesSvc,
		ProviderOAuth:      providerOAuthSvc,
		ProviderNetwork:    i.opts.ProviderNetwork,
		CalendarInvites:    calendarInviteAdapter{calendarFn: i.Calendar},
		CalendarAutoApply:  calendarInviteAdapter{calendarFn: i.Calendar},
		RemoteImageTimeout: i.opts.MailRemoteImageTimeout,
		AuthorizeMutation:  authSvc.AuthorizeMutation,
		OnSyncActivity: func(items, errs int64) {
			i.systemCounters.AddSyncItems(system.SyncPillarMail, items)
			i.systemCounters.AddSyncErrors(errs)
		},
		OnNewMail: func(notifyCtx context.Context, arrivals []mail.NewMailArrival) {
			if len(arrivals) == 0 || pushCoord == nil {
				return
			}
			out := make([]pushcoord.NewMailArrival, len(arrivals))
			for idx, a := range arrivals {
				out[idx] = pushcoord.NewMailArrival{
					WorkspaceID: a.WorkspaceID,
					AccountID:   a.AccountID,
					FolderID:    a.FolderID,
					MessageID:   a.MessageID,
				}
			}
			pushCoord.OnNewMail(notifyCtx, out)
		},
		OnFollowUpDue: func(notifyCtx context.Context, ev mail.FollowUpDueEvent) {
			if pushCoord == nil {
				return
			}
			pushCoord.OnFollowUpDue(notifyCtx, pushcoord.FollowUpDueEvent{
				WorkspaceID:   ev.WorkspaceID,
				UserID:        ev.UserID,
				AccountID:     ev.AccountID,
				FollowUpID:    ev.FollowUpID,
				ThreadID:      ev.ThreadID,
				SentMessageID: ev.SentMessageID,
				RemindAt:      ev.RemindAt,
			})
		},
	})
	if err != nil {
		return nil, fmt.Errorf("app: init mail service: %w", err)
	}
	if settingsSvc != nil {
		settingsSvc.RegisterOnPreferencesChanged(func(prefCtx context.Context, q *sqlcgen.Queries, workspaceID string, prev, next settings.Preferences) error {
			if prev.MailPurchasesIncludeShipping == next.MailPurchasesIncludeShipping {
				return nil
			}
			return mailSvc.EnqueueReconcilePurchasesTx(prefCtx, q, workspaceID)
		})
	}
	return mailSvc, nil
}

// startCalendar constructs the Calendar service backed by the shared provider
// outbox adapter and late-bound Mail invitation adapter.
func (i *Instance) startCalendar(
	store *db.Store,
	cryptoSvc *crypto.Service,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
	sseHub *sse.Hub,
	outbox *syncConnOutboxAdapter,
) (*calendar.Service, error) {
	calendarSvc, err := calendar.NewService(calendar.Options{
		Store:               store,
		Crypto:              cryptoSvc,
		Jobs:                jobsMgr,
		Clock:               i.clock,
		Logger:              logging.WithSubsystem(i.logger, "calendar"),
		AuthorizeMutation:   i.authorizeMutation,
		ProviderOutbox:      outbox,
		InvitationMailer:    mailInvitationAdapter{mailFn: i.Mail},
		FeedFetcher:         providerFeedFetcher{},
		SelfAddressResolver: calendarSelfAddressAdapter{},
		ProviderNetwork:     i.opts.ProviderNetwork,
		OnWorkspaceChange:   syncSvc.NotifyChange,
		OnSyncStatus: func(workspaceID, connectionID, state, detail string) {
			sseHub.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
				Pillar:       "calendar",
				ConnectionID: connectionID,
				State:        state,
				Detail:       detail,
			})
		},
		OnSyncActivity: func(items, errs int64) {
			if errs > 0 {
				i.systemCounters.AddSyncErrors(errs)
			}
			if items > 0 {
				i.systemCounters.AddSyncItems(system.SyncPillarCalendar, items)
			}
		},
	})
	if err != nil {
		return nil, fmt.Errorf("app: init calendar service: %w", err)
	}
	return calendarSvc, nil
}

// startContacts constructs the Contacts service backed by the job queue and
// shared provider outbox adapter.
func (i *Instance) startContacts(
	store *db.Store,
	syncSvc *wsync.Service,
	jobsMgr *jobs.Manager,
	outbox *syncConnOutboxAdapter,
) (*contacts.Service, error) {
	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             store,
		Jobs:              contactsJobQueueAdapter{mgr: jobsMgr},
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "contacts"),
		AuthorizeMutation: i.authorizeMutation,
		ProviderOutbox:    outbox,
		OnWorkspaceChange: syncSvc.NotifyChange,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init contacts service: %w", err)
	}
	return contactsSvc, nil
}

// startTasks constructs the Tasks service with workspace timezone, week start,
// and reminder default lookups wired to settingsSvc.
func (i *Instance) startTasks(
	store *db.Store,
	cryptoSvc *crypto.Service,
	syncSvc *wsync.Service,
	settingsSvc *settings.Service,
) (*tasks.Service, error) {
	tasksSvc, err := tasks.NewService(tasks.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "tasks"),
		AuthorizeMutation: i.authorizeMutation,
		OnWorkspaceChange: syncSvc.NotifyChange,
		Timezone: func(tzCtx context.Context, workspaceID string) (string, error) {
			prefs, perr := settingsSvc.Preferences(tzCtx, workspaceID)
			if perr != nil {
				return "", perr
			}
			return prefs.CalendarTimezone, nil
		},
		WeekStart: func(wsCtx context.Context, workspaceID string) (string, error) {
			prefs, perr := settingsSvc.Preferences(wsCtx, workspaceID)
			if perr != nil {
				return "", perr
			}
			return prefs.CalendarWeekStart, nil
		},
		ReminderDefaults: func(remCtx context.Context, workspaceID string) (tasks.ReminderDefaults, error) {
			prefs, perr := settingsSvc.Preferences(remCtx, workspaceID)
			if perr != nil {
				return tasks.ReminderDefaults{}, perr
			}
			return tasks.ReminderDefaults{
				TimedReminder:    prefs.TasksDefaultTimedReminder,
				DateReminder:     prefs.TasksDefaultDateReminder,
				DateReminderTime: prefs.TasksDateReminderTime,
			}, nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("app: init tasks service: %w", err)
	}
	return tasksSvc, nil
}

// startSyncConn constructs the external Calendar/Contacts sync connections
// service. Start binds syncConnOutbox to the returned service immediately after.
func (i *Instance) startSyncConn(
	store *db.Store,
	cryptoSvc *crypto.Service,
	jobsMgr *jobs.Manager,
	providerOAuthSvc *provideroauth.Service,
	calendarSvc *calendar.Service,
	contactsSvc *contacts.Service,
	sseHub *sse.Hub,
) (*syncconn.Service, error) {
	syncConnSvc, err := syncconn.NewService(syncconn.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		ProviderOAuth:     providerOAuthSvc,
		Calendar:          calendarSvc,
		Contacts:          contactsSvc,
		Config:            i.Config,
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "syncconn"),
		AuthorizeMutation: i.authorizeMutation,
		ProviderNetwork:   i.opts.ProviderNetwork,
		OnSyncStatus: func(workspaceID, connectionID, state, detail string) {
			for _, pillar := range []string{"calendar", "contacts"} {
				sseHub.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
					Pillar:       pillar,
					ConnectionID: connectionID,
					State:        state,
					Detail:       detail,
				})
			}
		},
		OnSyncActivity: func(calendarItems, contactItems, errs int64) {
			if calendarItems > 0 {
				i.systemCounters.AddSyncItems(system.SyncPillarCalendar, calendarItems)
			}
			if contactItems > 0 {
				i.systemCounters.AddSyncItems(system.SyncPillarContacts, contactItems)
			}
			if errs > 0 {
				i.systemCounters.AddSyncErrors(errs)
			}
		},
		WorkspaceConnected: sseHub.WorkspaceConnected,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init sync connections service: %w", err)
	}
	return syncConnSvc, nil
}

// startDAV constructs the embedded CalDAV/CardDAV HTTP handler.
func (i *Instance) startDAV(
	store *db.Store,
	authSvc *auth.Service,
	calendarSvc *calendar.Service,
	contactsSvc *contacts.Service,
	tasksSvc *tasks.Service,
	settingsSvc *settings.Service,
) (*dav.Handler, error) {
	davHandler, err := dav.NewHandler(dav.Options{
		Store:    store,
		Auth:     davAuthAdapter{auth: authSvc},
		Calendar: calendarSvc,
		Contacts: contactsSvc,
		Tasks:    tasksSvc,
		VirtualCalendarPreferences: func(prefCtx context.Context, q *sqlcgen.Queries, workspaceID string) (dav.VirtualCalendarPreferences, error) {
			prefs, perr := settingsSvc.PreferencesTx(prefCtx, q, workspaceID)
			if perr != nil {
				return dav.VirtualCalendarPreferences{}, perr
			}
			return dav.VirtualCalendarPreferences{
				BirthdaysEnabled:    prefs.CalendarBirthdaysEnabled,
				BirthdaysDAVExposed: prefs.CalendarBirthdaysDAVExposed,
				TasksEnabled:        prefs.CalendarTasksEnabled,
				TasksDAVExposed:     prefs.CalendarTasksDAVExposed,
				CalendarTimezone:    prefs.CalendarTimezone,
			}, nil
		},
		Config: i.Config,
		Logger: logging.WithSubsystem(i.logger, "dav"),
	})
	if err != nil {
		return nil, fmt.Errorf("app: init DAV handler: %w", err)
	}
	return davHandler, nil
}
