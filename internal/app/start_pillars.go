package app

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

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
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

// startWebPush initializes the Web Push service, registers its jobs, and
// ensures the Instance VAPID key exists. Must run before startMail so Mail's
// OnNewMail callback captures webpushSvc.
func (i *Instance) startWebPush(
	ctx context.Context,
	store *db.Store,
	cryptoSvc *crypto.Service,
	jobsMgr *jobs.Manager,
	settingsSvc *settings.Service,
) (*webpush.Service, error) {
	webpushSvc, err := webpush.NewService(webpush.Options{
		Store:           store,
		Crypto:          cryptoSvc,
		Jobs:            jobsMgr,
		Config:          i.Config,
		Clock:           i.clock,
		Logger:          logging.WithSubsystem(i.logger, "webpush"),
		ProviderNetwork: i.opts.ProviderNetwork,
		CalendarPreferences: func(prefCtx context.Context, wsID string) (webpush.CalendarReminderPreferences, error) {
			prefs, perr := settingsSvc.Preferences(prefCtx, wsID)
			if perr != nil {
				return webpush.CalendarReminderPreferences{}, perr
			}
			return webpush.CalendarReminderPreferences{
				DesktopNotifications: prefs.CalendarDesktopNotifications,
				Timezone:             prefs.CalendarTimezone,
			}, nil
		},
		TasksPreferences: func(prefCtx context.Context, wsID string) (webpush.TaskReminderPreferences, error) {
			prefs, perr := settingsSvc.Preferences(prefCtx, wsID)
			if perr != nil {
				return webpush.TaskReminderPreferences{}, perr
			}
			return webpush.TaskReminderPreferences{
				DesktopNotifications: prefs.TasksDesktopNotifications,
				Timezone:             prefs.CalendarTimezone,
				DateReminderTime:     prefs.TasksDateReminderTime,
			}, nil
		},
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

// startMail constructs the Email service with new-mail Web Push notifications
// wired to webpushSvc and settingsSvc.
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
	webpushSvc *webpush.Service,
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
			if len(arrivals) == 0 || !webpushSvc.Enabled() {
				return
			}
			byWorkspace := make(map[string][]string, 1)
			wsOrder := make([]string, 0, 1)
			for _, a := range arrivals {
				if a.WorkspaceID == "" || a.MessageID == "" {
					continue
				}
				if _, seen := byWorkspace[a.WorkspaceID]; !seen {
					wsOrder = append(wsOrder, a.WorkspaceID)
				}
				byWorkspace[a.WorkspaceID] = append(byWorkspace[a.WorkspaceID], a.MessageID)
			}
			for _, wsID := range wsOrder {
				prefs, perr := settingsSvc.Preferences(notifyCtx, wsID)
				if perr != nil {
					i.logger.WarnContext(notifyCtx, "webpush: load preferences for new mail", "workspace_id", wsID, "error", perr)
					continue
				}
				if !prefs.MailDesktopNotifications {
					continue
				}
				if _, nerr := webpushSvc.NotifyNewMail(notifyCtx, wsID, byWorkspace[wsID]); nerr != nil {
					i.logger.WarnContext(notifyCtx, "webpush: enqueue new mail notifications", "workspace_id", wsID, "count", len(byWorkspace[wsID]), "error", nerr)
				}
			}
		},
		OnFollowUpDue: func(notifyCtx context.Context, ev mail.FollowUpDueEvent) {
			if ev.WorkspaceID == "" || ev.FollowUpID == "" || !webpushSvc.Enabled() {
				return
			}
			prefs, perr := settingsSvc.Preferences(notifyCtx, ev.WorkspaceID)
			if perr != nil {
				i.logger.WarnContext(notifyCtx, "webpush: load preferences for follow-up reminder", "workspace_id", ev.WorkspaceID, "error", perr)
				return
			}
			if !prefs.MailFollowUpDesktopNotifications {
				return
			}
			enqueued, nerr := webpushSvc.NotifyMailFollowUp(notifyCtx, ev.WorkspaceID, ev.FollowUpID, ev.RemindAt)
			if nerr != nil {
				i.logger.WarnContext(notifyCtx, "webpush: enqueue follow-up notification", "workspace_id", ev.WorkspaceID, "follow_up_id", ev.FollowUpID, "error", nerr)
				return
			}
			if enqueued > 0 {
				nowStr := db.FormatTime(i.clock.Now().UTC())
				wantRemindAt := ev.RemindAt
				if parsed, terr := time.Parse(time.RFC3339Nano, ev.RemindAt); terr == nil {
					wantRemindAt = db.FormatTime(parsed.UTC())
				}
				if serr := store.WriteTx(notifyCtx, func(txCtx context.Context, q *sqlcgen.Queries) error {
					current, gerr := q.GetMailFollowUp(txCtx, sqlcgen.GetMailFollowUpParams{
						WorkspaceID: ev.WorkspaceID,
						ID:          ev.FollowUpID,
					})
					if errors.Is(gerr, sql.ErrNoRows) {
						return nil
					}
					if gerr != nil {
						return gerr
					}
					if current.Status != mail.FollowUpStatusDue || (wantRemindAt != "" && current.RemindAt != wantRemindAt) {
						return nil
					}
					return q.SetMailFollowUpNotifiedAt(txCtx, sqlcgen.SetMailFollowUpNotifiedAtParams{
						NotifiedAt:  nowStr,
						UpdatedAt:   current.UpdatedAt,
						WorkspaceID: ev.WorkspaceID,
						ID:          ev.FollowUpID,
					})
				}); serr != nil {
					i.logger.WarnContext(notifyCtx, "webpush: record follow-up notified_at", "workspace_id", ev.WorkspaceID, "follow_up_id", ev.FollowUpID, "error", serr)
				}
			}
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
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Clock:             i.clock,
		Logger:            logging.WithSubsystem(i.logger, "calendar"),
		AuthorizeMutation: i.authorizeMutation,
		ProviderOutbox:    outbox,
		InvitationMailer:  mailInvitationAdapter{mailFn: i.Mail},
		FeedFetcher:       providerFeedFetcher{},
		ProviderNetwork:   i.opts.ProviderNetwork,
		OnWorkspaceChange: syncSvc.NotifyChange,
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
