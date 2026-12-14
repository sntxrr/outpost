package search

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// App identifies one of the six searchable Workspace Apps.
type App string

const (
	AppMail     App = "mail"
	AppDrive    App = "drive"
	AppNotes    App = "notes"
	AppCalendar App = "calendar"
	AppContacts App = "contacts"
	AppTasks    App = "tasks"

	// DefaultWorkspaceSearchLimit is the default per-App hit cap when Limit is 0.
	DefaultWorkspaceSearchLimit = 5
	// MaxWorkspaceSearchLimit is the maximum per-App hit cap accepted by WorkspaceSearch.
	// Capped at 100 so Drive+Notes deduplication overfetch (2*limit) stays within pagination.MaxLimit (200)
	// and matches Mail and Tasks per-App caps.
	MaxWorkspaceSearchLimit = 100
)

var (
	// ErrInvalidApp reports an unknown App name in AllowedApps or Apps.
	ErrInvalidApp = errors.New("search: invalid app")
	// ErrInvalidLimit reports a per-App limit outside [1, MaxWorkspaceSearchLimit].
	ErrInvalidLimit = errors.New("search: limit out of range")
	// ErrCursorRequiresSingleApp reports a pagination cursor supplied to a multi-App search.
	ErrCursorRequiresSingleApp = errors.New("search: cursor pagination requires a single app")
	// ErrServiceUnavailable reports that the required backing search service(s) are unavailable.
	ErrServiceUnavailable = errors.New("search: service unavailable")
)

// AppError wraps an error attributed to a specific App (or empty App when all
// requested services are unavailable), preserving the underlying error for
// errors.Is / errors.As while letting HTTP or MCP callers apply App-specific
// error mapping.
type AppError struct {
	App App
	Err error
}

func (e *AppError) Error() string {
	if e.App == "" {
		return e.Err.Error()
	}
	return fmt.Sprintf("search %s: %v", e.App, e.Err)
}

func (e *AppError) Unwrap() error {
	return e.Err
}

// AllApps returns a fresh slice containing all six Workspace Apps.
func AllApps() []App {
	return []App{
		AppMail,
		AppDrive,
		AppNotes,
		AppCalendar,
		AppContacts,
		AppTasks,
	}
}

func isValidApp(a App) bool {
	switch a {
	case AppMail, AppDrive, AppNotes, AppCalendar, AppContacts, AppTasks:
		return true
	default:
		return false
	}
}

// ParseApp normalizes an App name (accepting "email" as an alias for AppMail).
func ParseApp(raw string) (App, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "mail", "email":
		return AppMail, true
	case "drive":
		return AppDrive, true
	case "notes":
		return AppNotes, true
	case "calendar":
		return AppCalendar, true
	case "contacts":
		return AppContacts, true
	case "tasks":
		return AppTasks, true
	default:
		return "", false
	}
}

// ParseKind maps a singular HTTP search kind ("note", "file", "event", "email",
// "contact", "task") to its canonical App.
func ParseKind(raw string) (App, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "note":
		return AppNotes, true
	case "file":
		return AppDrive, true
	case "event":
		return AppCalendar, true
	case "email":
		return AppMail, true
	case "contact":
		return AppContacts, true
	case "task":
		return AppTasks, true
	default:
		return "", false
	}
}

// WorkspaceSearchDeps supplies lazy service getters for unified cross-App search.
type WorkspaceSearchDeps struct {
	Mail       func() *mail.Service
	Drive      func() *drive.Service
	Calendar   func() *calendar.Service
	Contacts   func() *contacts.Service
	Tasks      func() *tasks.Service
	Embeddings func() *embeddings.Service
}

// WorkspaceSearch runs unified cross-App search across Email, Drive, Notes,
// Calendar, Contacts, and Tasks with explicit allowed-App filtering, single
// query embedding reuse, Drive/Notes deduplication, and single-App cursor
// pagination.
type WorkspaceSearch struct {
	deps WorkspaceSearchDeps
}

