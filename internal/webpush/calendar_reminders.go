package webpush

import "time"

const (
	// JobKindPollCalendarReminders is the periodic job kind registered by
	// internal/pushcoord to scan for due Calendar reminders across Web Push
	// and Mobile Push transports.
	JobKindPollCalendarReminders = "webpush.poll_calendar_reminders"

	// CalendarReminderPollInterval controls how often the Instance scans for due
	// Calendar reminders to push to signed-up devices.
	CalendarReminderPollInterval = 30 * time.Second

	// CalendarReminderLookback is the rolling window scanned on each tick so
	// brief restarts or delayed ticks still deliver reminders due moments ago,
	// while calendar_reminder_pushes guarantees each due reminder fires once.
	CalendarReminderLookback = 15 * time.Minute

	// CalendarReminderPushRetention keeps sent reminder records well beyond
	// CalendarReminderLookback before pruning them so table growth stays bounded.
	CalendarReminderPushRetention = 24 * time.Hour
)

// CalendarReminderPreferences supplies the Workspace settings needed to evaluate
// and gate Calendar reminder push notifications.
type CalendarReminderPreferences struct {
	DesktopNotifications bool
	Timezone             string
}
