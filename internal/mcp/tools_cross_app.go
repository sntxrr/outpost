package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const (
	defaultAgendaDays        = 7
	maxAgendaWindowDays      = 90
	maxAgendaOccurrences     = 250
	maxAgendaTasks           = 250
	agendaOccurrencePageSize = 100
	agendaTaskPageSize       = 200
	maxSearchExcerptBytes    = 1024
)

func init() {
	registerToolSet(registerCrossAppTools)
}

func registerCrossAppTools(r *ToolRegistrar) {
	deps := r.Deps()
	wsSearch := search.NewWorkspaceSearch(search.WorkspaceSearchDeps{
		Mail:       deps.Mail,
		Drive:      deps.Drive,
		Calendar:   deps.Calendar,
		Contacts:   deps.Contacts,
		Tasks:      deps.Tasks,
		Embeddings: deps.Embeddings,
	})

	AddTool(r, ToolSpec{
		Name: "search",
		App:  "cross_app",
		Tier: "read",
		Allowed: func(p auth.MCPPermissions) bool {
			return p.Mail.Read || p.Drive.Read || p.Notes.Read || p.Calendar.Read || p.Contacts.Read || p.Tasks.Read
		},
	}, &sdkmcp.Tool{
		Name:        "search",
		Title:       "Search Workspace",
		Description: "Search across readable Workspace Apps (Email, Drive, Notes, Calendar, Contacts, Tasks) using native per-App filters, universal #tag / -#tag shorthand, and automatic hybrid Semantic Search when enabled. Defaults to 10 hits per App (25 when scoped to a single App) and supports cursor pagination when scoped to a single App.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Search Workspace",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in SearchInput) (*sdkmcp.CallToolResult, SearchOutput, error) {
		return handleSearchTool(ctx, deps, wsSearch, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_agenda",
		App:  "cross_app",
		Tier: "read",
		Allowed: func(p auth.MCPPermissions) bool {
			return p.Calendar.Read || p.Tasks.Read
		},
	}, &sdkmcp.Tool{
		Name:        "get_agenda",
		Title:       "Get Agenda",
		Description: "Return upcoming Calendar occurrences and open due/overdue Tasks over a date window (default today + 7 days in the Workspace timezone, maximum 90 days), gated to whichever of Calendar and Tasks this connection can read.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Agenda",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetAgendaInput) (*sdkmcp.CallToolResult, GetAgendaOutput, error) {
		return handleGetAgendaTool(ctx, deps, in)
	})
}

// SearchInput defines arguments for the Cross-App search tool.
type SearchInput struct {
	Query    string   `json:"query" jsonschema:"Search query supporting per-App filters, #tag / -#tag shorthand, and optional leading App scope (in:mail, in:drive, in:notes, in:calendar, in:contacts, in:tasks)."`
	Apps     []string `json:"apps,omitempty" jsonschema:"Optional list of Apps to search (mail, drive, notes, calendar, contacts, tasks). Disallowed Apps are ignored."`
	Limit    int      `json:"limit,omitempty" jsonschema:"Maximum hits per App (default 10 multi-App, 25 single-App)."`
	Cursor   string   `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor (valid only when scoped to a single App)."`
	Timezone string   `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override for date-sensitive Tasks filters."`
}

// SearchMailHit is a compact Email search result with untrusted external fields wrapped.
type SearchMailHit struct {
	ID             string         `json:"id"`
	ThreadID       string         `json:"thread_id"`
	AccountID      string         `json:"account_id"`
	FolderID       string         `json:"folder_id"`
	FolderName     string         `json:"folder_name"`
	FolderRole     string         `json:"folder_role,omitempty"`
	Subject        UntrustedText  `json:"subject"`
	From           *UntrustedText `json:"from,omitempty"`
	Date           string         `json:"date"`
	Unread         bool           `json:"unread"`
	Flagged        bool           `json:"flagged"`
	HasAttachments bool           `json:"has_attachments"`
	Excerpt        *UntrustedText `json:"excerpt,omitempty"`
}

// SearchDriveHit is a compact Drive search result (never exposing Notes/ or Share Link fields).
type SearchDriveHit struct {
	ID            string         `json:"id"`
	ParentID      string         `json:"parent_id,omitempty"`
	Name          string         `json:"name"`
	Kind          string         `json:"kind"`
	Path          string         `json:"path"`
	SizeBytes     int64          `json:"size_bytes"`
	MediaCategory string         `json:"media_category"`
	MediaType     string         `json:"media_type,omitempty"`
	ModifiedAt    *time.Time     `json:"modified_at,omitempty"`
	Tags          []string       `json:"tags"`
	Excerpt       *UntrustedText `json:"excerpt,omitempty"`
}

// SearchNoteHit is a compact Note search result with structured tags.
type SearchNoteHit struct {
	ID           string     `json:"id"`
	NoteFolderID string     `json:"note_folder_id"`
	Title        string     `json:"title"`
	Path         string     `json:"path"`
	ModifiedAt   *time.Time `json:"modified_at,omitempty"`
	Tags         []string   `json:"tags"`
	Excerpt      string     `json:"excerpt,omitempty"`
}

// SearchCalendarHit is a compact Calendar search result.
type SearchCalendarHit struct {
	ID           string         `json:"id"`
	CalendarID   string         `json:"calendar_id"`
	Calendar     string         `json:"calendar"`
	Summary      UntrustedText  `json:"summary"`
	Start        string         `json:"start"`
	RecurrenceID string         `json:"recurrence_id,omitempty"`
	Excerpt      *UntrustedText `json:"excerpt,omitempty"`
}

// SearchContactHit is a compact Contact search result.
type SearchContactHit struct {
	ID            string   `json:"id"`
	AddressBookID string   `json:"address_book_id"`
	AddressBook   string   `json:"address_book"`
	Name          string   `json:"name"`
	Organization  string   `json:"organization,omitempty"`
	Emails        []string `json:"emails"`
	Excerpt       string   `json:"excerpt,omitempty"`
}

// SearchTaskHit is a compact Task search result with structured tags.
type SearchTaskHit struct {
	ID          string   `json:"id"`
	Ref         string   `json:"ref"`
	ParentID    *string  `json:"parent_id,omitempty"`
	ParentRef   *string  `json:"parent_ref,omitempty"`
	ParentTitle *string  `json:"parent_title,omitempty"`
	ColumnID    string   `json:"column_id"`
	ColumnName  string   `json:"column_name"`
	Title       string   `json:"title"`
	Priority    string   `json:"priority"`
	DueDate     *string  `json:"due_date,omitempty"`
	DueTime     *string  `json:"due_time,omitempty"`
	StartDate   *string  `json:"start_date,omitempty"`
	IsDone      bool     `json:"is_done"`
	Pinned      bool     `json:"pinned,omitempty"`
	Tags        []string `json:"tags"`
	Excerpt     string   `json:"excerpt,omitempty"`
}

// SearchOutput is the structured response for the Cross-App search tool.
type SearchOutput struct {
	SearchedApps  []string            `json:"searched_apps"`
	SingleApp     string              `json:"single_app,omitempty"`
	Mail          []SearchMailHit     `json:"mail"`
	Drive         []SearchDriveHit    `json:"drive"`
	Notes         []SearchNoteHit     `json:"notes"`
	Calendar      []SearchCalendarHit `json:"calendar"`
	Contacts      []SearchContactHit  `json:"contacts"`
	Tasks         []SearchTaskHit     `json:"tasks"`
	NextCursor    string              `json:"next_cursor,omitempty"`
	HasMore       bool                `json:"has_more"`
	Truncated     bool                `json:"truncated"`
	TotalBytes    int                 `json:"total_bytes"`
	ReturnedBytes int                 `json:"returned_bytes"`
}

// TrimToBudget sheds trailing hits round-robin across App buckets until the
// marshaled SearchOutput fits within budget bytes.
func (o *SearchOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}

	o.Truncated = true
	o.HasMore = true
	// Dropping trailing hits invalidates any single-App pagination cursor
	// computed from the full page; clear it so clients never silently skip hits.
	o.NextCursor = ""
	o.TotalBytes = origBytes
	for {
		trimmedAny := false
		if len(o.Mail) > 0 {
			o.Mail = o.Mail[:len(o.Mail)-1]
			trimmedAny = true
		}
		if len(o.Drive) > 0 {
			o.Drive = o.Drive[:len(o.Drive)-1]
			trimmedAny = true
		}
		if len(o.Notes) > 0 {
			o.Notes = o.Notes[:len(o.Notes)-1]
			trimmedAny = true
		}
		if len(o.Calendar) > 0 {
			o.Calendar = o.Calendar[:len(o.Calendar)-1]
			trimmedAny = true
		}
		if len(o.Contacts) > 0 {
			o.Contacts = o.Contacts[:len(o.Contacts)-1]
			trimmedAny = true
		}
		if len(o.Tasks) > 0 {
			o.Tasks = o.Tasks[:len(o.Tasks)-1]
			trimmedAny = true
		}
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			// Re-marshal once to stabilize ReturnedBytes digit width.
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
		if !trimmedAny {
			return false
		}
	}
}