// NewWorkspaceSearch constructs a WorkspaceSearch backed by the given service getters.
func NewWorkspaceSearch(deps WorkspaceSearchDeps) *WorkspaceSearch {
	return &WorkspaceSearch{deps: deps}
}

// WorkspaceSearchParams configures one unified cross-App search request.
type WorkspaceSearchParams struct {
	// Query is the raw search string, optionally prefixed with an App scope
	// token (in:mail, in:email, in:drive, in:notes, in:calendar, in:contacts,
	// in:tasks, or mail:, drive:, notes:, calendar:, contacts:, tasks:).
	Query string

	// AllowedApps is the explicit permission allowlist of Apps this caller may
	// query. Fail-closed: an empty or nil slice permits no Apps and returns
	// empty results without querying any backing service. Callers with full
	// Workspace access (such as GET /api/v1/search) pass AllApps().
	//
	// When AllowedApps (alone or intersected with Apps, a query prefix, or
	// unscoped #tag scoping) resolves to exactly one App, single-App semantics
	// apply: cursor pagination is enabled, bare-number Tasks pinning activates
	// when that App is AppTasks, and an unavailable backing service returns an
	// error rather than degrading silently.
	AllowedApps []App

	// Apps optionally narrows the search to a subset of AllowedApps (for example
	// HTTP kinds= or MCP apps=). Disallowed entries are ignored. When empty, all
	// AllowedApps are eligible (subject to query prefix and unscoped #tag rules).
	Apps []App

	// Limit is the maximum number of hits returned per queried App.
	// Zero defaults to DefaultWorkspaceSearchLimit (5).
	Limit int

	// Cursor is an opaque pagination cursor accepted only when the effective
	// search resolves to a single App. Supplying a non-empty Cursor on a
	// multi-App search returns ErrCursorRequiresSingleApp.
	Cursor string

	// Timezone is an optional browser or Workspace IANA timezone fallback for
	// date-sensitive Tasks filters when calendar_timezone is unset. Unknown
	// timezones are ignored gracefully so other Apps are unaffected.
	Timezone string

	// ExcludeNoteFolders excludes Note Folder items (Notes/ and descendants)
	// from Drive search at the SQL level before ranking, LIMIT, and cursors.
	// MCP callers set this to true so Drive: Read never leaks Notes when
	// Notes: Read is disabled.
	ExcludeNoteFolders bool
}

// WorkspaceSearchResults holds grouped relevance-ranked hits across all queried
// Apps plus optional single-App pagination metadata. All hit slices are non-nil.
type WorkspaceSearchResults struct {
	Calendar []calendar.SearchHit
	Contacts []contacts.SearchHit
	Drive    []drive.SearchHit
	Mail     []mail.MailSearchHit
	Notes    []drive.NoteSearchHit
	Tasks    []tasks.TaskSearchHit

	// SingleApp is set when the effective search targets exactly one App, in
	// which case NextCursor and HasMore carry that App's pagination state.
	SingleApp  App
	NextCursor *string
	HasMore    bool
}

func emptyWorkspaceSearchResults() WorkspaceSearchResults {
	return WorkspaceSearchResults{
		Calendar: []calendar.SearchHit{},
		Contacts: []contacts.SearchHit{},
		Drive:    []drive.SearchHit{},
		Mail:     []mail.MailSearchHit{},
		Notes:    []drive.NoteSearchHit{},
		Tasks:    []tasks.TaskSearchHit{},
	}
}

