package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

const (
	maxWorkbenchTaskColumns = 100
	maxWorkbenchTaskTags    = 20
)

type NotesAttachmentDestination struct {
	Location string `json:"location" enum:"note_folder,same_folder,custom"`
	FolderID string `json:"folder_id,omitempty" doc:"Visible Drive folder ID for a custom destination. Omit for the Workspace root."`
}

type Preferences struct {
	Theme                               string                     `json:"theme"`
	Mode                                string                     `json:"mode"`
	Surface                             string                     `json:"surface"`
	BadgeMode                           string                     `json:"badge_mode" enum:"count,dot,off" doc:"Workspace-wide badge style for Mail, Tasks, and the Workbench button."`
	DriveLayout                         string                     `json:"drive_layout" enum:"list,grid" doc:"Default Drive layout for folders without a media default or saved override."`
	DriveRootLayout                     string                     `json:"drive_root_layout" enum:"default,list,grid" doc:"Layout override for All Files."`
	NotesLayout                         string                     `json:"notes_layout" enum:"compact,comfortable"`
	NotesSort                           string                     `json:"notes_sort" enum:"modified,name,created"`
	NotesEditorWidth                    string                     `json:"notes_editor_width" enum:"standard,wide,full" doc:"Reading column width for Notes, standalone Drive Markdown, and full-pane Scratchpad."`
	NotesAttachmentDestination          NotesAttachmentDestination `json:"notes_attachment_destination"`
	NotesAutoUpdateLinks                bool                       `json:"notes_auto_update_links" doc:"Update incoming links when renaming or moving items in Outpost."`
	NotesAttachmentSyntax               string                     `json:"notes_attachment_syntax" enum:"wiki,markdown"`
	NotesTemplatesFolderID              string                     `json:"notes_templates_folder_id,omitempty" doc:"Drive folder holding Markdown templates."`
	CalendarWeekStart                   string                     `json:"calendar_week_start" enum:"sunday,monday"`
	CalendarTimeFormat                  string                     `json:"calendar_time_format" enum:"12h,24h"`
	CalendarTimezone                    string                     `json:"calendar_timezone" doc:"IANA time zone name. An empty string uses the browser time zone."`
	DateFormat                          string                     `json:"date_format" enum:"auto,mdy,dmy,ymd" doc:"Date display format across the Workspace: auto (browser locale), mdy (MM/DD/YYYY), dmy (DD/MM/YYYY), or ymd (YYYY-MM-DD)."`
	CalendarBirthdaysEnabled            bool                       `json:"calendar_birthdays_enabled" doc:"Enable the local read-only Birthdays Calendar in Settings."`
	CalendarBirthdaysVisible            bool                       `json:"calendar_birthdays_visible" doc:"Show the Birthdays Calendar on the Calendar grid when enabled."`
	CalendarBirthdaysDAVExposed         bool                       `json:"calendar_birthdays_dav_exposed" doc:"Expose the read-only Birthdays Calendar over CalDAV when enabled."`
	CalendarTasksEnabled                bool                       `json:"calendar_tasks_enabled" doc:"Enable the local read-only Tasks Calendar in Settings."`
	CalendarTasksVisible                bool                       `json:"calendar_tasks_visible" doc:"Show the Tasks Calendar on the Calendar grid when enabled."`
	CalendarTasksDAVExposed             bool                       `json:"calendar_tasks_dav_exposed" doc:"Expose the read-only Tasks Calendar over CalDAV when enabled."`
	CalendarDesktopNotifications        bool                       `json:"calendar_desktop_notifications" doc:"Allow desktop Calendar reminders while an Outpost tab is open and browser permission is granted."`
	CalendarDefaultID                   string                     `json:"calendar_default_id,omitempty" doc:"Default Calendar ID for new events and email invitations. Empty uses the first writable Calendar."`
	CalendarAutoApplyTrustedMailUpdates bool                       `json:"calendar_auto_apply_trusted_mail_updates" doc:"Automatically apply verified email updates, cancellations, and guest replies to already-saved local Calendar events."`
	MailLayout                          string                     `json:"mail_layout" enum:"right_split,bottom_split,list" doc:"Desktop Email reading-pane layout."`
	MailDensity                         string                     `json:"mail_density" enum:"compact,comfortable" doc:"Email message list row density."`
	MailConversationGrouping            bool                       `json:"mail_conversation_grouping" doc:"Group replies into conversations in Email."`
	MailMarkReadDelay                   string                     `json:"mail_mark_read_delay" enum:"short_pause,immediate,manual" doc:"When opening an unread email marks it read."`
	MailMarkReadOnTrash                 bool                       `json:"mail_mark_read_on_trash" doc:"Mark unread messages as read when moving them to Trash."`
	MailMarkReadOnArchive               bool                       `json:"mail_mark_read_on_archive" doc:"Mark unread messages as read when archiving them."`
	MailMarkReadOnMove                  bool                       `json:"mail_mark_read_on_move" doc:"Mark unread messages as read when moving them to another folder."`
	MailUndoSendSeconds                 int                        `json:"mail_undo_send_seconds" enum:"0,5,10,30" doc:"Undo Send hold duration in seconds (0, 5, 10, or 30)."`
	MailInlineImageSize                 string                     `json:"mail_inline_image_size" enum:"small,medium,large,original" doc:"Last-used inline image display size preset in the Email composer."`
	MailSendChecksEnabled               bool                       `json:"mail_send_checks_enabled" doc:"Check drafts in Email Compose for forgotten attachments, named missing recipients, empty subjects, and different-day relative dates."`
	MailSuggestFollowUp                 bool                       `json:"mail_suggest_follow_up" doc:"Suggest follow-up reminders in Email Compose when a draft contains a concrete deadline or explicit reply ask."`
	MailBadgeMode                       string                     `json:"mail_badge_mode" enum:"count,dot,off" doc:"Deprecated synced alias for badge_mode."`
	MailTabTitleCount                   bool                       `json:"mail_tab_title_count" doc:"Show the Unified Inbox unread count in the browser tab title."`
	MailDesktopNotifications            bool                       `json:"mail_desktop_notifications" doc:"Allow desktop Email notifications while an Outpost tab is open and browser permission is granted."`
	MailFollowUpDesktopNotifications    bool                       `json:"mail_followup_desktop_notifications" doc:"Allow desktop notifications when a Mail Follow-up Reminder becomes due."`
	MailInviteCalendarID                string                     `json:"mail_invite_calendar_id,omitempty" doc:"Last Calendar chosen when answering an email invitation."`
	MailStartupAccountID                string                     `json:"mail_startup_account_id,omitempty" doc:"Mail Account ID whose Inbox opens on fresh arrival in Email, and whose default identity is used for new messages. Empty means All Inboxes."`
	MailHiddenViews                     []string                   `json:"mail_hidden_views" nullable:"false" doc:"Built-in Mail View slugs hidden from the Views sidebar (vip, invites, notifications, newsletters, purchases)."`
	MailPurchasesIncludeShipping        bool                       `json:"mail_purchases_include_shipping" doc:"Include shipping and delivery updates in the Purchases built-in Mail View (when false, pure shipping updates route to Notifications)."`
	MailSwipeLeft                       string                     `json:"mail_swipe_left,omitempty" enum:"archive,trash,toggle_read,snooze,pin,star,move,none" doc:"Action triggered by swiping left on a Mail list row."`
	MailSwipeRight                      string                     `json:"mail_swipe_right,omitempty" enum:"archive,trash,toggle_read,snooze,pin,star,move,none" doc:"Action triggered by swiping right on a Mail list row."`
	TasksAutoArchive                    string                     `json:"tasks_auto_archive" enum:"1w,2w,1m,never" doc:"Auto-archive finished tasks in Done after this duration, or never."`
	TasksDefaultTimedReminder           string                     `json:"tasks_default_timed_reminder" enum:"none,at_time,5m,15m,30m,60m,1d" doc:"Default reminder for new tasks with a due time."`
	TasksDefaultDateReminder            string                     `json:"tasks_default_date_reminder" enum:"none,on_day,day_before" doc:"Default reminder for new date-only tasks."`
	TasksDateReminderTime               string                     `json:"tasks_date_reminder_time" pattern:"^([01][0-9]|2[0-3]):[0-5][0-9]$" doc:"Floating local clock time (HH:MM) for date-only task reminders."`
	TasksFloatShown                     bool                       `json:"tasks_float_shown" doc:"Legacy (replaced by workbench_task_*); kept for backward compatibility."`
	TasksFloatSource                    string                     `json:"tasks_float_source" doc:"Legacy (replaced by workbench_task_*); kept for backward compatibility."`
	TasksDesktopNotifications           bool                       `json:"tasks_desktop_notifications" doc:"Allow desktop Task reminders while an Outpost tab is open and browser permission is granted."`
	TasksBadgeMode                      string                     `json:"tasks_badge_mode" enum:"count,dot,off" doc:"Deprecated synced alias for badge_mode."`
	WorkbenchTaskScope                  string                     `json:"workbench_task_scope" enum:"columns,today,upcoming" doc:"Task list scope shown in Workbench: columns, today, or upcoming."`
	WorkbenchTaskColumns                []string                   `json:"workbench_task_columns" nullable:"false" doc:"Selected Task Column IDs for Workbench columns scope. Empty shows all active non-Done Columns."`
	WorkbenchTaskTags                   []string                   `json:"workbench_task_tags" nullable:"false" doc:"Normalized lowercase task tag filters (without leading #) for Workbench, max 20."`
	ShowHiddenFiles                     bool                       `json:"show_hidden_files"`
	ExternalLookupsEnabled              bool                       `json:"external_lookups_enabled" doc:"Allow optional external lookups and handoffs (such as opening Calendar event locations in Maps)."`
	Shortcuts                           map[string]string          `json:"shortcuts"`
	ETag                                string                     `json:"etag"`
	UpdatedAt                           *time.Time                 `json:"updated_at,omitempty"`
	LatestSeq                           int64                      `json:"-"`
}

