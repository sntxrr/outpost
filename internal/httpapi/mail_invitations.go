package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// The invitation routes live in httpapi, not internal/mail or internal/calendar,
// because they join Mail messages with Calendar state without creating a direct
// dependency between internal/mail and internal/calendar.
const mailInvitationPath = "/api/v1/mail/messages/{id}/invitation"

// MailInvitationParty is an organizer or attendee shown on the invite card.
type MailInvitationParty struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
	Status  string `json:"status,omitempty" enum:"accepted,tentative,declined,needs_action" doc:"An attendee's answer. Set on the attendee who sent a reply."`
}

// MailInvitationClash is one busy event that overlaps the invitation.
type MailInvitationClash struct {
	Summary string `json:"summary"`
	Start   string `json:"start"`
	End     string `json:"end"`
	AllDay  bool   `json:"all_day"`
}

// MailInvitationSaved is the copy of the event already in the User's Calendars.
type MailInvitationSaved struct {
	EventID    string `json:"event_id"`
	CalendarID string `json:"calendar_id"`
	Synced     bool   `json:"synced" doc:"The copy is on a synced Calendar, so the provider sends answers and applies updates."`
}

// MailInvitation is what the invite card above a message shows.
type MailInvitation struct {
	Method            string                 `json:"method" enum:"request,cancel,reply,counter,declinecounter"`
	UID               string                 `json:"uid"`
	Summary           string                 `json:"summary"`
	Start             string                 `json:"start" doc:"UTC RFC 3339 instant, or a date for an all-day event."`
	End               string                 `json:"end"`
	AllDay            bool                   `json:"all_day"`
	ProposedStart     string                 `json:"proposed_start,omitempty" doc:"For a counter-proposal: the guest's proposed start (UTC RFC 3339 instant or date)."`
	ProposedEnd       string                 `json:"proposed_end,omitempty" doc:"For a counter-proposal: the guest's proposed exclusive end."`
	ProposedAllDay    bool                   `json:"proposed_all_day" doc:"For a counter-proposal: whether the proposed time is all-day."`
	Comment           string                 `json:"comment,omitempty" doc:"Optional note from the proposing attendee (counter) or organizer (declinecounter)."`
	Location          string                 `json:"location,omitempty"`
	Description       string                 `json:"description,omitempty"`
	URL               string                 `json:"url,omitempty"`
	ConferenceURL     string                 `json:"conference_url,omitempty" doc:"HTTP or HTTPS meeting URL from CONFERENCE or X-GOOGLE-CONFERENCE."`
	RecurrenceSummary string                 `json:"recurrence_summary,omitempty"`
	Occurrence        bool                   `json:"occurrence" doc:"The message is about one occurrence of a recurring event."`
	RecurrenceID      string                 `json:"recurrence_id,omitempty" doc:"Original occurrence identity when the message covers a single occurrence."`
	Organizer         MailInvitationParty    `json:"organizer"`
	Replier           *MailInvitationParty   `json:"replier,omitempty" doc:"For a reply or counter-proposal: the attendee who answered or proposed a new time."`
	Trusted           bool                   `json:"trusted" doc:"The message comes from the organizer (or, for a reply or counter-proposal, from the attendee)."`
	Status            string                 `json:"status" enum:"accepted,tentative,declined,needs_action," doc:"The receiving account's answer, from the saved copy when there is one. Empty when the account is not invited."`
	State             string                 `json:"state" enum:"new,newer,current,outdated" doc:"How this message compares with the saved copy. new: nothing saved yet."`
	Saved             *MailInvitationSaved   `json:"saved,omitempty"`
	Changes           []calendar.FieldChange `json:"changes" doc:"For an update or counter-proposal: what differs from the saved copy (remote is this message, local the saved copy)."`
	Clashes           []MailInvitationClash  `json:"clashes"`
	CanReply          bool                   `json:"can_reply"`
	ReplyBlocked      string                 `json:"reply_blocked_reason,omitempty"`
	CanApply          bool                   `json:"can_apply" doc:"The update, cancellation or reply can be applied to the saved copy."`
	AutoApplied       bool                   `json:"auto_applied,omitempty" doc:"Whether Outpost automatically applied this verified update, cancellation, or reply to your saved Calendar event."`
	CanCounter        bool                   `json:"can_counter" doc:"Whether the receiving account can propose a new time for this invitation."`
	CounterBlocked    string                 `json:"counter_blocked_reason,omitempty" doc:"Why proposing a new time is unavailable for this invitation."`
	CounterDecision   string                 `json:"counter_decision" enum:"accepted,declined," doc:"For a counter-proposal: the organizer's recorded decision (accepted or declined), or empty if undecided."`
	CanAcceptCounter  bool                   `json:"can_accept_counter" doc:"For a counter-proposal: whether the organizer can accept the proposed time."`
	CanDeclineCounter bool                   `json:"can_decline_counter" doc:"For a counter-proposal: whether the organizer can decline the proposed time."`
}

type mailInvitationOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Invitation *MailInvitation `json:"invitation,omitempty" doc:"Absent when the message has no invitation Outpost can read."`
	}
}

func registerMailInvitations(api huma.API, deps Dependencies) {
	get := accountOperation("getMailInvitation", http.MethodGet, mailInvitationPath, "Read the calendar invitation in a message", "Mail")
	get.Errors = []int{400, 401, 403, 404, 500, 503}
	huma.Register(api, get, func(ctx context.Context, in *CalendarPath) (*mailInvitationOutput, error) {
		return readMailInvitation(ctx, deps, in.ID)
	})

	respond := accountOperation("respondToMailInvitation", http.MethodPost, mailInvitationPath+"/response", "Answer the invitation in a message", "Mail")
	respond.Description = "Records the answer on the event. When a synced Calendar has the event and its account is invited, the provider tells the organizer. " +
		"Otherwise the event is saved in calendar_id (or updated where it is already saved) and the reply is emailed to the organizer from the account that received the invitation. " +
		"With an Idempotency-Key, a retry within 24 hours returns the same result and never sends a second email to the organizer."
	respond.Errors = []int{400, 401, 403, 404, 409, 422, 500, 503}
	respond.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if r != nil && len(r.Header.Values("Idempotency-Key")) > 1 {
			p := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
			p.RequestID = logging.RequestIDFromContext(hc.Context())
			_ = huma.WriteErr(api, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(api, respond, func(ctx context.Context, in *struct {
		CalendarPath
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours. A retry returns the same response and never sends a second email to the organizer."`
		Body           struct {
			Status     string `json:"status" enum:"accepted,tentative,declined"`
			CalendarID string `json:"calendar_id,omitempty" maxLength:"64" doc:"The local Calendar to save a new invitation in. Remembered for next time."`
		}
	}) (*mailInvitationOutput, error) {
		return respondToMailInvitation(ctx, deps, in.ID, in.IdempotencyKey, in.Body.Status, in.Body.CalendarID)
	})

	apply := accountOperation("applyMailInvitation", http.MethodPost, mailInvitationPath+"/apply", "Apply an invitation update, cancellation or reply to the saved event", "Mail")
	apply.Errors = []int{400, 401, 403, 404, 409, 500, 503}
	huma.Register(api, apply, func(ctx context.Context, in *CalendarPath) (*mailInvitationOutput, error) {
		return applyMailInvitation(ctx, deps, in.ID)
	})

	counter := accountOperation("counterMailInvitation", http.MethodPost, mailInvitationPath+"/counter", "Propose a new time for the invitation in a message", "Mail")
	counter.Description = "Saves the event at its original time if unsaved, records tentative or declined participation locally (on the series or single occurrence), and queues a METHOD:COUNTER email to the organizer."
	counter.Errors = []int{400, 401, 403, 404, 409, 422, 500, 503}
	huma.Register(api, counter, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			Start        string `json:"start" minLength:"1" maxLength:"64" doc:"Proposed start as YYYY-MM-DD (all_day), YYYY-MM-DDTHH:MM[:SS], or RFC 3339 instant."`
			End          string `json:"end" minLength:"1" maxLength:"64" doc:"Proposed exclusive end in a matching format."`
			AllDay       bool   `json:"all_day,omitempty" doc:"Whether the proposed time is an all-day date range."`
			Timezone     string `json:"timezone,omitempty" maxLength:"64" doc:"Optional IANA time zone (or UTC) for a timed proposal."`
			Status       string `json:"status,omitempty" enum:"tentative,declined" default:"tentative" doc:"Your availability for the original slot: tentative (default) or declined."`
			Comment      string `json:"comment,omitempty" maxLength:"2000" doc:"Optional note to the organizer explaining the proposed time."`
			CalendarID   string `json:"calendar_id,omitempty" maxLength:"64" doc:"The local Calendar to save a new invitation in. Remembered for next time."`
			RecurrenceID string `json:"recurrence_id,omitempty" maxLength:"64" doc:"Optional occurrence identity to propose a new time for one occurrence of a recurring invitation."`
		}
	}) (*mailInvitationOutput, error) {
		return counterMailInvitation(ctx, deps, in.ID, calendar.CounterProposal{
			Start:        in.Body.Start,
			End:          in.Body.End,
			AllDay:       in.Body.AllDay,
			Timezone:     in.Body.Timezone,
			Status:       in.Body.Status,
			Comment:      in.Body.Comment,
			RecurrenceID: in.Body.RecurrenceID,
		}, in.Body.CalendarID)
	})

	acceptCounter := accountOperation("acceptMailInvitationCounter", http.MethodPost, mailInvitationPath+"/counter/accept", "Accept a guest's counter-proposal", "Mail")
	acceptCounter.Description = "Moves the organizer's local event (or materializes/updates a single-occurrence override) to the proposed time, bumps SEQUENCE, sets the proposer ACCEPTED and other attendees NEEDS-ACTION, sends an updated METHOD:REQUEST to all attendees, and records the accepted decision."
	acceptCounter.Errors = []int{400, 401, 403, 404, 409, 422, 500, 503}
	huma.Register(api, acceptCounter, func(ctx context.Context, in *CalendarPath) (*mailInvitationOutput, error) {
		return acceptMailInvitationCounter(ctx, deps, in.ID)
	})

	declineCounter := accountOperation("declineMailInvitationCounter", http.MethodPost, mailInvitationPath+"/counter/decline", "Decline a guest's counter-proposal", "Mail")
	declineCounter.Description = "Leaves the organizer's event unchanged, queues a METHOD:DECLINECOUNTER email to the proposing guest, and records the declined decision."
	declineCounter.Errors = []int{400, 401, 403, 404, 409, 422, 500, 503}
	huma.Register(api, declineCounter, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			Comment string `json:"comment,omitempty" maxLength:"2000" doc:"Optional note to the guest explaining why the proposed time was declined."`
		}
	}) (*mailInvitationOutput, error) {
		return declineMailInvitationCounter(ctx, deps, in.ID, in.Body.Comment)
	})
}