// Search fans out a Workspace-scoped query across the intersection of
// AllowedApps, Apps, any leading query App scope, and unscoped #tag rules.
func (s *WorkspaceSearch) Search(ctx context.Context, workspaceID string, params WorkspaceSearchParams) (WorkspaceSearchResults, error) {
	out := emptyWorkspaceSearchResults()
	if strings.TrimSpace(workspaceID) == "" {
		return out, errors.New("search: workspace_id is required")
	}

	limit := params.Limit
	if limit == 0 {
		limit = DefaultWorkspaceSearchLimit
	} else if limit < 0 || limit > MaxWorkspaceSearchLimit {
		return out, fmt.Errorf("%w: must be between 1 and %d", ErrInvalidLimit, MaxWorkspaceSearchLimit)
	}

	allowedSet := make(map[App]bool, len(params.AllowedApps))
	for _, a := range params.AllowedApps {
		if !isValidApp(a) {
			return out, fmt.Errorf("%w: %q", ErrInvalidApp, a)
		}
		allowedSet[a] = true
	}

	selectedSet := make(map[App]bool, len(params.Apps))
	for _, a := range params.Apps {
		if !isValidApp(a) {
			return out, fmt.Errorf("%w: %q", ErrInvalidApp, a)
		}
		selectedSet[a] = true
	}

	// Fail closed: no allowed Apps means nothing is queried or returned.
	if len(allowedSet) == 0 {
		return out, nil
	}

	query, _ := ParseWorkspaceQuery(params.Query)
	if query == "" {
		return out, nil
	}

	wantedApps := ResolveTargetApps(params.Query, params.AllowedApps, params.Apps)
	if len(wantedApps) == 0 {
		return out, nil
	}
	wantSet := make(map[App]bool, len(wantedApps))
	for _, a := range wantedApps {
		wantSet[a] = true
	}
	wantMail := wantSet[AppMail]
	wantDrive := wantSet[AppDrive]
	wantNotes := wantSet[AppNotes]
	wantContacts := wantSet[AppContacts]
	wantCalendar := wantSet[AppCalendar]
	wantTasks := wantSet[AppTasks]

	var singleApp App
	if len(wantedApps) == 1 {
		singleApp = wantedApps[0]
	}

	cursor := strings.TrimSpace(params.Cursor)
	if cursor != "" && singleApp == "" {
		return out, ErrCursorRequiresSingleApp
	}
	out.SingleApp = singleApp

	var (
		mailSvc     *mail.Service
		tasksSvc    *tasks.Service
		driveSvc    *drive.Service
		calSvc      *calendar.Service
		contactsSvc *contacts.Service
	)
	if s != nil {
		if wantMail && s.deps.Mail != nil {
			mailSvc = s.deps.Mail()
		}
		if wantTasks && s.deps.Tasks != nil {
			tasksSvc = s.deps.Tasks()
		}
		if (wantDrive || wantNotes) && s.deps.Drive != nil {
			driveSvc = s.deps.Drive()
		}
		if wantCalendar && s.deps.Calendar != nil {
			calSvc = s.deps.Calendar()
		}
		if wantContacts && s.deps.Contacts != nil {
			contactsSvc = s.deps.Contacts()
		}
	}

	switch singleApp {
	case AppMail:
		if mailSvc == nil {
			return out, &AppError{App: AppMail, Err: ErrServiceUnavailable}
		}
	case AppTasks:
		if tasksSvc == nil {
			return out, &AppError{App: AppTasks, Err: ErrServiceUnavailable}
		}
	case AppDrive, AppNotes:
		if driveSvc == nil {
			return out, &AppError{App: singleApp, Err: fmt.Errorf("%w: %w", ErrServiceUnavailable, drive.ErrUnavailable)}
		}
	case AppCalendar:
		if calSvc == nil {
			return out, &AppError{App: AppCalendar, Err: ErrServiceUnavailable}
		}
	case AppContacts:
		if contactsSvc == nil {
			return out, &AppError{App: AppContacts, Err: ErrServiceUnavailable}
		}
	}

	if mailSvc == nil && driveSvc == nil && calSvc == nil && contactsSvc == nil && tasksSvc == nil {
		switch {
		case wantDrive || wantNotes:
			return out, &AppError{App: AppDrive, Err: fmt.Errorf("%w: %w", ErrServiceUnavailable, drive.ErrUnavailable)}
		case wantCalendar:
			return out, &AppError{App: AppCalendar, Err: ErrServiceUnavailable}
		case wantContacts:
			return out, &AppError{App: AppContacts, Err: ErrServiceUnavailable}
		default:
			return out, &AppError{Err: ErrServiceUnavailable}
		}
	}

	var (
		wg              sync.WaitGroup
		driveResults    drive.SearchResults
		noteResults     drive.NoteSearchResults
		contactsResults contacts.SearchResults
		calendarResults calendar.SearchResults
		mailResults     mail.MailSearchResults
		taskResults     tasks.TaskSearchResults
		driveErr        error
		noteErr         error
		contactsErr     error
		calendarErr     error
		mailErr         error
		taskErr         error
	)

	if contactsSvc != nil {
		wg.Go(func() {
			contactsResults, contactsErr = contactsSvc.Search(ctx, workspaceID, contacts.SearchParams{
				Query:  query,
				Cursor: cursor,
				Limit:  limit,
			})
		})
	}
	if calSvc != nil {
		wg.Go(func() {
			calendarResults, calendarErr = calSvc.Search(ctx, workspaceID, calendar.SearchParams{
				Query:  query,
				Cursor: cursor,
				Limit:  limit,
			})
		})
	}
	if tasksSvc != nil {
		scopedToTasks := singleApp == AppTasks
		taskTZ := strings.TrimSpace(params.Timezone)
		if taskTZ != "" {
			if _, err := time.LoadLocation(taskTZ); err != nil {
				taskTZ = ""
			}
		}
		wg.Go(func() {
			taskResults, taskErr = tasksSvc.Search(ctx, workspaceID, tasks.SearchParams{
				Query:         query,
				Timezone:      taskTZ,
				Cursor:        cursor,
				Limit:         limit,
				ScopedToTasks: scopedToTasks,
			})
		})
	}

	// Embed positive free-text queries (3+ chars) at most once per unified
	// search request and pass the vector into Mail, Drive, and Notes search.
	// Failures, timeouts, sub-threshold queries, and non-hybrid FTS cursors
	// set skipSemantic so downstream Apps fall back to FTS5 without retrying.
	var queryEmbed embeddings.QueryEmbedding
	var skipSemantic bool
	if s != nil && s.deps.Embeddings != nil && (mailSvc != nil || (driveSvc != nil && (wantDrive || wantNotes))) {
		if cursor != "" && !embeddings.IsHybridCursor(cursor) {
			skipSemantic = true
		} else if embSvc := s.deps.Embeddings(); embSvc != nil {
			if freeText := embeddings.ExtractPositiveFreeText(query); embeddings.HasMinSemanticQueryChars(freeText) {
				if emb, ok := embSvc.EmbedQuery(ctx, freeText); ok {
					queryEmbed = emb
				} else {
					skipSemantic = true
				}
			} else {
				skipSemantic = true
			}
		}
	}

	if mailSvc != nil {
		wg.Go(func() {
			mailResults, mailErr = mailSvc.Search(ctx, workspaceID, mail.SearchParams{
				Query:              query,
				Cursor:             cursor,
				Limit:              limit,
				QueryVector:        queryEmbed.Vector,
				QueryVectorIndexID: queryEmbed.IndexID,
				QueryVectorModel:   queryEmbed.Model,
				SkipSemantic:       skipSemantic,
			})
		})
	}
	if driveSvc != nil && wantDrive {
		driveLimit := limit
		if wantNotes && !params.ExcludeNoteFolders {
			// At most one Drive hit per returned Note can be removed.
			driveLimit += limit
		}
		wg.Go(func() {
			driveResults, driveErr = driveSvc.Search(ctx, workspaceID, drive.SearchOptions{
				Query:              query,
				Cursor:             cursor,
				Limit:              driveLimit,
				ExcludeNoteFolders: params.ExcludeNoteFolders,
				QueryVector:        queryEmbed.Vector,
				QueryVectorIndexID: queryEmbed.IndexID,
				QueryVectorModel:   queryEmbed.Model,
				SkipSemantic:       skipSemantic,
			})
		})
	}
	if driveSvc != nil && wantNotes {
		wg.Go(func() {
			noteResults, noteErr = driveSvc.SearchNotes(ctx, workspaceID, drive.NoteSearchOptions{
				Query:              query,
				Cursor:             cursor,
				Limit:              limit,
				QueryVector:        queryEmbed.Vector,
				QueryVectorIndexID: queryEmbed.IndexID,
				QueryVectorModel:   queryEmbed.Model,
				SkipSemantic:       skipSemantic,
			})
		})
	}
	wg.Wait()

	if mailErr != nil {
		return emptyWorkspaceSearchResults(), &AppError{App: AppMail, Err: mailErr}
	}
	if calendarErr != nil {
		return emptyWorkspaceSearchResults(), &AppError{App: AppCalendar, Err: calendarErr}
	}
	if contactsErr != nil {
		return emptyWorkspaceSearchResults(), &AppError{App: AppContacts, Err: contactsErr}
	}
	if taskErr != nil {
		return emptyWorkspaceSearchResults(), &AppError{App: AppTasks, Err: taskErr}
	}

	optionalDrive := singleApp == "" && (contactsSvc != nil || calSvc != nil || mailSvc != nil || tasksSvc != nil)
	if driveErr != nil && !(optionalDrive && driveTemporarilyUnavailable(driveErr)) {
		return emptyWorkspaceSearchResults(), &AppError{App: AppDrive, Err: driveErr}
	}
	if noteErr != nil && !(optionalDrive && driveTemporarilyUnavailable(noteErr)) {
		return emptyWorkspaceSearchResults(), &AppError{App: AppNotes, Err: noteErr}
	}

	out.Mail = append(out.Mail, mailResults.Items...)
	out.Calendar = append(out.Calendar, calendarResults.Items...)
	out.Contacts = append(out.Contacts, contactsResults.Items...)
	out.Tasks = append(out.Tasks, taskResults.Items...)

	noteIDs := make(map[string]bool, len(noteResults.Items))
	for _, hit := range noteResults.Items {
		noteIDs[hit.ID] = true
	}
	out.Notes = append(out.Notes, noteResults.Items...)
	for _, hit := range driveResults.Items {
		if !noteIDs[hit.ID] {
			out.Drive = append(out.Drive, hit)
			if len(out.Drive) == limit {
				break
			}
		}
	}

	switch singleApp {
	case AppMail:
		out.NextCursor, out.HasMore = mailResults.NextCursor, mailResults.HasMore
	case AppDrive:
		out.NextCursor, out.HasMore = driveResults.NextCursor, driveResults.HasMore
	case AppNotes:
		out.NextCursor, out.HasMore = noteResults.NextCursor, noteResults.HasMore
	case AppCalendar:
		out.NextCursor, out.HasMore = calendarResults.NextCursor, calendarResults.HasMore
	case AppContacts:
		out.NextCursor, out.HasMore = contactsResults.NextCursor, contactsResults.HasMore
	case AppTasks:
		out.NextCursor, out.HasMore = taskResults.NextCursor, taskResults.HasMore
	}

	return out, nil
}

