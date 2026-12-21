package webpush

import "time"

const (
	// JobKindPollTaskReminders is the periodic job kind registered by
	// internal/pushcoord to scan for due Task reminders across Web Push and
	// Mobile Push transports.
	JobKindPollTaskReminders = "webpush.poll_task_reminders"

	// TaskReminderPollInterval controls how often the Instance scans for due
	// Task reminders to push to signed-up devices.
	TaskReminderPollInterval = 30 * time.Second

	// TaskReminderLookback is the rolling window scanned on each tick so
	// brief restarts or delayed ticks still deliver reminders due moments ago,
	// while task_reminder_pushes guarantees each due reminder fires once.
	TaskReminderLookback = 15 * time.Minute

	// TaskReminderPushRetention keeps sent reminder records well beyond
	// TaskReminderLookback before pruning them so table growth stays bounded.
	TaskReminderPushRetention = 24 * time.Hour
)

// TaskReminderPreferences supplies the Workspace settings needed to evaluate
// and gate Task reminder push notifications.
type TaskReminderPreferences struct {
	DesktopNotifications bool
	Timezone             string
	DateReminderTime     string
}