// invitationMessage reads and parses the invitation in a message. ok is false
// when the message has none Outpost can read.
func invitationMessage(ctx context.Context, deps Dependencies, workspaceID, messageID string) (calendar.EmailInvitationMessage, calendar.Invitation, bool, error) {
	if deps.Mail == nil || deps.Mail() == nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	msg, err := deps.Mail().MessageInvitation(ctx, workspaceID, messageID)
	if errors.Is(err, mail.ErrNoInvitation) {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, nil
	}
	if err != nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, mailInvitationError(ctx, deps, err)
	}
	inv, err := calendar.ParseInvitation(msg.Calendar)
	if err != nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, nil
	}
	return calendar.EmailInvitationMessage{
		AccountID:       msg.AccountID,
		AccountEmail:    msg.AccountEmail,
		AccountCanSend:  msg.AccountCanSend,
		From:            msg.From,
		MessageIDHeader: msg.MessageIDHeader,
		References:      msg.References,
	}, inv, true, nil
}

func mailInvitationError(ctx context.Context, deps Dependencies, err error) error {
	var invErr calendar.InvalidRecipientError
	switch {
	case errors.Is(err, mail.ErrMessageNotFound), errors.Is(err, mail.ErrBlobNotFound), errors.Is(err, mail.ErrAccountNotFound), errors.Is(err, calendar.ErrAccountNotFound):
		return NewProblem(404, "not_found", "Mail message not found.")
	case errors.Is(err, mail.ErrMessageBodyUnavailable):
		return NewProblem(503, "mail_body_unavailable", err.Error())
	case errors.Is(err, mail.ErrSMTPNotConfigured), errors.Is(err, calendar.ErrSMTPNotConfigured):
		return NewProblem(422, "smtp_not_configured", "This account can't send mail, so it can't answer invitations.")
	case errors.Is(err, mail.ErrInvalidCompose):
		return NewProblem(422, "validation_failed", err.Error())
	case errors.As(err, &invErr):
		return NewProblem(422, "validation_failed", invErr.Detail)
	}
	return calendarError(ctx, deps, err)
}