func driveTemporarilyUnavailable(err error) bool {
	return errors.Is(err, drive.ErrUnavailable) || errors.Is(err, drive.ErrIndexing)
}

// ResolveTargetApps returns the ordered set of Workspace Apps that Search will
// query for rawQuery given allowedApps and optional selectedApps, applying the
// same leading App prefix and unscoped #tag narrowing rules as WorkspaceSearch.
func ResolveTargetApps(rawQuery string, allowedApps, selectedApps []App) []App {
	allowedSet := make(map[App]bool, len(allowedApps))
	for _, a := range allowedApps {
		if isValidApp(a) {
			allowedSet[a] = true
		}
	}
	if len(allowedSet) == 0 {
		return nil
	}
	selectedSet := make(map[App]bool, len(selectedApps))
	for _, a := range selectedApps {
		if isValidApp(a) {
			selectedSet[a] = true
		}
	}
	query, queryApp := ParseWorkspaceQuery(rawQuery)
	if query == "" {
		return nil
	}
	tagScoped := queryApp == "" && len(selectedSet) == 0 && QueryHasTagFilter(query)

	var out []App
	for _, a := range AllApps() {
		if !allowedSet[a] {
			continue
		}
		if queryApp != "" && queryApp != a {
			continue
		}
		if len(selectedSet) > 0 && !selectedSet[a] {
			continue
		}
		if tagScoped && a != AppNotes && a != AppTasks && a != AppDrive {
			continue
		}
		out = append(out, a)
	}
	return out
}

