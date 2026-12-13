package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

type workspaceSearchInput struct {
	Query    string `query:"q" maxLength:"1024" doc:"Search query using each pillar's terms and filters, including #tag / -#tag shorthand. Start with in:mail (in:email), in:drive, in:notes, in:calendar, in:contacts, in:tasks, or mail:, drive:, notes:, calendar:, contacts:, tasks: to search only that pillar. Unscoped tag queries automatically scope to Notes, Tasks, and Drive. Typing a T- reference (such as T-12 or t-012) pins that Task first."`
	Kinds    string `query:"kinds" maxLength:"128" required:"false" doc:"Optional comma-separated list of kinds to search: note, file, event, email, contact, task. When supplied, limit may be up to 10 per kind (or up to 20 when selecting a single kind)."`
	Limit    int    `query:"limit" default:"5" minimum:"1" maximum:"20" doc:"Maximum number of results per pillar (default 5; max 5 without kinds, max 10 per kind with multiple kinds, max 20 for a single kind)."`
	Timezone string `query:"timezone" maxLength:"128" required:"false" doc:"Optional browser IANA timezone fallback for date-sensitive Tasks filters when calendar_timezone is unset."`
}

type workspaceSearchResults struct {
	Calendar []calendarSearchHit   `json:"calendar" nullable:"false" maxItems:"20" doc:"Calendar series and exception matches in relevance order."`
	Contacts []contactSearchHit    `json:"contacts" nullable:"false" maxItems:"20" doc:"Contact matches in relevance order."`
	Drive    []drive.SearchHit     `json:"drive" nullable:"false" maxItems:"20" doc:"Drive matches in relevance order, with duplicates of returned Notes removed."`
	Mail     []mail.MailSearchHit  `json:"mail" nullable:"false" maxItems:"20" doc:"Email matches in relevance order. Trash and Spam are left out unless the query names them."`
	Notes    []drive.NoteSearchHit `json:"notes" nullable:"false" maxItems:"20" doc:"Registered Note matches in relevance order."`
	Tasks    []tasks.TaskSearchHit `json:"tasks" nullable:"false" maxItems:"20" doc:"Task and Subtask matches in relevance order, with exact T- references pinned first."`
}

type workspaceSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         workspaceSearchResults
}