func mailInvitationFromView(v calendar.EmailInvitationView) MailInvitation {
	out := MailInvitation{
		Method:            v.Method,
		UID:               v.UID,
		Summary:           v.Summary,
		Start:             v.Start,
		End:               v.End,
		AllDay:            v.AllDay,
		ProposedStart:     v.ProposedStart,
		ProposedEnd:       v.ProposedEnd,
		ProposedAllDay:    v.ProposedAllDay,
		Comment:           v.Comment,
		Location:          v.Location,
		Description:       v.Description,
		URL:               v.URL,
		ConferenceURL:     v.ConferenceURL,
		RecurrenceSummary: v.RecurrenceSummary,
		Occurrence:        v.Occurrence,
		RecurrenceID:      v.RecurrenceID,
		Organizer: MailInvitationParty{
			Name:    v.Organizer.Name,
			Address: v.Organizer.Address,
			Status:  v.Organizer.Status,
		},
		Trusted:           v.Trusted,
		Status:            v.Status,
		State:             v.State,
		Changes:           v.Changes,
		Clashes:           make([]MailInvitationClash, 0, len(v.Clashes)),
		CanReply:          v.CanReply,
		ReplyBlocked:      v.ReplyBlocked,
		CanApply:          v.CanApply,
		AutoApplied:       v.AutoApplied,
		CanCounter:        v.CanCounter,
		CounterBlocked:    v.CounterBlocked,
		CounterDecision:   v.CounterDecision,
		CanAcceptCounter:  v.CanAcceptCounter,
		CanDeclineCounter: v.CanDeclineCounter,
	}
	if v.Replier != nil {
		out.Replier = &MailInvitationParty{
			Name:    v.Replier.Name,
			Address: v.Replier.Address,
			Status:  v.Replier.Status,
		}
	}
	if v.Saved != nil {
		out.Saved = &MailInvitationSaved{
			EventID:    v.Saved.EventID,
			CalendarID: v.Saved.CalendarID,
			Synced:     v.Saved.Synced,
		}
	}
	for _, c := range v.Clashes {
		out.Clashes = append(out.Clashes, MailInvitationClash{
			Summary: c.Summary,
			Start:   c.Start,
			End:     c.End,
			AllDay:  c.AllDay,
		})
	}
	return out
}

func readMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	out := &mailInvitationOutput{CacheControl: "private, no-store"}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil || !ok {
		return out, err
	}
	view, err := calSvc.ReadEmailInvitation(ctx, p.WorkspaceID, msg, inv)
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	mapped := mailInvitationFromView(view)
	out.Body.Invitation = &mapped
	return out, nil
}