// ParseWorkspaceQuery strips an optional leading App scope token
// (in:mail, in:email, in:drive, in:notes, in:calendar, in:contacts, in:tasks,
// or mail:, drive:, notes:, calendar:, contacts:, tasks:) from raw and returns
// the remaining query and targeted App (or "" when unscoped).
func ParseWorkspaceQuery(raw string) (query string, app App) {
	query = strings.TrimSpace(raw)
	if query == "" {
		return "", ""
	}
	first, rest := cutFirstSpaceToken(query)
	switch strings.ToLower(first) {
	case "in:mail", "in:email":
		return strings.TrimSpace(rest), AppMail
	case "in:drive":
		return strings.TrimSpace(rest), AppDrive
	case "in:notes":
		return strings.TrimSpace(rest), AppNotes
	case "in:calendar":
		return strings.TrimSpace(rest), AppCalendar
	case "in:contacts":
		return strings.TrimSpace(rest), AppContacts
	case "in:tasks":
		return strings.TrimSpace(rest), AppTasks
	}
	if prefix, term, ok := strings.Cut(query, ":"); ok {
		switch strings.ToLower(prefix) {
		case "mail":
			return strings.TrimSpace(term), AppMail
		case "drive":
			return strings.TrimSpace(term), AppDrive
		case "notes":
			return strings.TrimSpace(term), AppNotes
		case "calendar":
			return strings.TrimSpace(term), AppCalendar
		case "contacts":
			return strings.TrimSpace(term), AppContacts
		case "tasks":
			return strings.TrimSpace(term), AppTasks
		}
	}
	return query, ""
}

func cutFirstSpaceToken(s string) (first, rest string) {
	if idx := strings.IndexFunc(s, unicode.IsSpace); idx >= 0 {
		return s[:idx], s[idx:]
	}
	return s, ""
}

// QueryHasTagFilter reports whether an unscoped unified search query carries at
// least one positive or negative tag filter (#tag, -#tag, tag:, or -tag:).
// Standalone Note property equalities ("status = done"), quoted strings
// ("#tag"), numeric tokens (#828), and invalid shorthand (#foo!) return false
// so they continue fanning out as plain text across all allowed Apps.
func QueryHasTagFilter(raw string) bool {
	if name, value, ok := strings.Cut(raw, " = "); ok {
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		if name != "" && value != "" && !strings.ContainsRune(name, '"') {
			return false
		}
	}
	for _, lex := range fts.Lex(raw) {
		if lex.Quoted {
			continue
		}
		if _, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !(lex.Negated && shorthandNeg) {
			return true
		}
		if key, value, _, ok := fts.SplitOperator(lex.Text); ok && key == "tag" && notemeta.NormalizeTag(value) != "" {
			return true
		}
	}
	return false
}