type PreferencePatch struct {
	Theme                               *string                     `json:"theme,omitempty" enum:"graphite,cobalt,crimson,stone,evergreen,tokyo-night,catppuccin,nordic,starship,retro-82,lumon,jade-horse,hackerman,ethereal"`
	Mode                                *string                     `json:"mode,omitempty" enum:"system,light,dark"`
	Surface                             *string                     `json:"surface,omitempty" enum:"inset,hybrid,flat"`
	BadgeMode                           *string                     `json:"badge_mode,omitempty" enum:"count,dot,off" doc:"Workspace-wide badge style for Mail, Tasks, and the Workbench button."`
	DriveLayout                         *string                     `json:"drive_layout,omitempty" enum:"list,grid"`
	DriveRootLayout                     *string                     `json:"drive_root_layout,omitempty" enum:"default,list,grid"`
	NotesLayout                         *string                     `json:"notes_layout,omitempty" enum:"compact,comfortable"`
	NotesSort                           *string                     `json:"notes_sort,omitempty" enum:"modified,name,created"`
	NotesEditorWidth                    *string                     `json:"notes_editor_width,omitempty" enum:"standard,wide,full"`
	NotesAttachmentDestination          *NotesAttachmentDestination `json:"notes_attachment_destination,omitempty"`
	NotesAutoUpdateLinks                *bool                       `json:"notes_auto_update_links,omitempty"`
	NotesAttachmentSyntax               *string                     `json:"notes_attachment_syntax,omitempty" enum:"wiki,markdown"`
	NotesTemplatesFolderID              *string                     `json:"notes_templates_folder_id,omitempty" maxLength:"64" doc:"Drive folder ID. An empty string clears the folder."`
	NotesDailyFolderID                  *string                     `json:"notes_daily_folder_id,omitempty" maxLength:"64" doc:"Deprecated no-op (Daily Notes removed); accepted and ignored for backward compatibility."`
	NotesDailyTemplateID                *string                     `json:"notes_daily_template_id,omitempty" maxLength:"64" doc:"Deprecated no-op (Daily Notes removed); accepted and ignored for backward compatibility."`
	CalendarWeekStart                   *string                     `json:"calendar_week_start,omitempty" enum:"sunday,monday"`
	CalendarTimeFormat                  *string                     `json:"calendar_time_format,omitempty" enum:"12h,24h"`
	CalendarTimezone                    *string                     `json:"calendar_timezone,omitempty" maxLength:"128" doc:"IANA time zone name. An empty string restores the browser time zone."`
	DateFormat                          *string                     `json:"date_format,omitempty" enum:"auto,mdy,dmy,ymd" doc:"Date display format across the Workspace."`
	CalendarBirthdaysEnabled            *bool                       `json:"calendar_birthdays_enabled,omitempty"`
	CalendarBirthdaysVisible            *bool                       `json:"calendar_birthdays_visible,omitempty"`
	CalendarBirthdaysDAVExposed         *bool                       `json:"calendar_birthdays_dav_exposed,omitempty"`
	CalendarTasksEnabled                *bool                       `json:"calendar_tasks_enabled,omitempty"`
	CalendarTasksVisible                *bool                       `json:"calendar_tasks_visible,omitempty"`
	CalendarTasksDAVExposed             *bool                       `json:"calendar_tasks_dav_exposed,omitempty"`
	CalendarDesktopNotifications        *bool                       `json:"calendar_desktop_notifications,omitempty"`
	CalendarDefaultID                   *string                     `json:"calendar_default_id,omitempty" maxLength:"64" doc:"Default Calendar ID for new events and email invitations. An empty string restores automatic selection."`
	CalendarAutoApplyTrustedMailUpdates *bool                       `json:"calendar_auto_apply_trusted_mail_updates,omitempty"`
	MailLayout                          *string                     `json:"mail_layout,omitempty" enum:"right_split,bottom_split,list"`
	MailDensity                         *string                     `json:"mail_density,omitempty" enum:"compact,comfortable"`
	MailConversationGrouping            *bool                       `json:"mail_conversation_grouping,omitempty"`
	MailMarkReadDelay                   *string                     `json:"mail_mark_read_delay,omitempty" enum:"short_pause,immediate,manual"`
	MailMarkReadOnTrash                 *bool                       `json:"mail_mark_read_on_trash,omitempty"`
	MailMarkReadOnArchive               *bool                       `json:"mail_mark_read_on_archive,omitempty"`
	MailMarkReadOnMove                  *bool                       `json:"mail_mark_read_on_move,omitempty"`
	MailUndoSendSeconds                 *int                        `json:"mail_undo_send_seconds,omitempty" enum:"0,5,10,30"`
	MailInlineImageSize                 *string                     `json:"mail_inline_image_size,omitempty" enum:"small,medium,large,original"`
	MailSendChecksEnabled               *bool                       `json:"mail_send_checks_enabled,omitempty"`
	MailSuggestFollowUp                 *bool                       `json:"mail_suggest_follow_up,omitempty"`
	MailBadgeMode                       *string                     `json:"mail_badge_mode,omitempty" enum:"count,dot,off" doc:"Deprecated synced alias for badge_mode."`
	MailTabTitleCount                   *bool                       `json:"mail_tab_title_count,omitempty"`
	MailDesktopNotifications            *bool                       `json:"mail_desktop_notifications,omitempty"`
	MailFollowUpDesktopNotifications    *bool                       `json:"mail_followup_desktop_notifications,omitempty"`
	MailInviteCalendarID                *string                     `json:"mail_invite_calendar_id,omitempty" maxLength:"64" doc:"Calendar ID for email invitations. An empty string clears the saved choice."`
	MailStartupAccountID                *string                     `json:"mail_startup_account_id,omitempty" maxLength:"64" doc:"Mail Account ID for startup inbox and default From address. An empty string restores All Inboxes."`
	MailHiddenViews                     []string                    `json:"mail_hidden_views,omitempty" nullable:"false" maxItems:"10" doc:"Whole-list replacement of hidden built-in Mail View slugs (vip, invites, notifications, newsletters, purchases); omit to leave unchanged, pass an empty array to show all built-in views."`
	MailPurchasesIncludeShipping        *bool                       `json:"mail_purchases_include_shipping,omitempty" doc:"Include shipping and delivery updates in the Purchases built-in Mail View."`
	MailSwipeLeft                       *string                     `json:"mail_swipe_left,omitempty" enum:"archive,trash,toggle_read,snooze,pin,star,move,none" doc:"Action triggered by swiping left on a Mail list row."`
	MailSwipeRight                      *string                     `json:"mail_swipe_right,omitempty" enum:"archive,trash,toggle_read,snooze,pin,star,move,none" doc:"Action triggered by swiping right on a Mail list row."`
	TasksAutoArchive                    *string                     `json:"tasks_auto_archive,omitempty" enum:"1w,2w,1m,never"`
	TasksDefaultTimedReminder           *string                     `json:"tasks_default_timed_reminder,omitempty" enum:"none,at_time,5m,15m,30m,60m,1d"`
	TasksDefaultDateReminder            *string                     `json:"tasks_default_date_reminder,omitempty" enum:"none,on_day,day_before"`
	TasksDateReminderTime               *string                     `json:"tasks_date_reminder_time,omitempty" pattern:"^([01][0-9]|2[0-3]):[0-5][0-9]$" maxLength:"5"`
	TasksFloatShown                     *bool                       `json:"tasks_float_shown,omitempty" doc:"Legacy (replaced by workbench_task_*); kept for backward compatibility."`
	TasksFloatSource                    *string                     `json:"tasks_float_source,omitempty" maxLength:"64" doc:"Legacy (replaced by workbench_task_*); kept for backward compatibility."`
	TasksDesktopNotifications           *bool                       `json:"tasks_desktop_notifications,omitempty"`
	TasksBadgeMode                      *string                     `json:"tasks_badge_mode,omitempty" enum:"count,dot,off" doc:"Deprecated synced alias for badge_mode."`
	WorkbenchTaskScope                  *string                     `json:"workbench_task_scope,omitempty" enum:"columns,today,upcoming" doc:"Task list scope shown in Workbench: columns, today, or upcoming."`
	WorkbenchTaskColumns                []string                    `json:"workbench_task_columns,omitempty" nullable:"false" maxItems:"100" doc:"Whole-list replacement of selected Task Column IDs for Workbench columns scope; omit to leave unchanged, pass an empty array to show all active non-Done Columns."`
	WorkbenchTaskTags                   []string                    `json:"workbench_task_tags,omitempty" nullable:"false" maxItems:"20" doc:"Whole-list replacement of Workbench task tag filters (normalized lowercase, leading # stripped, max 20); omit to leave unchanged, pass an empty array to clear."`
	ShowHiddenFiles                     *bool                       `json:"show_hidden_files,omitempty"`
	ExternalLookupsEnabled              *bool                       `json:"external_lookups_enabled,omitempty" doc:"Allow optional external lookups and handoffs (such as opening Calendar event locations in Maps)."`
}