func respondToMailInvitation(ctx context.Context, deps Dependencies, messageID, rawIdempotencyKey, status, calendarID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	var (
		idemKey     string
		cacheKey    httpx.IdempotencyKey
		requestHash string
	)
	if rawIdempotencyKey != "" {
		parsed, valid := httpx.ParseIdempotencyKey([]string{rawIdempotencyKey})
		if !valid {
			prob := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
			prob.RequestID = logging.RequestIDFromContext(ctx)
			return nil, prob
		}
		idemKey = parsed
	}
	var loadReplay func(ctx context.Context, q *sqlcgen.Queries) (*mailInvitationOutput, error)
	if idemKey != "" {
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if deps.Store == nil || deps.Store() == nil || deps.Crypto == nil || deps.Crypto() == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
		}
		rawReq, err := json.Marshal(struct {
			Status     string `json:"status"`
			CalendarID string `json:"calendar_id"`
		}{Status: status, CalendarID: calendarID})
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(rawReq)
		requestHash = hex.EncodeToString(sum[:])
		cacheKey = httpx.IdempotencyKey{
			WorkspaceID: p.WorkspaceID,
			Method:      http.MethodPost,
			Path:        "/api/v1/mail/messages/" + messageID + "/invitation/response",
			Key:         idemKey,
		}
		engine := idempotencyEngine(deps)
		loadReplay = func(ctx context.Context, q *sqlcgen.Queries) (*mailInvitationOutput, error) {
			replay, err := engine.LoadReplay(ctx, q, httpx.ReplayRequest{
				UserID:      p.UserID,
				Key:         cacheKey,
				RequestHash: requestHash,
				ReuseDetail: "Idempotency-Key was already used with a different invitation response.",
				BeforeVerify: func(ctx context.Context) error {
					if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
						return mapAuthError(ctx, deps.Logger, err)
					}
					return nil
				},
			})
			if err != nil {
				return nil, err
			}
			if replay == nil {
				return nil, nil
			}
			out := &mailInvitationOutput{CacheControl: "private, no-store"}
			if err := json.Unmarshal(replay.Body, &out.Body); err != nil {
				return nil, NewProblem(http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered.")
			}
			return out, nil
		}
		if replayed, err := loadReplay(ctx, deps.Store().Queries()); err != nil || replayed != nil {
			if err != nil {
				return nil, calendarError(ctx, deps, err)
			}
			return replayed, nil
		}
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok || inv.Method != calendar.MethodRequest {
		return nil, NewProblem(409, "not_an_invitation", "This message has no invitation to answer.")
	}
	var (
		replayedOut *mailInvitationOutput
		opts        calendar.RespondEmailInvitationOptions
	)
	if idemKey != "" {
		engine := idempotencyEngine(deps)
		opts.LoadReplay = func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
			hit, err := loadReplay(ctx, q)
			if err != nil {
				return false, err
			}
			if hit != nil {
				replayedOut = hit
				return true, nil
			}
			return false, nil
		}
		opts.Remember = func(ctx context.Context, q *sqlcgen.Queries, view calendar.EmailInvitationView) error {
			out := &mailInvitationOutput{CacheControl: "private, no-store"}
			mapped := mailInvitationFromView(view)
			out.Body.Invitation = &mapped
			encoded, err := json.Marshal(out.Body)
			if err != nil {
				return err
			}
			return engine.Remember(ctx, q, httpx.RememberRequest{
				UserID:             p.UserID,
				Key:                cacheKey,
				RequestHash:        requestHash,
				ProtectRequestHash: true,
				Status:             http.StatusOK,
				Body:               encoded,
			})
		}
	}
	remember, postView, replayed, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, inv, status, calendarID, opts)
	if err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	if replayed && replayedOut != nil {
		return replayedOut, nil
	}
	if remember && calendarID != "" && deps.Settings != nil && deps.Settings() != nil {
		// Best effort: the answer is saved even when the choice is not.
		_, _ = deps.Settings().UpdatePreferences(ctx, p, "", settings.PreferencePatch{MailInviteCalendarID: &calendarID}, nil)
	}
	out := &mailInvitationOutput{CacheControl: "private, no-store"}
	mapped := mailInvitationFromView(postView)
	out.Body.Invitation = &mapped
	return out, nil
}

func applyMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, NewProblem(409, "not_an_invitation", "This message has no invitation to apply.")
	}
	if err := calSvc.ApplyEmailInvitation(ctx, p, msg, inv); err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	return readMailInvitation(ctx, deps, messageID)
}

func counterMailInvitation(ctx context.Context, deps Dependencies, messageID string, proposal calendar.CounterProposal, calendarID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok || inv.Method != calendar.MethodRequest {
		return nil, NewProblem(409, "not_an_invitation", "This message has no invitation to propose a new time for.")
	}
	remember, err := calSvc.CounterEmailInvitation(ctx, p, msg, inv, proposal, calendarID)
	if err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	if remember && calendarID != "" && deps.Settings != nil && deps.Settings() != nil {
		_, _ = deps.Settings().UpdatePreferences(ctx, p, "", settings.PreferencePatch{MailInviteCalendarID: &calendarID}, nil)
	}
	return readMailInvitation(ctx, deps, messageID)
}

func acceptMailInvitationCounter(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok || inv.Method != calendar.MethodCounter {
		return nil, NewProblem(409, "not_a_counter_proposal", "This message has no counter-proposal to accept.")
	}
	if err := calSvc.AcceptCounterProposal(ctx, p, msg, inv); err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	return readMailInvitation(ctx, deps, messageID)
}

func declineMailInvitationCounter(ctx context.Context, deps Dependencies, messageID, comment string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok || inv.Method != calendar.MethodCounter {
		return nil, NewProblem(409, "not_a_counter_proposal", "This message has no counter-proposal to decline.")
	}
	if err := calSvc.DeclineCounterProposal(ctx, p, msg, inv, comment); err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	return readMailInvitation(ctx, deps, messageID)
}