func registerWorkspaceSearch(api huma.API, deps Dependencies) {
	op := accountOperation("searchWorkspace", http.MethodGet, "/api/v1/search", "Search Email, Drive, Notes, Calendar, Contacts and Tasks in the authenticated Workspace", "Search")
	op.Description = "Returns relevance-ranked matches per available pillar with plain-text excerpts and highlight spans. Default limit is 5 per pillar (up to 10 per kind with kinds, or 20 for a single kind). Use a leading in:mail (in:email), in:drive, in:notes, in:calendar, in:contacts, in:tasks token or mail:, drive:, notes:, calendar:, contacts:, tasks: prefix to select a pillar, or pass kinds (note,file,event,email,contact,task) to filter result types. Unscoped queries carrying #tag, -#tag, tag:, or -tag: filters automatically restrict fan-out to Notes, Tasks, and Drive. Typing a T- reference pins that exact Task first. Paginate with the dedicated pillar search endpoint."
	op.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(api, op, func(ctx context.Context, input *workspaceSearchInput) (*workspaceSearchOutput, error) {
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		selectedKinds, maxLimit, err := parseWorkspaceSearchKinds(input.Kinds)
		if err != nil {
			return nil, err
		}
		if input.Limit > maxLimit {
			return nil, NewProblem(http.StatusUnprocessableEntity, "validation_failed",
				fmt.Sprintf("limit %d exceeds maximum %d for the selected search scope", input.Limit, maxLimit))
		}

		out := &workspaceSearchOutput{
			CacheControl: "private, no-store",
			Body: workspaceSearchResults{
				Calendar: []calendarSearchHit{},
				Contacts: []contactSearchHit{},
				Drive:    []drive.SearchHit{},
				Mail:     []mail.MailSearchHit{},
				Notes:    []drive.NoteSearchHit{},
				Tasks:    []tasks.TaskSearchHit{},
			},
		}
		query, pillar := workspaceSearchQuery(input.Query)
		if query == "" {
			return out, nil
		}
		tagScoped := pillar == "" && len(selectedKinds) == 0 && queryHasTagFilter(query)

		wantPillar := func(name string) bool {
			if pillar != "" && pillar != name {
				return false
			}
			if len(selectedKinds) > 0 && !selectedKinds[name] {
				return false
			}
			if tagScoped {
				return name == "notes" || name == "tasks" || name == "drive"
			}
			return true
		}

		wantMail := wantPillar("mail")
		wantDrive := wantPillar("drive")
		wantNotes := wantPillar("notes")
		wantContacts := wantPillar("contacts")
		wantCalendar := wantPillar("calendar")
		wantTasks := wantPillar("tasks")

		wantedCount := 0
		for _, w := range []bool{wantMail, wantDrive, wantNotes, wantContacts, wantCalendar, wantTasks} {
			if w {
				wantedCount++
			}
		}
		if wantedCount == 0 {
			return out, nil
		}
		singlePillar := wantedCount == 1

		var mailSvc *mail.Service
		if wantMail && deps.Mail != nil {
			mailSvc = deps.Mail()
		}
		if wantMail && singlePillar && mailSvc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Email is unavailable")
		}

		var tasksSvc *tasks.Service
		if wantTasks && deps.Tasks != nil {
			tasksSvc = deps.Tasks()
		}
		if wantTasks && singlePillar && tasksSvc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Tasks is unavailable")
		}

		var svc *drive.Service
		var driveSvcErr error
		if wantDrive || wantNotes {
			svc, _, driveSvcErr = driveRequest(ctx, deps)
			if driveSvcErr != nil && (singlePillar || (pillar != "" && (pillar == "drive" || pillar == "notes"))) {
				return nil, driveSvcErr
			}
		}

		var calSvc *calendar.Service
		var calSvcErr error
		if wantCalendar {
			calSvc, _, calSvcErr = calendarService(ctx, deps)
			if calSvcErr != nil && singlePillar {
				return nil, calSvcErr
			}
		}

		var contactsSvc *contacts.Service
		var contactsSvcErr error
		if wantContacts {
			contactsSvc, _, contactsSvcErr = contactsService(ctx, deps)
			if contactsSvcErr != nil && singlePillar {
				return nil, contactsSvcErr
			}
		}

		if mailSvc == nil && svc == nil && calSvc == nil && contactsSvc == nil && tasksSvc == nil {
			for _, candidate := range []error{driveSvcErr, calSvcErr, contactsSvcErr} {
				if candidate != nil {
					return nil, candidate
				}
			}
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "search services unavailable")
		}

		var wg sync.WaitGroup
		var driveResults drive.SearchResults
		var noteResults drive.NoteSearchResults
		var contactsResults contacts.SearchResults
		var calendarResults calendar.SearchResults
		var mailResults mail.MailSearchResults
		var taskResults tasks.TaskSearchResults
		var driveErr, noteErr, contactsErr, calendarErr, mailErr, taskErr error

		if contactsSvc != nil {
			wg.Go(func() {
				contactsResults, contactsErr = contactsSvc.Search(ctx, principal.WorkspaceID, contacts.SearchParams{
					Query: query, Limit: input.Limit,
				})
			})
		}
		if calSvc != nil {
			wg.Go(func() {
				calendarResults, calendarErr = calSvc.Search(ctx, principal.WorkspaceID, calendar.SearchParams{
					Query: query, Limit: input.Limit,
				})
			})
		}
		if tasksSvc != nil {
			scopedToTasks := pillar == "tasks" || (len(selectedKinds) == 1 && selectedKinds["tasks"])
			taskTZ := strings.TrimSpace(input.Timezone)
			if taskTZ != "" {
				if _, err := time.LoadLocation(taskTZ); err != nil {
					taskTZ = ""
				}
			}
			wg.Go(func() {
				taskResults, taskErr = tasksSvc.Search(ctx, principal.WorkspaceID, tasks.SearchParams{
					Query:         query,
					Timezone:      taskTZ,
					Limit:         input.Limit,
					ScopedToTasks: scopedToTasks,
				})
			})
		}

		// Embed positive free-text queries (3+ chars) at most once per unified
		// search request and pass the vector into Mail, Drive, and Notes search.
		// Failures, timeouts, and sub-threshold queries set skipSemantic so
		// downstream pillars fall back to FTS5 without retrying the endpoint.
		var queryEmbed embeddings.QueryEmbedding
		var skipSemantic bool
		if deps.Embeddings != nil && (mailSvc != nil || (svc != nil && (wantDrive || wantNotes))) {
			if embSvc := deps.Embeddings(); embSvc != nil {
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
				mailResults, mailErr = mailSvc.Search(ctx, principal.WorkspaceID, mail.SearchParams{
					Query:              query,
					Limit:              input.Limit,
					QueryVector:        queryEmbed.Vector,
					QueryVectorIndexID: queryEmbed.IndexID,
					QueryVectorModel:   queryEmbed.Model,
					SkipSemantic:       skipSemantic,
				})
			})
		}
		if svc != nil && wantDrive {
			driveLimit := input.Limit
			if wantNotes {
				// At most one Drive hit per returned Note can be removed.
				driveLimit += input.Limit
			}
			wg.Go(func() {
				driveResults, driveErr = svc.Search(ctx, principal.WorkspaceID, drive.SearchOptions{
					Query:              query,
					Limit:              driveLimit,
					QueryVector:        queryEmbed.Vector,
					QueryVectorIndexID: queryEmbed.IndexID,
					QueryVectorModel:   queryEmbed.Model,
					SkipSemantic:       skipSemantic,
				})
			})
		}
		if svc != nil && wantNotes {
			wg.Go(func() {
				noteResults, noteErr = svc.SearchNotes(ctx, principal.WorkspaceID, drive.NoteSearchOptions{
					Query:              query,
					Limit:              input.Limit,
					QueryVector:        queryEmbed.Vector,
					QueryVectorIndexID: queryEmbed.IndexID,
					QueryVectorModel:   queryEmbed.Model,
					SkipSemantic:       skipSemantic,
				})
			})
		}
		wg.Wait()

		if mailErr != nil {
			return nil, mailSearchError(mailErr)
		}
		out.Body.Mail = append(out.Body.Mail, mailResults.Items...)
		if calendarErr != nil {
			return nil, calendarError(ctx, deps, calendarErr)
		}
		out.Body.Calendar = append(out.Body.Calendar, calendarSearchResultsFromDomain(calendarResults).Items...)
		if contactsErr != nil {
			return nil, contactsError(ctx, deps, contactsErr)
		}
		out.Body.Contacts = append(out.Body.Contacts, contactSearchResultsFromDomain(contactsResults).Items...)
		if taskErr != nil {
			return nil, tasksSearchError(taskErr)
		}
		out.Body.Tasks = append(out.Body.Tasks, taskResults.Items...)

		optionalDrive := !singlePillar && (contactsSvc != nil || calSvc != nil || mailSvc != nil || tasksSvc != nil)
		if driveErr != nil && !(optionalDrive && searchTemporarilyUnavailable(driveErr)) {
			return nil, mapDriveError(ctx, deps, driveErr)
		}
		if noteErr != nil && !(optionalDrive && searchTemporarilyUnavailable(noteErr)) {
			return nil, mapNoteError(ctx, deps, noteErr)
		}

		noteIDs := make(map[string]bool, len(noteResults.Items))
		for _, hit := range noteResults.Items {
			noteIDs[hit.ID] = true
		}
		out.Body.Notes = append(out.Body.Notes, noteResults.Items...)
		for _, hit := range driveResults.Items {
			if !noteIDs[hit.ID] {
				out.Body.Drive = append(out.Body.Drive, hit)
				if len(out.Body.Drive) == input.Limit {
					break
				}
			}
		}
		return out, nil
	})
}