type PreferenceConflict struct {
	ETag      string
	UpdatedAt *time.Time
}

func (e *PreferenceConflict) Error() string { return "preferences have changed" }

func readPreferences(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (Preferences, int64, error) {
	prefs := Preferences{
		Theme: "graphite", Mode: "system", Surface: "inset", BadgeMode: "dot", DriveLayout: "list", DriveRootLayout: "default",
		NotesLayout: "compact", NotesSort: "modified", NotesEditorWidth: "standard",
		NotesAttachmentDestination:  NotesAttachmentDestination{Location: "note_folder"},
		NotesAttachmentSyntax:       "wiki",
		NotesAutoUpdateLinks:        true,
		CalendarWeekStart:           "sunday",
		CalendarTimeFormat:          "12h",
		DateFormat:                  "auto",
		CalendarBirthdaysEnabled:    true,
		CalendarBirthdaysVisible:    true,
		CalendarBirthdaysDAVExposed: true,
		CalendarTasksEnabled:        true,
		CalendarTasksVisible:        true,
		CalendarTasksDAVExposed:     true,
		MailLayout:                  "right_split",
		MailDensity:                 "compact",
		MailConversationGrouping:    true,
		MailMarkReadDelay:           "short_pause",
		MailMarkReadOnTrash:         true,
		MailMarkReadOnArchive:       true,
		MailMarkReadOnMove:          false,
		MailUndoSendSeconds:         5,
		MailInlineImageSize:         "large",
		MailSendChecksEnabled:       true,
		MailSuggestFollowUp:         true,
		MailBadgeMode:                "dot",
		MailHiddenViews:              []string{},
		MailPurchasesIncludeShipping: true,
		MailSwipeLeft:                "archive",
		MailSwipeRight:               "toggle_read",
		TasksAutoArchive:            "2w",
		TasksDefaultTimedReminder:   "at_time",
		TasksDefaultDateReminder:    "none",
		TasksDateReminderTime:       "09:00",
		TasksFloatShown:             true,
		TasksFloatSource:            "today",
		TasksBadgeMode:              "dot",
		WorkbenchTaskScope:          "columns",
		WorkbenchTaskColumns:        []string{},
		WorkbenchTaskTags:           []string{},
		ExternalLookupsEnabled:      true,
		Shortcuts:                   map[string]string{}, ETag: preferenceETag(0),
	}
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return prefs, 0, nil
	}
	if err != nil {
		return prefs, 0, err
	}
	if err := json.Unmarshal([]byte(row.Document), &prefs); err != nil {
		return prefs, 0, err
	}
	switch prefs.NotesEditorWidth {
	case "standard", "wide", "full":
	default:
		prefs.NotesEditorWidth = "standard"
	}
	switch prefs.MailInlineImageSize {
	case "small", "medium", "large", "original":
	default:
		prefs.MailInlineImageSize = "large"
	}
	if !isValidMailSwipeAction(prefs.MailSwipeLeft) {
		prefs.MailSwipeLeft = "archive"
	}
	if !isValidMailSwipeAction(prefs.MailSwipeRight) {
		prefs.MailSwipeRight = "toggle_read"
	}
	if prefs.DateFormat == "" {
		prefs.DateFormat = "auto"
	}
	if prefs.WorkbenchTaskColumns == nil {
		prefs.WorkbenchTaskColumns = []string{}
	}
	if prefs.WorkbenchTaskTags == nil {
		prefs.WorkbenchTaskTags = []string{}
	}
	prefs.MailHiddenViews = sanitizeStoredMailHiddenViews(prefs.MailHiddenViews)
	var legacy struct {
		CalendarBirthdaysHidden  *bool   `json:"calendar_birthdays_hidden"`
		CalendarBirthdaysVisible *bool   `json:"calendar_birthdays_visible"`
		CalendarBirthdaysEnabled *bool   `json:"calendar_birthdays_enabled"`
		WorkbenchTaskScope       *string `json:"workbench_task_scope"`
		TasksFloatSource         *string `json:"tasks_float_source"`
		BadgeMode                *string `json:"badge_mode"`
		MailBadgeMode            *string `json:"mail_badge_mode"`
		TasksBadgeMode           *string `json:"tasks_badge_mode"`
	}
	if err := json.Unmarshal([]byte(row.Document), &legacy); err != nil {
		return prefs, 0, err
	}
	badgeMode := "dot"
	switch {
	case legacy.BadgeMode != nil && isValidBadgeMode(*legacy.BadgeMode):
		badgeMode = *legacy.BadgeMode
	case legacy.MailBadgeMode != nil && isValidBadgeMode(*legacy.MailBadgeMode):
		badgeMode = *legacy.MailBadgeMode
	case legacy.TasksBadgeMode != nil && isValidBadgeMode(*legacy.TasksBadgeMode):
		badgeMode = *legacy.TasksBadgeMode
	}
	prefs.BadgeMode = badgeMode
	prefs.MailBadgeMode = badgeMode
	prefs.TasksBadgeMode = badgeMode
	if legacy.CalendarBirthdaysVisible == nil && legacy.CalendarBirthdaysHidden != nil && *legacy.CalendarBirthdaysHidden {
		prefs.CalendarBirthdaysVisible = false
		if legacy.CalendarBirthdaysEnabled == nil {
			prefs.CalendarBirthdaysEnabled = true
		}
	}
	if legacy.WorkbenchTaskScope == nil || *legacy.WorkbenchTaskScope == "" {
		// Legacy Preferences always serialized tasks_float_source:"today" by default,
		// so only an explicit non-default "upcoming" carries over; everything else
		// starts in the new "columns" default.
		if legacy.TasksFloatSource != nil && *legacy.TasksFloatSource == "upcoming" {
			prefs.WorkbenchTaskScope = "upcoming"
		} else {
			prefs.WorkbenchTaskScope = "columns"
		}
	}
	if strings.HasPrefix(prefs.TasksFloatSource, string(id.PrefixTaskColumn)+"_") {
		if _, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          prefs.TasksFloatSource,
		}); errors.Is(err, sql.ErrNoRows) {
			prefs.TasksFloatSource = "today"
		} else if err != nil {
			return prefs, 0, err
		}
	}
	if len(prefs.WorkbenchTaskColumns) > 0 {
		valid, err := workspaceTaskColumnSet(ctx, q, workspaceID)
		if err != nil {
			return prefs, 0, err
		}
		seen := make(map[string]struct{}, len(prefs.WorkbenchTaskColumns))
		pruned := make([]string, 0, len(prefs.WorkbenchTaskColumns))
		for _, colID := range prefs.WorkbenchTaskColumns {
			if _, ok := valid[colID]; !ok {
				continue
			}
			if _, dup := seen[colID]; dup {
				continue
			}
			seen[colID] = struct{}{}
			pruned = append(pruned, colID)
		}
		prefs.WorkbenchTaskColumns = pruned
	}
	prefs.ETag = preferenceETag(row.Revision)
	updatedAt, err := parseTimestamp(row.UpdatedAt)
	prefs.UpdatedAt = &updatedAt
	return prefs, row.Revision, err
}