func handleSearchTool(ctx context.Context, deps Dependencies, wsSearch *search.WorkspaceSearch, in SearchInput) (*sdkmcp.CallToolResult, SearchOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, SearchOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok {
		return nil, SearchOutput{}, auth.ErrMCPPermissionDenied
	}

	rawQuery := strings.TrimSpace(in.Query)
	if rawQuery == "" {
		return nil, SearchOutput{}, NewToolInputError("query is required")
	}
	if in.Limit < 0 {
		return nil, SearchOutput{}, NewToolInputError("limit must be a positive integer")
	}

	allowedApps := readableSearchApps(grant.Effective)
	if len(allowedApps) == 0 {
		return nil, SearchOutput{}, auth.ErrMCPPermissionDenied
	}

	var selectedApps []search.App
	if len(in.Apps) > 0 {
		seen := make(map[search.App]bool, len(in.Apps))
		for _, raw := range in.Apps {
			app, ok := search.ParseApp(raw)
			if !ok {
				return nil, SearchOutput{}, NewToolInputErrorf("unknown app %q; valid apps are mail, drive, notes, calendar, contacts, tasks", raw)
			}
			if !seen[app] {
				seen[app] = true
				selectedApps = append(selectedApps, app)
			}
		}
	}

	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, SearchOutput{}, err
	}

	targetApps := search.ResolveTargetApps(rawQuery, allowedApps, selectedApps)
	limit := in.Limit
	if len(targetApps) == 1 {
		if limit == 0 || limit > DefaultSearchSingleAppLimit {
			limit = DefaultSearchSingleAppLimit
		}
	} else {
		if limit == 0 || limit > DefaultSearchPerAppLimit {
			limit = DefaultSearchPerAppLimit
		}
	}

	res, err := wsSearch.Search(ctx, principal.WorkspaceID, search.WorkspaceSearchParams{
		Query:              rawQuery,
		AllowedApps:        allowedApps,
		Apps:               selectedApps,
		Limit:              limit,
		Cursor:             strings.TrimSpace(in.Cursor),
		Timezone:           tz,
		ExcludeNoteFolders: true,
	})
	if err != nil {
		return nil, SearchOutput{}, err
	}

	searchedNames := make([]string, 0, len(targetApps))
	for _, a := range targetApps {
		searchedNames = append(searchedNames, string(a))
	}

	out := SearchOutput{
		SearchedApps: searchedNames,
		SingleApp:    string(res.SingleApp),
		Mail:         shapeMailSearchHits(res.Mail),
		Drive:        shapeDriveSearchHits(res.Drive),
		Notes:        shapeNoteSearchHits(res.Notes),
		Calendar:     shapeCalendarSearchHits(res.Calendar),
		Contacts:     shapeContactSearchHits(res.Contacts),
		Tasks:        shapeTaskSearchHits(res.Tasks),
		HasMore:      res.HasMore,
	}
	if res.NextCursor != nil {
		out.NextCursor = *res.NextCursor
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func readableSearchApps(p auth.MCPPermissions) []search.App {
	out := make([]search.App, 0, 6)
	if p.Mail.Read {
		out = append(out, search.AppMail)
	}
	if p.Drive.Read {
		out = append(out, search.AppDrive)
	}
	if p.Notes.Read {
		out = append(out, search.AppNotes)
	}
	if p.Calendar.Read {
		out = append(out, search.AppCalendar)
	}
	if p.Contacts.Read {
		out = append(out, search.AppContacts)
	}
	if p.Tasks.Read {
		out = append(out, search.AppTasks)
	}
	return out
}

func shapeMailSearchHits(hits []mail.MailSearchHit) []SearchMailHit {
	out := make([]SearchMailHit, 0, len(hits))
	for _, h := range hits {
		subj, _ := TruncateTextUTF8(h.Subject, maxSearchExcerptBytes)
		item := SearchMailHit{
			ID:             h.ID,
			ThreadID:       h.ThreadID,
			AccountID:      h.AccountID,
			FolderID:       h.FolderID,
			FolderName:     h.FolderName,
			FolderRole:     h.FolderRole,
			Subject:        WrapUntrustedText("email_subject", subj),
			Date:           h.ReceivedAt,
			Unread:         !h.IsRead,
			Flagged:        h.IsFlagged,
			HasAttachments: h.HasAttachments,
		}
		if h.From != nil {
			fromText := h.From.Address
			if h.From.Name != "" && h.From.Address != "" {
				fromText = fmt.Sprintf("%s <%s>", h.From.Name, h.From.Address)
			} else if h.From.Name != "" {
				fromText = h.From.Name
			}
			if fromText != "" {
				fromTrunc, _ := TruncateTextUTF8(fromText, maxSearchExcerptBytes)
				wrapped := WrapUntrustedText("email_header", fromTrunc)
				item.From = &wrapped
			}
		}
		if h.Excerpt != nil && h.Excerpt.Text != "" {
			ex, _ := TruncateTextUTF8(h.Excerpt.Text, maxSearchExcerptBytes)
			wrapped := WrapUntrustedText("email_excerpt", ex)
			item.Excerpt = &wrapped
		}
		out = append(out, item)
	}
	return out
}

func shapeDriveSearchHits(hits []drive.SearchHit) []SearchDriveHit {
	out := make([]SearchDriveHit, 0, len(hits))
	for _, h := range hits {
		tags := h.Tags
		if tags == nil {
			tags = []string{}
		}
		item := SearchDriveHit{
			ID:            h.ID,
			ParentID:      h.ParentID,
			Name:          h.Name,
			Kind:          h.Kind,
			Path:          h.Path,
			SizeBytes:     h.SizeBytes,
			MediaCategory: h.MediaCategory,
			MediaType:     h.MediaType,
			ModifiedAt:    h.ModifiedAt,
			Tags:          tags,
		}
		if h.BodySnippet != nil && h.BodySnippet.Text != "" {
			ex, _ := TruncateTextUTF8(h.BodySnippet.Text, maxSearchExcerptBytes)
			wrapped := WrapUntrustedText("drive_excerpt", ex)
			item.Excerpt = &wrapped
		}
		out = append(out, item)
	}
	return out
}

func shapeNoteSearchHits(hits []drive.NoteSearchHit) []SearchNoteHit {
	out := make([]SearchNoteHit, 0, len(hits))
	for _, h := range hits {
		tags := h.Tags
		if tags == nil {
			tags = []string{}
		}
		item := SearchNoteHit{
			ID:           h.ID,
			NoteFolderID: h.NoteFolderID,
			Title:        h.Title,
			Path:         h.Path,
			ModifiedAt:   h.ModifiedAt,
			Tags:         tags,
		}
		if h.Snippet != nil && h.Snippet.Text != "" {
			ex, _ := TruncateTextUTF8(h.Snippet.Text, maxSearchExcerptBytes)
			item.Excerpt = ex
		}
		out = append(out, item)
	}
	return out
}

func shapeCalendarSearchHits(hits []calendar.SearchHit) []SearchCalendarHit {
	out := make([]SearchCalendarHit, 0, len(hits))
	for _, h := range hits {
		summary, _ := TruncateTextUTF8(h.SummaryHighlight.Text, maxSearchExcerptBytes)
		item := SearchCalendarHit{
			ID:           h.ID,
			CalendarID:   h.CalendarID,
			Calendar:     h.Calendar,
			Summary:      WrapUntrustedText("calendar_summary", summary),
			Start:        h.Start,
			RecurrenceID: h.RecurrenceID,
		}
		if h.Snippet != nil && h.Snippet.Text != "" {
			ex, _ := TruncateTextUTF8(h.Snippet.Text, maxSearchExcerptBytes)
			wrapped := WrapUntrustedText("calendar_excerpt", ex)
			item.Excerpt = &wrapped
		}
		out = append(out, item)
	}
	return out
}

func shapeContactSearchHits(hits []contacts.SearchHit) []SearchContactHit {
	out := make([]SearchContactHit, 0, len(hits))
	for _, h := range hits {
		emails := h.Emails
		if emails == nil {
			emails = []string{}
		}
		item := SearchContactHit{
			ID:            h.ID,
			AddressBookID: h.AddressBookID,
			AddressBook:   h.AddressBook,
			Name:          h.NameHighlight.Text,
			Organization:  h.Organization,
			Emails:        emails,
		}
		if h.Snippet != nil && h.Snippet.Text != "" {
			ex, _ := TruncateTextUTF8(h.Snippet.Text, maxSearchExcerptBytes)
			item.Excerpt = ex
		}
		out = append(out, item)
	}
	return out
}

func shapeTaskSearchHits(hits []tasks.TaskSearchHit) []SearchTaskHit {
	out := make([]SearchTaskHit, 0, len(hits))
	for _, h := range hits {
		tags := h.Tags
		if tags == nil {
			tags = []string{}
		}
		item := SearchTaskHit{
			ID:          h.ID,
			Ref:         h.Ref,
			ParentID:    h.ParentID,
			ParentRef:   h.ParentRef,
			ParentTitle: h.ParentTitle,
			ColumnID:    h.ColumnID,
			ColumnName:  h.ColumnName,
			Title:       h.Title,
			Priority:    h.Priority,
			DueDate:     h.DueDate,
			DueTime:     h.DueTime,
			StartDate:   h.StartDate,
			IsDone:      h.IsDone,
			Pinned:      h.Pinned,
			Tags:        tags,
		}
		if h.Excerpt != nil && h.Excerpt.Text != "" {
			ex, _ := TruncateTextUTF8(h.Excerpt.Text, maxSearchExcerptBytes)
			item.Excerpt = ex
		}
		out = append(out, item)
	}
	return out
}

// GetAgendaInput defines arguments for the Cross-App get_agenda tool.
type GetAgendaInput struct {
	StartDate      string `json:"start_date,omitempty" jsonschema:"Inclusive start date (YYYY-MM-DD) in the Workspace timezone. Defaults to today."`
	EndDate        string `json:"end_date,omitempty" jsonschema:"Inclusive end date (YYYY-MM-DD) in the Workspace timezone. Defaults to start_date + 7 days; maximum window is 90 days."`
	Days           int    `json:"days,omitempty" jsonschema:"Optional window length in days (1-90) when end_date is omitted. Defaults to 7."`
	Timezone       string `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override (defaults to Workspace calendar_timezone, or UTC)."`
	IncludeOverdue *bool  `json:"include_overdue,omitempty" jsonschema:"Include open overdue Tasks due before today (default true when Tasks: Read is allowed)."`
}

// AgendaEvent represents one expanded Calendar occurrence in get_agenda.
type AgendaEvent struct {
	ID            string        `json:"id"`
	CalendarID    string        `json:"calendar_id"`
	Summary       UntrustedText `json:"summary"`
	Start         string        `json:"start"`
	StartZone     string        `json:"start_zone,omitempty"`
	End           string        `json:"end"`
	EndZone       string        `json:"end_zone,omitempty"`
	Recurring     bool          `json:"recurring"`
	RecurrenceID  string        `json:"recurrence_id,omitempty"`
	Participation string        `json:"participation,omitempty"`
	ETag          string        `json:"etag"`
}

// AgendaTask represents one open due or overdue Task in get_agenda.
type AgendaTask struct {
	ID          string   `json:"id"`
	Ref         string   `json:"ref"`
	ParentID    *string  `json:"parent_id,omitempty"`
	ParentTitle *string  `json:"parent_title,omitempty"`
	ColumnID    string   `json:"column_id"`
	Title       string   `json:"title"`
	Priority    string   `json:"priority"`
	DueDate     string   `json:"due_date"`
	DueTime     *string  `json:"due_time,omitempty"`
	Overdue     bool     `json:"overdue"`
	IsBlocked   bool     `json:"is_blocked,omitempty"`
	Tags        []string `json:"tags"`
}

// GetAgendaOutput is the structured response for the Cross-App get_agenda tool.
type GetAgendaOutput struct {
	StartDate        string        `json:"start_date"`
	EndDate          string        `json:"end_date"`
	Today            string        `json:"today"`
	Timezone         string        `json:"timezone"`
	IncludedApps     []string      `json:"included_apps"`
	Events           []AgendaEvent `json:"events"`
	Tasks            []AgendaTask  `json:"tasks"`
	EventsIncomplete bool          `json:"events_incomplete,omitempty"`
	HasMore          bool          `json:"has_more"`
	Truncated        bool          `json:"truncated"`
	TotalBytes       int           `json:"total_bytes"`
	ReturnedBytes    int           `json:"returned_bytes"`
}

// TrimToBudget trims trailing Events/Tasks until GetAgendaOutput fits within budget.
func (o *GetAgendaOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}

	o.Truncated = true
	o.HasMore = true
	o.TotalBytes = origBytes
	for {
		trimmed := false
		if len(o.Events) > 0 {
			o.Events = o.Events[:len(o.Events)-1]
			trimmed = true
		}
		if len(o.Tasks) > 0 {
			o.Tasks = o.Tasks[:len(o.Tasks)-1]
			trimmed = true
		}
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
		if !trimmed {
			return false
		}
	}
}