func parseWorkspaceSearchKinds(raw string) (map[string]bool, int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, 5, nil
	}
	kinds := make(map[string]bool)
	for part := range strings.SplitSeq(trimmed, ",") {
		switch strings.ToLower(strings.TrimSpace(part)) {
		case "note":
			kinds["notes"] = true
		case "file":
			kinds["drive"] = true
		case "event":
			kinds["calendar"] = true
		case "email":
			kinds["mail"] = true
		case "contact":
			kinds["contacts"] = true
		case "task":
			kinds["tasks"] = true
		default:
			return nil, 0, NewProblem(http.StatusUnprocessableEntity, "validation_failed",
				fmt.Sprintf("unknown search kind %q; valid kinds are note, file, event, email, contact, task", strings.TrimSpace(part)))
		}
	}
	if len(kinds) == 1 {
		return kinds, 20, nil
	}
	return kinds, 10, nil
}

// mailSearchError maps an Email search failure without leaking details.
func mailSearchError(err error) error {
	if errors.Is(err, mail.ErrInvalidSearch) {
		return NewProblem(http.StatusUnprocessableEntity, "validation_failed", "Invalid Email search")
	}
	return err
}

// tasksSearchError maps a Tasks search failure without leaking details.
func tasksSearchError(err error) error {
	if errors.Is(err, tasks.ErrValidation) {
		return NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	}
	return err
}

func searchTemporarilyUnavailable(err error) bool {
	return errors.Is(err, drive.ErrUnavailable) || errors.Is(err, drive.ErrIndexing)
}

func workspaceSearchQuery(raw string) (query, pillar string) {
	query = strings.TrimSpace(raw)
	if query == "" {
		return "", ""
	}
	first, rest := cutFirstSpaceToken(query)
	switch strings.ToLower(first) {
	case "in:mail", "in:email":
		return strings.TrimSpace(rest), "mail"
	case "in:drive":
		return strings.TrimSpace(rest), "drive"
	case "in:notes":
		return strings.TrimSpace(rest), "notes"
	case "in:calendar":
		return strings.TrimSpace(rest), "calendar"
	case "in:contacts":
		return strings.TrimSpace(rest), "contacts"
	case "in:tasks":
		return strings.TrimSpace(rest), "tasks"
	}
	if prefix, term, ok := strings.Cut(query, ":"); ok {
		prefix = strings.ToLower(prefix)
		switch prefix {
		case "mail", "drive", "notes", "calendar", "contacts", "tasks":
			return strings.TrimSpace(term), prefix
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

// queryHasTagFilter reports whether an unscoped Unified Search query carries at
// least one positive or negative tag filter (#tag, -#tag, tag:, or -tag:).
// Standalone Note property equalities ("status = done"), quoted strings
// ("#tag"), numeric tokens (#828), and invalid shorthand (#foo!) return false
// so they continue fanning out as plain text across all pillars.
func queryHasTagFilter(raw string) bool {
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