func preferenceETag(revision int64) string {
	return strconv.Quote("preferences-" + strconv.FormatInt(revision, 10))
}

func (s *Service) Preferences(ctx context.Context, workspaceID string) (Preferences, error) {
	var prefs Preferences
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		prefs, _, err = readPreferences(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		latestSeq, err := wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		prefs.LatestSeq = latestSeq
		return nil
	})
	return prefs, err
}

// PreferencesTx loads Workspace preferences inside the caller's existing
// transaction (for example a strict DAV ReadTx).
func (s *Service) PreferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (Preferences, error) {
	prefs, _, err := readPreferences(ctx, q, workspaceID)
	return prefs, err
}

func (s *Service) UpdatePreferences(ctx context.Context, p *authctx.Principal, ifMatch string, patch PreferencePatch, shortcuts *map[string]string) (Preferences, error) {
	if shortcuts != nil {
		if strings.TrimSpace(ifMatch) == "" {
			return Preferences{}, ErrIfMatchRequired
		}
		if *shortcuts == nil || len(*shortcuts) > 256 {
			return Preferences{}, fmt.Errorf("%w: shortcuts must be an object with at most 256 bindings", ErrValidation)
		}
		for action, binding := range *shortcuts {
			if strings.TrimSpace(action) == "" || len(action) > 128 || len(binding) > 128 {
				return Preferences{}, fmt.Errorf("%w: invalid shortcut action or binding", ErrValidation)
			}
		}
	}
	var prefs Preferences
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		var revision int64
		var err error
		prefs, revision, err = readPreferences(ctx, q, p.WorkspaceID)
		if err != nil {
			return err
		}
		if ifMatch != "" && !matchesPreferences(ifMatch, prefs.ETag) {
			return &PreferenceConflict{ETag: prefs.ETag, UpdatedAt: prefs.UpdatedAt}
		}
		prevPrefs := prefs
		prevBirthdaysEnabled := prefs.CalendarBirthdaysEnabled
		prevBirthdaysDAVExposed := prefs.CalendarBirthdaysDAVExposed
		prevTasksEnabled := prefs.CalendarTasksEnabled
		prevTasksDAVExposed := prefs.CalendarTasksDAVExposed
		prevCalendarTimezone := prefs.CalendarTimezone
		if patch.Theme != nil {
			if !isValidTheme(*patch.Theme) {
				return fmt.Errorf("%w: invalid theme", ErrValidation)
			}
			prefs.Theme = *patch.Theme
		}
		if patch.Mode != nil {
			prefs.Mode = *patch.Mode
		}
		if patch.Surface != nil {
			prefs.Surface = *patch.Surface
		}
		if patch.BadgeMode != nil && !isValidBadgeMode(*patch.BadgeMode) {
			return fmt.Errorf("%w: invalid badge mode", ErrValidation)
		}
		if patch.MailBadgeMode != nil && !isValidBadgeMode(*patch.MailBadgeMode) {
			return fmt.Errorf("%w: invalid Mail badge mode", ErrValidation)
		}
		if patch.TasksBadgeMode != nil && !isValidBadgeMode(*patch.TasksBadgeMode) {
			return fmt.Errorf("%w: invalid Tasks badge mode", ErrValidation)
		}
		var resolvedBadgeMode *string
		for _, candidate := range []*string{patch.BadgeMode, patch.MailBadgeMode, patch.TasksBadgeMode} {
			if candidate == nil {
				continue
			}
			if resolvedBadgeMode != nil && *resolvedBadgeMode != *candidate {
				return fmt.Errorf("%w: conflicting badge mode values", ErrValidation)
			}
			resolvedBadgeMode = candidate
		}
		if resolvedBadgeMode != nil {
			prefs.BadgeMode = *resolvedBadgeMode
			prefs.MailBadgeMode = *resolvedBadgeMode
			prefs.TasksBadgeMode = *resolvedBadgeMode
		}
		if patch.DriveLayout != nil {
			prefs.DriveLayout = *patch.DriveLayout
		}
		if patch.DriveRootLayout != nil {
			prefs.DriveRootLayout = *patch.DriveRootLayout
		}
		if patch.NotesLayout != nil {
			prefs.NotesLayout = *patch.NotesLayout
		}
		if patch.NotesSort != nil {
			prefs.NotesSort = *patch.NotesSort
		}
		if patch.NotesEditorWidth != nil {
			switch *patch.NotesEditorWidth {
			case "standard", "wide", "full":
				prefs.NotesEditorWidth = *patch.NotesEditorWidth
			default:
				return fmt.Errorf("%w: invalid Notes editor width", ErrValidation)
			}
		}
		if destination := patch.NotesAttachmentDestination; destination != nil {
			switch destination.Location {
			case "note_folder", "same_folder":
				if destination.FolderID != "" {
					return fmt.Errorf("%w: a folder ID is only allowed for a custom attachment destination", ErrValidation)
				}
			case "custom":
				if destination.FolderID != "" {
					row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{WorkspaceID: p.WorkspaceID, ID: destination.FolderID})
					if errors.Is(err, sql.ErrNoRows) || (err == nil && row.Kind != "folder") {
						return ErrNotFound
					}
					if err != nil {
						return err
					}
				}
			default:
				return fmt.Errorf("%w: invalid Notes attachment destination", ErrValidation)
			}
			prefs.NotesAttachmentDestination = *destination
		}
		if patch.NotesAutoUpdateLinks != nil {
			prefs.NotesAutoUpdateLinks = *patch.NotesAutoUpdateLinks
		}
		if patch.NotesAttachmentSyntax != nil {
			prefs.NotesAttachmentSyntax = *patch.NotesAttachmentSyntax
		}
		if patch.NotesTemplatesFolderID != nil {
			prefs.NotesTemplatesFolderID = *patch.NotesTemplatesFolderID
		}
		// Deprecated notes_daily_folder_id and notes_daily_template_id on patch
		// are accepted and ignored so stale browser tabs never receive 422.
		if patch.CalendarWeekStart != nil {
			prefs.CalendarWeekStart = *patch.CalendarWeekStart
		}
		if patch.CalendarTimeFormat != nil {
			prefs.CalendarTimeFormat = *patch.CalendarTimeFormat
		}
		if zone := patch.CalendarTimezone; zone != nil {
			if *zone != "" {
				if _, err := time.LoadLocation(*zone); err != nil || *zone == "Local" {
					return fmt.Errorf("%w: invalid Calendar time zone", ErrValidation)
				}
			}
			prefs.CalendarTimezone = *zone
		}
		if patch.DateFormat != nil {
			switch *patch.DateFormat {
			case "auto", "mdy", "dmy", "ymd":
				prefs.DateFormat = *patch.DateFormat
			default:
				return fmt.Errorf("%w: invalid date format", ErrValidation)
			}
		}
		if patch.CalendarBirthdaysEnabled != nil {
			prefs.CalendarBirthdaysEnabled = *patch.CalendarBirthdaysEnabled
		}
		if patch.CalendarBirthdaysVisible != nil {
			prefs.CalendarBirthdaysVisible = *patch.CalendarBirthdaysVisible
		}
		if patch.CalendarBirthdaysDAVExposed != nil {
			prefs.CalendarBirthdaysDAVExposed = *patch.CalendarBirthdaysDAVExposed
		}
		if patch.CalendarTasksEnabled != nil {
			prefs.CalendarTasksEnabled = *patch.CalendarTasksEnabled
		}
		if patch.CalendarTasksVisible != nil {
			prefs.CalendarTasksVisible = *patch.CalendarTasksVisible
		}
		if patch.CalendarTasksDAVExposed != nil {
			prefs.CalendarTasksDAVExposed = *patch.CalendarTasksDAVExposed
		}
		if patch.CalendarDesktopNotifications != nil {
			prefs.CalendarDesktopNotifications = *patch.CalendarDesktopNotifications
		}
		if calID := patch.CalendarDefaultID; calID != nil {
			if *calID != "" {
				cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: *calID})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				}
				if err != nil {
					return err
				}
				if cal.ReadOnly {
					return fmt.Errorf("%w: default Calendar must be writable", ErrValidation)
				}
			}
			prefs.CalendarDefaultID = *calID
		}
		if patch.CalendarAutoApplyTrustedMailUpdates != nil {
			prefs.CalendarAutoApplyTrustedMailUpdates = *patch.CalendarAutoApplyTrustedMailUpdates
		}
		if patch.MailLayout != nil {
			switch *patch.MailLayout {
			case "right_split", "bottom_split", "list":
				prefs.MailLayout = *patch.MailLayout
			default:
				return fmt.Errorf("%w: invalid Mail layout", ErrValidation)
			}
		}
		if patch.MailDensity != nil {
			switch *patch.MailDensity {
			case "compact", "comfortable":
				prefs.MailDensity = *patch.MailDensity
			default:
				return fmt.Errorf("%w: invalid Mail density", ErrValidation)
			}
		}
		if patch.MailConversationGrouping != nil {
			prefs.MailConversationGrouping = *patch.MailConversationGrouping
		}
		if patch.MailMarkReadDelay != nil {
			switch *patch.MailMarkReadDelay {
			case "short_pause", "immediate", "manual":
				prefs.MailMarkReadDelay = *patch.MailMarkReadDelay
			default:
				return fmt.Errorf("%w: invalid Mail mark-as-read delay", ErrValidation)
			}
		}
		if patch.MailMarkReadOnTrash != nil {
			prefs.MailMarkReadOnTrash = *patch.MailMarkReadOnTrash
		}
		if patch.MailMarkReadOnArchive != nil {
			prefs.MailMarkReadOnArchive = *patch.MailMarkReadOnArchive
		}
		if patch.MailMarkReadOnMove != nil {
			prefs.MailMarkReadOnMove = *patch.MailMarkReadOnMove
		}
		if patch.MailUndoSendSeconds != nil {
			switch *patch.MailUndoSendSeconds {
			case 0, 5, 10, 30:
				prefs.MailUndoSendSeconds = *patch.MailUndoSendSeconds
			default:
				return fmt.Errorf("%w: undo send delay must be 0, 5, 10, or 30 seconds", ErrValidation)
			}
		}
		if patch.MailInlineImageSize != nil {
			switch *patch.MailInlineImageSize {
			case "small", "medium", "large", "original":
				prefs.MailInlineImageSize = *patch.MailInlineImageSize
			default:
				return fmt.Errorf("%w: invalid Mail inline image size", ErrValidation)
			}
		}
		if patch.MailSendChecksEnabled != nil {
			prefs.MailSendChecksEnabled = *patch.MailSendChecksEnabled
		}
		if patch.MailSuggestFollowUp != nil {
			prefs.MailSuggestFollowUp = *patch.MailSuggestFollowUp
		}
		if patch.MailTabTitleCount != nil {
			prefs.MailTabTitleCount = *patch.MailTabTitleCount
		}
		if patch.MailDesktopNotifications != nil {
			prefs.MailDesktopNotifications = *patch.MailDesktopNotifications
		}
		if patch.MailFollowUpDesktopNotifications != nil {
			prefs.MailFollowUpDesktopNotifications = *patch.MailFollowUpDesktopNotifications
		}
		if calID := patch.MailInviteCalendarID; calID != nil {
			if *calID != "" {
				cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: *calID})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				}
				if err != nil {
					return err
				}
				if cal.ReadOnly {
					return fmt.Errorf("%w: invitation Calendar must be writable", ErrValidation)
				}
			}
			prefs.MailInviteCalendarID = *calID
		}
		if accountID := patch.MailStartupAccountID; accountID != nil {
			if *accountID != "" {
				if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: p.WorkspaceID, ID: *accountID}); errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				} else if err != nil {
					return err
				}
			}
			prefs.MailStartupAccountID = *accountID
		}
		if patch.MailHiddenViews != nil {
			hidden, err := normalizeMailHiddenViews(patch.MailHiddenViews)
			if err != nil {
				return err
			}
			prefs.MailHiddenViews = hidden
		}
		if patch.MailPurchasesIncludeShipping != nil {
			prefs.MailPurchasesIncludeShipping = *patch.MailPurchasesIncludeShipping
		}
		if patch.MailSwipeLeft != nil {
			if !isValidMailSwipeAction(*patch.MailSwipeLeft) {
				return fmt.Errorf("%w: invalid Mail left swipe action", ErrValidation)
			}
			prefs.MailSwipeLeft = *patch.MailSwipeLeft
		}
		if patch.MailSwipeRight != nil {
			if !isValidMailSwipeAction(*patch.MailSwipeRight) {
				return fmt.Errorf("%w: invalid Mail right swipe action", ErrValidation)
			}
			prefs.MailSwipeRight = *patch.MailSwipeRight
		}
		if patch.TasksAutoArchive != nil {
			switch *patch.TasksAutoArchive {
			case "1w", "2w", "1m", "never":
				prefs.TasksAutoArchive = *patch.TasksAutoArchive
			default:
				return fmt.Errorf("%w: invalid Tasks auto-archive duration", ErrValidation)
			}
		}
		if patch.TasksDefaultTimedReminder != nil {
			switch *patch.TasksDefaultTimedReminder {
			case "none", "at_time", "5m", "15m", "30m", "60m", "1d":
				prefs.TasksDefaultTimedReminder = *patch.TasksDefaultTimedReminder
			default:
				return fmt.Errorf("%w: invalid Tasks default timed reminder", ErrValidation)
			}
		}
		if patch.TasksDefaultDateReminder != nil {
			switch *patch.TasksDefaultDateReminder {
			case "none", "on_day", "day_before":
				prefs.TasksDefaultDateReminder = *patch.TasksDefaultDateReminder
			default:
				return fmt.Errorf("%w: invalid Tasks default date reminder", ErrValidation)
			}
		}
		if patch.TasksDateReminderTime != nil {
			if !isValidClockTime(*patch.TasksDateReminderTime) {
				return fmt.Errorf("%w: invalid Tasks date reminder time", ErrValidation)
			}
			prefs.TasksDateReminderTime = *patch.TasksDateReminderTime
		}
		if patch.TasksFloatShown != nil {
			prefs.TasksFloatShown = *patch.TasksFloatShown
		}
		if src := patch.TasksFloatSource; src != nil {
			switch *src {
			case "today", "upcoming", "inbox":
				prefs.TasksFloatSource = *src
			default:
				if !strings.HasPrefix(*src, string(id.PrefixTaskColumn)+"_") {
					return fmt.Errorf("%w: invalid Tasks float source", ErrValidation)
				}
				if _, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
					WorkspaceID: p.WorkspaceID,
					ID:          *src,
				}); errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				} else if err != nil {
					return err
				}
				prefs.TasksFloatSource = *src
			}
		}
		if patch.TasksDesktopNotifications != nil {
			prefs.TasksDesktopNotifications = *patch.TasksDesktopNotifications
		}
		if patch.WorkbenchTaskScope != nil {
			switch *patch.WorkbenchTaskScope {
			case "columns", "today", "upcoming":
				prefs.WorkbenchTaskScope = *patch.WorkbenchTaskScope
			default:
				return fmt.Errorf("%w: invalid Workbench task scope", ErrValidation)
			}
		}
		if patch.WorkbenchTaskColumns != nil {
			if len(patch.WorkbenchTaskColumns) > maxWorkbenchTaskColumns {
				return fmt.Errorf("%w: at most %d Workbench task columns", ErrValidation, maxWorkbenchTaskColumns)
			}
			if len(patch.WorkbenchTaskColumns) == 0 {
				prefs.WorkbenchTaskColumns = []string{}
			} else {
				valid, err := workspaceTaskColumnSet(ctx, q, p.WorkspaceID)
				if err != nil {
					return err
				}
				seen := make(map[string]struct{}, len(patch.WorkbenchTaskColumns))
				normalized := make([]string, 0, len(patch.WorkbenchTaskColumns))
				for _, colID := range patch.WorkbenchTaskColumns {
					if !strings.HasPrefix(colID, string(id.PrefixTaskColumn)+"_") {
						return fmt.Errorf("%w: invalid Workbench task column ID", ErrValidation)
					}
					if _, ok := valid[colID]; !ok {
						return ErrNotFound
					}
					if _, dup := seen[colID]; dup {
						continue
					}
					seen[colID] = struct{}{}
					normalized = append(normalized, colID)
				}
				prefs.WorkbenchTaskColumns = normalized
			}
		}
		if patch.WorkbenchTaskTags != nil {
			tags, err := normalizeWorkbenchTaskTags(patch.WorkbenchTaskTags)
			if err != nil {
				return err
			}
			prefs.WorkbenchTaskTags = tags
		}
		if patch.ShowHiddenFiles != nil {
			prefs.ShowHiddenFiles = *patch.ShowHiddenFiles
		}
		if patch.ExternalLookupsEnabled != nil {
			prefs.ExternalLookupsEnabled = *patch.ExternalLookupsEnabled
		}
		if shortcuts != nil {
			prefs.Shortcuts = *shortcuts
		}
		now := s.clock.Now().UTC()
		prefs.UpdatedAt = &now
		prefs.ETag = preferenceETag(revision + 1)
		raw, err := json.Marshal(prefs)
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(now)
		if err := q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: p.WorkspaceID, Document: string(raw), Revision: revision + 1, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if prefs.CalendarBirthdaysEnabled != prevBirthdaysEnabled || prefs.CalendarBirthdaysDAVExposed != prevBirthdaysDAVExposed {
			if _, err := virtualdav.RotateEpochTx(ctx, q, p.WorkspaceID, virtualdav.KindBirthdays, nowStr); err != nil {
				return err
			}
		}
		if prefs.CalendarTasksEnabled != prevTasksEnabled || prefs.CalendarTasksDAVExposed != prevTasksDAVExposed || prefs.CalendarTimezone != prevCalendarTimezone {
			if _, err := virtualdav.RotateEpochTx(ctx, q, p.WorkspaceID, virtualdav.KindTasks, nowStr); err != nil {
				return err
			}
		}
		for _, hook := range s.preferencesChangedHooks() {
			if err := hook(ctx, q, p.WorkspaceID, prevPrefs, prefs); err != nil {
				return err
			}
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: p.WorkspaceID, Pillar: "settings", ResourceType: "preferences", ResourceID: p.UserID,
			Op: wsync.OpUpsert, ETag: prefs.ETag,
		})
		if err != nil {
			return err
		}
		prefs.LatestSeq = change.Seq
		return nil
	})
	if err == nil && s.onWorkspaceChange != nil {
		s.onWorkspaceChange(change)
	}
	return prefs, err
}