func handleGetAgendaTool(ctx context.Context, deps Dependencies, in GetAgendaInput) (*sdkmcp.CallToolResult, GetAgendaOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, GetAgendaOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || (!grant.Effective.Calendar.Read && !grant.Effective.Tasks.Read) {
		return nil, GetAgendaOutput{}, auth.ErrMCPPermissionDenied
	}

	tz, loc, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, GetAgendaOutput{}, err
	}

	now := time.Now()
	if deps.Clock != nil {
		now = deps.Clock.Now()
	}
	todayStr := now.In(loc).Format(time.DateOnly)
	todayTime, _ := time.Parse(time.DateOnly, todayStr)

	startTime := todayTime
	if raw := strings.TrimSpace(in.StartDate); raw != "" {
		parsed, perr := time.Parse(time.DateOnly, raw)
		if perr != nil || parsed.Year() < 1 {
			return nil, GetAgendaOutput{}, NewToolInputError("start_date must be a valid YYYY-MM-DD date")
		}
		startTime = parsed
	}

	var endTime time.Time
	if raw := strings.TrimSpace(in.EndDate); raw != "" {
		parsed, perr := time.Parse(time.DateOnly, raw)
		if perr != nil || parsed.Year() < 1 {
			return nil, GetAgendaOutput{}, NewToolInputError("end_date must be a valid YYYY-MM-DD date")
		}
		if parsed.Before(startTime) {
			return nil, GetAgendaOutput{}, NewToolInputError("end_date must not be before start_date")
		}
		if parsed.After(startTime.AddDate(0, 0, maxAgendaWindowDays-1)) {
			return nil, GetAgendaOutput{}, NewToolInputErrorf("agenda window must not exceed %d days", maxAgendaWindowDays)
		}
		endTime = parsed
	} else {
		days := in.Days
		if days == 0 {
			days = defaultAgendaDays
		}
		if days < 1 || days > maxAgendaWindowDays {
			return nil, GetAgendaOutput{}, NewToolInputErrorf("days must be between 1 and %d", maxAgendaWindowDays)
		}
		endTime = startTime.AddDate(0, 0, days-1)
	}

	startStr := startTime.Format(time.DateOnly)
	endStr := endTime.Format(time.DateOnly)
	exclusiveEndStr := endTime.AddDate(0, 0, 1).Format(time.DateOnly)

	includeOverdue := true
	if in.IncludeOverdue != nil {
		includeOverdue = *in.IncludeOverdue
	}

	out := GetAgendaOutput{
		StartDate:    startStr,
		EndDate:      endStr,
		Today:        todayStr,
		Timezone:     tz,
		IncludedApps: []string{},
		Events:       []AgendaEvent{},
		Tasks:        []AgendaTask{},
	}

	if grant.Effective.Calendar.Read {
		out.IncludedApps = append(out.IncludedApps, "calendar")
		if deps.Calendar == nil || deps.Calendar() == nil {
			return nil, GetAgendaOutput{}, search.ErrServiceUnavailable
		}
		calSvc := deps.Calendar()
		after := ""
		for len(out.Events) < maxAgendaOccurrences {
			remaining := maxAgendaOccurrences - len(out.Events)
			pageLimit := agendaOccurrencePageSize
			if remaining < pageLimit {
				pageLimit = remaining
			}
			page, err := calSvc.ListOccurrences(ctx, principal.WorkspaceID, startStr, exclusiveEndStr, tz, after, pageLimit)
			if err != nil {
				return nil, GetAgendaOutput{}, err
			}
			if page.Incomplete {
				out.EventsIncomplete = true
			}
			for _, ev := range page.Items {
				summary, _ := TruncateTextUTF8(ev.Summary, maxSearchExcerptBytes)
				out.Events = append(out.Events, AgendaEvent{
					ID:            ev.ID,
					CalendarID:    ev.CalendarID,
					Summary:       WrapUntrustedText("calendar_summary", summary),
					Start:         ev.Start,
					StartZone:     ev.StartZone,
					End:           ev.End,
					EndZone:       ev.EndZone,
					Recurring:     ev.Recurring,
					RecurrenceID:  ev.RecurrenceID,
					Participation: ev.Participation,
					ETag:          ev.ETag,
				})
			}
			if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
				break
			}
			if len(out.Events) >= maxAgendaOccurrences {
				out.HasMore = true
				out.Truncated = true
				break
			}
			after = *page.NextCursor
		}
	}

	if grant.Effective.Tasks.Read {
		out.IncludedApps = append(out.IncludedApps, "tasks")
		if deps.Tasks == nil || deps.Tasks() == nil {
			return nil, GetAgendaOutput{}, search.ErrServiceUnavailable
		}
		tasksSvc := deps.Tasks()
		dueFrom := ""
		if !includeOverdue {
			dueFrom = startStr
		}
		after := ""
		for len(out.Tasks) < maxAgendaTasks {
			remaining := maxAgendaTasks - len(out.Tasks)
			pageLimit := agendaTaskPageSize
			if remaining < pageLimit {
				pageLimit = remaining
			}
			page, err := tasksSvc.ListTasks(ctx, principal.WorkspaceID, tasks.ListTasksParams{
				DueFrom:  dueFrom,
				DueTo:    endStr,
				OpenOnly: true,
				Timezone: tz,
				After:    after,
				Limit:    pageLimit,
			})
			if err != nil {
				return nil, GetAgendaOutput{}, err
			}
			for _, t := range page.Items {
				if t.CompletedAt != nil || t.DueDate == nil || *t.DueDate == "" {
					continue
				}
				due := *t.DueDate
				overdue := due < todayStr
				inWindow := due >= startStr && due <= endStr
				if !inWindow && !(includeOverdue && overdue) {
					continue
				}
				tags := t.Tags
				if tags == nil {
					tags = []string{}
				}
				out.Tasks = append(out.Tasks, AgendaTask{
					ID:          t.ID,
					Ref:         t.Ref,
					ParentID:    t.ParentID,
					ParentTitle: t.ParentTitle,
					ColumnID:    t.ColumnID,
					Title:       t.Title,
					Priority:    t.Priority,
					DueDate:     due,
					DueTime:     t.DueTime,
					Overdue:     overdue,
					IsBlocked:   t.IsBlocked,
					Tags:        tags,
				})
				if len(out.Tasks) >= maxAgendaTasks {
					break
				}
			}
			if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
				break
			}
			if len(out.Tasks) >= maxAgendaTasks {
				out.HasMore = true
				out.Truncated = true
				break
			}
			after = *page.NextCursor
		}
	}

	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func resolveWorkspaceTimezone(ctx context.Context, deps Dependencies, workspaceID, override string) (string, *time.Location, error) {
	if raw := strings.TrimSpace(override); raw != "" {
		if raw == "Local" {
			return "", nil, NewToolInputError("timezone must be an IANA timezone name (not Local)")
		}
		loc, err := time.LoadLocation(raw)
		if err != nil {
			return "", nil, NewToolInputErrorf("invalid timezone %q: must be an IANA timezone name", raw)
		}
		return raw, loc, nil
	}
	if deps.Settings != nil {
		if svc := deps.Settings(); svc != nil {
			if prefs, err := svc.Preferences(ctx, workspaceID); err == nil {
				if tz := strings.TrimSpace(prefs.CalendarTimezone); tz != "" && tz != "Local" {
					if loc, lerr := time.LoadLocation(tz); lerr == nil {
						return tz, loc, nil
					}
				}
			}
		}
	}
	return "UTC", time.UTC, nil
}