func isValidMailHiddenView(slug string) bool {
	switch slug {
	case "vip", "invites", "notifications", "newsletters", "purchases":
		return true
	default:
		return false
	}
}

func isValidMailSwipeAction(action string) bool {
	switch action {
	case "archive", "trash", "toggle_read", "snooze", "pin", "star", "move", "none":
		return true
	default:
		return false
	}
}

func normalizeMailHiddenViews(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, slug := range raw {
		if !isValidMailHiddenView(slug) {
			return nil, fmt.Errorf("%w: invalid mail hidden view %q", ErrValidation, slug)
		}
		if _, dup := seen[slug]; dup {
			continue
		}
		seen[slug] = struct{}{}
		out = append(out, slug)
	}
	return out, nil
}

func sanitizeStoredMailHiddenViews(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, slug := range raw {
		if !isValidMailHiddenView(slug) {
			continue
		}
		if _, dup := seen[slug]; dup {
			continue
		}
		seen[slug] = struct{}{}
		out = append(out, slug)
	}
	return out
}

func normalizeWorkbenchTaskTags(raw []string) ([]string, error) {
	if len(raw) > maxWorkbenchTaskTags {
		return nil, fmt.Errorf("%w: at most %d Workbench task tags", ErrValidation, maxWorkbenchTaskTags)
	}
	if len(raw) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		normTag := notemeta.NormalizeTag(item)
		if normTag == "" {
			return nil, fmt.Errorf("%w: invalid Workbench task tag %q", ErrValidation, item)
		}
		if _, dup := seen[normTag]; dup {
			continue
		}
		seen[normTag] = struct{}{}
		out = append(out, normTag)
	}
	return out, nil
}

func workspaceTaskColumnSet(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]struct{}, error) {
	cols, err := q.ListTaskColumns(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	valid := make(map[string]struct{}, len(cols))
	for _, col := range cols {
		valid[col.ID] = struct{}{}
	}
	return valid, nil
}

func isValidClockTime(raw string) bool {
	if len(raw) != 5 || raw[2] != ':' {
		return false
	}
	for _, i := range []int{0, 1, 3, 4} {
		if raw[i] < '0' || raw[i] > '9' {
			return false
		}
	}
	hh := int(raw[0]-'0')*10 + int(raw[1]-'0')
	mm := int(raw[3]-'0')*10 + int(raw[4]-'0')
	return hh <= 23 && mm <= 59
}

func isValidBadgeMode(mode string) bool {
	switch mode {
	case "count", "dot", "off":
		return true
	default:
		return false
	}
}

func isValidTheme(theme string) bool {
	switch theme {
	case "graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal":
		return true
	default:
		return false
	}
}

func matchesPreferences(header, etag string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for candidate := range strings.SplitSeq(header, ",") {
		if strings.TrimSpace(candidate) == etag {
			return true
		}
	}
	return false
}
