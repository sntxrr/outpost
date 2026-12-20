package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const maxInvitationClashes = 5

// EmailInvitationMessage carries the Mail-layer metadata of a message that
// contains a calendar invitation so Calendar can evaluate, answer, or apply it
// without importing internal/mail.
type EmailInvitationMessage struct {
	AccountID       string
	AccountEmail    string
	AccountCanSend  bool
	From            string
	MessageIDHeader string
	References      []string
}

// EmailInvitationParty is an organizer or attendee on an invitation card.
type EmailInvitationParty struct {
	Name    string
	Address string
	Status  string
}

// EmailInvitationClash is one busy event that overlaps an invitation.
type EmailInvitationClash struct {
	Summary string
	Start   string
	End     string
	AllDay  bool
}

// EmailInvitationSaved identifies the saved copy of an invitation's event in
// the User's Calendars.
type EmailInvitationSaved struct {
	EventID    string
	CalendarID string
	Synced     bool
}

// EmailInvitationView is the domain projection of an email calendar invitation
// compared against the Workspace's Calendars.
type EmailInvitationView struct {
	Method            string
	UID               string
	Summary           string
	Start             string
	End               string
	AllDay            bool
	ProposedStart     string
	ProposedEnd       string
	ProposedAllDay    bool
	Comment           string
	Location          string
	Description       string
	URL               string
	ConferenceURL     string
	RecurrenceSummary string
	Occurrence        bool
	RecurrenceID      string
	Organizer         EmailInvitationParty
	Replier           *EmailInvitationParty
	Trusted           bool
	Status            string
	State             string
	Saved             *EmailInvitationSaved
	Changes           []FieldChange
	Clashes           []EmailInvitationClash
	CanReply          bool
	ReplyBlocked      string
	CanApply          bool
	AutoApplied       bool
	CanCounter        bool
	CounterBlocked    string
	CounterDecision   string
	CanAcceptCounter  bool
	CanDeclineCounter bool
	// cancelled is set when a cancellation applied from email deleted the
	// event after this invitation was sent.
	cancelled bool
	// organizes is set when the event's organizer address is one the
	// Workspace sends as, so a reply or counter-proposal to it may be handled.
	organizes bool
	// organizerIdentityID is the Sending Identity matching the event's
	// organizer address (with SMTP configured when organizerCanSend is true).
	organizerIdentityID string
	organizerCanSend    bool
}

// ReadEmailInvitation compares inv against the Workspace's saved Calendars and
// returns the view shown on the email invite card.
func (s *Service) ReadEmailInvitation(ctx context.Context, workspaceID string, msg EmailInvitationMessage, inv Invitation) (EmailInvitationView, error) {
	var view EmailInvitationView
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		view, err = invitationViewTx(ctx, q, workspaceID, msg, inv)
		return err
	})
	return view, MapError(err)
}

// RespondEmailInvitationOptions carries optional hooks that run inside the
// same write transaction as RespondToEmailInvitationWithOptions so callers can
// check and record idempotency responses atomically with the event mutation.
type RespondEmailInvitationOptions struct {
	// LoadReplay runs before any mutation inside the write transaction. When
	// replayed is true, RespondToEmailInvitationWithOptions returns without
	// modifying state or invoking Remember.
	LoadReplay func(ctx context.Context, q *sqlcgen.Queries) (replayed bool, err error)
	// Remember runs after the mutation and after recomputing the post-mutation
	// invitation view inside the same write transaction.
	Remember func(ctx context.Context, q *sqlcgen.Queries, view EmailInvitationView) error
}

// RespondToEmailInvitation records status on the saved (or newly saved) event
// for an email REQUEST invitation and queues the attendee reply when needed.
// rememberCalendar reports whether a new local event was saved in calendarID
// and the caller may persist calendarID as the User's preferred invite Calendar.
func (s *Service) RespondToEmailInvitation(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation, status, calendarID string) (bool, error) {
	remember, _, _, err := s.RespondToEmailInvitationWithOptions(ctx, p, msg, inv, status, calendarID, RespondEmailInvitationOptions{})
	return remember, err
}

// RespondToEmailInvitationWithOptions is RespondToEmailInvitation with optional
// single-transaction idempotency replay/remember hooks. It returns whether the
// caller should remember calendarID, the post-mutation view (empty when
// replayed), and whether LoadReplay short-circuited the transaction.
func (s *Service) RespondToEmailInvitationWithOptions(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation, status, calendarID string, opts RespondEmailInvitationOptions) (bool, EmailInvitationView, bool, error) {
	remember := false
	replayed := false
	var postView EmailInvitationView
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		if opts.LoadReplay != nil {
			hit, err := opts.LoadReplay(ctx, q)
			if err != nil {
				return err
			}
			if hit {
				replayed = true
				return nil
			}
		}
		if err := s.respondToEmailInvitationTx(ctx, q, p, workspace, msg, inv, status, calendarID, &remember); err != nil {
			return err
		}
		var err error
		postView, err = invitationViewTx(ctx, q, workspace, msg, inv)
		if err != nil {
			return err
		}
		if opts.Remember != nil {
			if err := opts.Remember(ctx, q, postView); err != nil {
				return err
			}
		}
		return nil
	})
	return remember, postView, replayed, err
}

func (s *Service) respondToEmailInvitationTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, workspace string, msg EmailInvitationMessage, inv Invitation, status, calendarID string, remember *bool) error {
	synced, local, err := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail)
	if err != nil {
		return err
	}
	if synced != nil {
		// The provider tells the organizer.
		if inv.RecurrenceID != "" {
			if allowed, reason := canReplyEmailInvitation(ctx, EmailInvitationView{}, inv, msg, synced, local); !allowed {
				return httpx.NewProblem(409, "cannot_reply", reason)
			}
			if ParticipationForOccurrence(synced.row.Ical, synced.address, inv.RecurrenceID) == status {
				return nil
			}
			payload, err := respondOccurrence(ctx, synced.row.Ical, synced.address, inv.RecurrenceID, status)
			if err != nil {
				return OccurrenceError(err)
			}
			_, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), synced.row, synced.row.CalendarID, payload)
			return err
		}
		if Participation(synced.row.Ical, synced.address) == status {
			return nil
		}
		payload, err := Respond(synced.row.Ical, synced.address, status)
		if err != nil {
			return FieldsError(err)
		}
		_, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), synced.row, synced.row.CalendarID, payload)
		return err
	}
	view := EmailInvitationView{
		State:   "new",
		Trusted: sameInvitationAddress(msg.From, inv.Organizer.Address),
	}
	if local != nil {
		view.State = map[InvitationOrder]string{
			InvitationNewer: "newer", InvitationSame: "current", InvitationOlder: "outdated",
		}[CompareInvitation(local.row.Ical, inv)]
	} else if view.cancelled, err = cancelledInvitationTx(ctx, q, workspace, inv); err != nil {
		return err
	}
	if allowed, reason := canReplyEmailInvitation(ctx, view, inv, msg, nil, local); !allowed {
		return httpx.NewProblem(409, "cannot_reply", reason)
	}
	var row sqlcgen.CalendarEvent
	var address string
	if local != nil {
		row, address = local.row, local.address
		if view.State == "newer" && view.Trusted {
			// Answering a newer invitation from the organizer saves it first.
			applied, deleted, err := ApplyInvitation(row.Ical, inv)
			if err != nil {
				return FieldsError(err)
			}
			if !deleted {
				if row, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), row, row.CalendarID, applied); err != nil {
					return err
				}
			}
		}
	} else {
		cal, err := invitationCalendarTx(ctx, q, workspace, calendarID)
		if err != nil {
			return err
		}
		payload, err := Inspect(inv.Stored)
		if err != nil {
			return FieldsError(err)
		}
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return err
		}
		if row, err = s.InsertEventTx(ctx, q, OriginInvitation(), workspace, cal.ID, eventID, "", payload); err != nil {
			return err
		}
		address = msg.AccountEmail
		if calendarID != "" {
			prefs, err := invitationCalendarPreferencesTx(ctx, q, workspace)
			if err != nil {
				return err
			}
			// Don't overwrite the "last picked" fallback when answering into the Default Calendar.
			*remember = calendarID != prefs.CalendarDefaultID
		}
	}
	if err := s.rememberInvitationTx(ctx, q, row, msg, address); err != nil {
		return err
	}
	var scope EventScope
	if inv.RecurrenceID != "" {
		scope = EventScope{Scope: "occurrence", RecurrenceID: inv.RecurrenceID}
		if ParticipationForOccurrence(row.Ical, address, inv.RecurrenceID) == status {
			return nil
		}
	} else if allVEventsHaveParticipation(row.Ical, address, status) {
		return nil
	}
	_, err = s.AnswerLocalInvitationTx(ctx, q, OriginInvitation(), p.UserID, row, msg.AccountID, address, status, scope, msg.MessageIDHeader, msg.References)
	return err
}

// ApplyEmailInvitation applies an invitation update, cancellation, or attendee
// reply to the saved local copy inside a single authorized write transaction.
func (s *Service) ApplyEmailInvitation(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation) error {
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		view, err := invitationViewTx(ctx, q, workspace, msg, inv)
		if err != nil {
			return err
		}
		if !view.CanApply {
			if !view.Trusted {
				return httpx.NewProblem(409, "untrusted_sender", "This message doesn't come from the event's organizer, so it can't change the event.")
			}
			return httpx.NewProblem(409, "nothing_to_apply", "Your Calendar already has this version or a newer one.")
		}
		_, local, err := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil || local == nil {
			return err
		}
		if inv.Method == MethodReply {
			payload, _, err := ApplyReply(local.row.Ical, inv)
			if err != nil {
				if errors.Is(err, ErrOccurrenceNotFound) || errors.Is(err, ErrSeriesSplit) {
					return OccurrenceError(err)
				}
				return FieldsError(err)
			}
			_, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), local.row, local.row.CalendarID, payload)
			return err
		}
		payload, deleted, err := ApplyInvitation(local.row.Ical, inv)
		if err != nil {
			return FieldsError(err)
		}
		if deleted {
			if err := s.DeleteEventTx(ctx, q, OriginInvitation(), local.row); err != nil {
				return err
			}
			return s.rememberCancellationTx(ctx, q, workspace, inv)
		}
		_, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), local.row, local.row.CalendarID, payload)
		return err
	})
}

// AutoApplyEmailInvitation automatically applies a verified email REQUEST
// update, CANCEL, or REPLY to an already-saved local writable Calendar event
// without requiring an HTTP Principal. It never creates new events for unknown
// UIDs, never auto-applies COUNTER or DECLINECOUNTER messages, and never
// mutates synced external or read-only calendars. On organizer cancellation it
// deletes the event directly (skipping Trash, matching manual removal) and
// records a cancellation tombstone. When applied, it records a move-proof entry
// in calendar_auto_applied_invitations and returns applied=true.
func (s *Service) AutoApplyEmailInvitation(ctx context.Context, workspaceID string, msg EmailInvitationMessage, inv Invitation) (bool, error) {
	if strings.TrimSpace(workspaceID) == "" {
		return false, nil
	}
	if inv.Method != MethodRequest && inv.Method != MethodCancel && inv.Method != MethodReply {
		return false, nil
	}
	applied := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		applied = false
		view, err := invitationViewTx(ctx, q, workspaceID, msg, inv)
		if err != nil {
			return err
		}
		if !view.CanApply {
			return nil
		}
		_, local, err := invitationCopiesTx(ctx, q, workspaceID, inv, msg.AccountEmail)
		if err != nil || local == nil {
			return err
		}
		if inv.Method == MethodReply {
			payload, _, err := ApplyReply(local.row.Ical, inv)
			if err != nil {
				s.logger.Warn("calendar: auto-apply invitation reply failed", "workspace_id", workspaceID, "event_uid", inv.UID, "method", inv.Method, "error", err)
				return nil
			}
			if _, err := s.ReplaceEventTx(ctx, q, OriginInvitation(), local.row, local.row.CalendarID, payload); err != nil {
				return err
			}
		} else {
			payload, deleted, err := ApplyInvitation(local.row.Ical, inv)
			if err != nil {
				s.logger.Warn("calendar: auto-apply invitation update failed", "workspace_id", workspaceID, "event_uid", inv.UID, "method", inv.Method, "error", err)
				return nil
			}
			if deleted {
				if err := s.DeleteEventTx(ctx, q, OriginInvitation(), local.row); err != nil {
					return err
				}
				if err := s.rememberCancellationTx(ctx, q, workspaceID, inv); err != nil {
					return err
				}
			} else {
				if _, err := s.ReplaceEventTx(ctx, q, OriginInvitation(), local.row, local.row.CalendarID, payload); err != nil {
					return err
				}
			}
		}
		if err := s.recordAutoAppliedInvitationTx(ctx, q, workspaceID, inv, msg.From, msg.MessageIDHeader); err != nil {
			return err
		}
		applied = true
		return nil
	})
	return applied, MapError(err)
}

// CounterEmailInvitation saves the event at its original time if unsaved,
// records the attendee's PARTSTAT (tentative or declined) on the series or
// matching RECURRENCE-ID override, and queues a METHOD:COUNTER email to the
// organizer immediately. rememberCalendar reports whether a new local event
// was saved in calendarID and the caller may persist calendarID as the User's
// preferred invite Calendar.
func (s *Service) CounterEmailInvitation(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation, proposal CounterProposal, calendarID string) (bool, error) {
	status, _, err := normalizeCounterStatus(proposal.Status)
	if err != nil {
		return false, FieldsError(err)
	}
	proposal.Status = status
	reqRID := strings.TrimSpace(proposal.RecurrenceID)
	if reqRID != "" {
		if _, err := recurrenceKeyTime(reqRID); err != nil {
			return false, httpx.NewProblem(422, "invalid_recurrence_scope", "Supply a valid occurrence identity.")
		}
		reqRID = utcInstant(reqRID)
	}
	effectiveRID := inv.RecurrenceID
	if reqRID != "" {
		if effectiveRID != "" && effectiveRID != reqRID {
			return false, httpx.NewProblem(422, "invalid_recurrence_scope", "This invitation is for a different occurrence.")
		}
		effectiveRID = reqRID
	}
	proposal.RecurrenceID = effectiveRID

	remember := false
	err = s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		synced, local, err := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil {
			return err
		}
		view := EmailInvitationView{
			State:   "new",
			Trusted: sameInvitationAddress(msg.From, inv.Organizer.Address),
		}
		if local != nil {
			view.State = map[InvitationOrder]string{
				InvitationNewer: "newer", InvitationSame: "current", InvitationOlder: "outdated",
			}[CompareInvitation(local.row.Ical, inv)]
		} else if synced == nil {
			if view.cancelled, err = cancelledInvitationTx(ctx, q, workspace, inv); err != nil {
				return err
			}
		}
		if allowed, reason := canCounterEmailInvitation(ctx, view, inv, msg, synced, local); !allowed {
			return httpx.NewProblem(409, "cannot_counter", reason)
		}
		var row sqlcgen.CalendarEvent
		var address string
		if local != nil {
			row, address = local.row, local.address
			if view.State == "newer" && view.Trusted {
				applied, deleted, err := ApplyInvitation(row.Ical, inv)
				if err != nil {
					return FieldsError(err)
				}
				if !deleted {
					if row, err = s.ReplaceEventTx(ctx, q, OriginInvitation(), row, row.CalendarID, applied); err != nil {
						return err
					}
				}
			}
		} else {
			cal, err := invitationCalendarTx(ctx, q, workspace, calendarID)
			if err != nil {
				return err
			}
			payload, err := Inspect(inv.Stored)
			if err != nil {
				return FieldsError(err)
			}
			eventID, err := id.New(id.PrefixEvent)
			if err != nil {
				return err
			}
			if row, err = s.InsertEventTx(ctx, q, OriginInvitation(), workspace, cal.ID, eventID, "", payload); err != nil {
				return err
			}
			address = msg.AccountEmail
			if calendarID != "" {
				prefs, err := invitationCalendarPreferencesTx(ctx, q, workspace)
				if err != nil {
					return err
				}
				remember = calendarID != prefs.CalendarDefaultID
			}
		}
		if err := s.rememberInvitationTx(ctx, q, row, msg, address); err != nil {
			return err
		}
		_, err = s.counterLocalInvitationTx(ctx, q, OriginInvitation(), p.UserID, row, msg.AccountID, address, proposal, msg.MessageIDHeader, msg.References)
		return err
	})
	return remember, err
}

// AcceptCounterProposal accepts an incoming METHOD:COUNTER from an invited
// guest: moves the organizer's local event (or materializes/updates the
// RECURRENCE-ID override) to the proposed time, sets the proposer ACCEPTED and
// other attendees NEEDS-ACTION, bumps SEQUENCE and emails updated
// METHOD:REQUEST to all attendees via the Organize pipeline, and records
// decision = 'accepted' in calendar_counter_decisions.
func (s *Service) AcceptCounterProposal(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation) error {
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		view, err := invitationViewTx(ctx, q, workspace, msg, inv)
		if err != nil {
			return err
		}
		if !view.CanAcceptCounter {
			if view.CounterDecision != "" {
				return httpx.NewProblem(409, "counter_already_handled", "You already responded to this time proposal.")
			}
			if !view.Trusted {
				return httpx.NewProblem(409, "untrusted_sender", "This message doesn't come from the attendee who proposed the new time.")
			}
			if _, local, lerr := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail); lerr == nil && local != nil && counterIsSequenceOutdated(local.row.Ical, inv) {
				return httpx.NewProblem(409, "counter_outdated", "This time proposal is for an older version of the event.")
			}
			return httpx.NewProblem(409, "cannot_accept_counter", "This time proposal can't be accepted.")
		}
		_, local, err := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil {
			return err
		}
		if local == nil {
			return httpx.NewProblem(409, "cannot_accept_counter", "The event for this time proposal is no longer in your Calendar.")
		}
		fields, err := proposedFieldsFromCounter(inv)
		if err != nil {
			return FieldsError(err)
		}
		var moved Payload
		if inv.RecurrenceID != "" {
			moved, err = ChangeOccurrence(ctx, local.row.Ical, inv.RecurrenceID, &fields)
			if err != nil {
				return OccurrenceError(err)
			}
		} else {
			moved, err = Patch(local.row.Ical, fields, local.row.Recurring)
			if err != nil {
				return FieldsError(err)
			}
		}
		var updatedRaw string
		if inv.RecurrenceID != "" {
			updatedRaw, err = setCounterAcceptedAttendeesForOccurrence(moved.Raw, inv.RecurrenceID, view.Replier.Address, inv.Organizer.Address)
			if err != nil {
				return OccurrenceError(err)
			}
		} else {
			updatedRaw = setCounterAcceptedAttendees(moved.Raw, view.Replier.Address, inv.Organizer.Address)
		}
		payload, err := Inspect(updatedRaw)
		if err != nil {
			return FieldsError(err)
		}
		origin := OriginUser(p.UserID, InvitationOptions{SendFrom: view.organizerIdentityID})
		if _, err := s.ReplaceEventTx(ctx, q, origin, local.row, local.row.CalendarID, payload); err != nil {
			return err
		}
		return s.recordCounterDecisionTx(ctx, q, workspace, inv, view.Replier.Address, msg.MessageIDHeader, "accepted")
	})
}

// DeclineCounterProposal declines an incoming METHOD:COUNTER from an invited
// guest: leaves the organizer's local event unchanged, queues
// METHOD:DECLINECOUNTER to the proposing guest, and records decision =
// 'declined' in calendar_counter_decisions.
func (s *Service) DeclineCounterProposal(ctx context.Context, p *authctx.Principal, msg EmailInvitationMessage, inv Invitation, comment string) error {
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		view, err := invitationViewTx(ctx, q, workspace, msg, inv)
		if err != nil {
			return err
		}
		if !view.CanDeclineCounter {
			if view.CounterDecision != "" {
				return httpx.NewProblem(409, "counter_already_handled", "You already responded to this time proposal.")
			}
			if !view.Trusted {
				return httpx.NewProblem(409, "untrusted_sender", "This message doesn't come from the attendee who proposed the new time.")
			}
			if _, local, lerr := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail); lerr == nil && local != nil && counterIsSequenceOutdated(local.row.Ical, inv) {
				return httpx.NewProblem(409, "counter_outdated", "This time proposal is for an older version of the event.")
			}
			return httpx.NewProblem(409, "cannot_decline_counter", "This time proposal can't be declined.")
		}
		_, local, err := invitationCopiesTx(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil {
			return err
		}
		if local == nil {
			return httpx.NewProblem(409, "cannot_decline_counter", "The event for this time proposal is no longer in your Calendar.")
		}
		sender, err := s.mailer.SenderTx(ctx, q, workspace, p.UserID, view.organizerIdentityID)
		if err != nil {
			return organizerSenderError(err)
		}
		declineInv := inv
		if cal, err := decodeCalendar(local.row.Ical); err == nil {
			if comp := savedComponent(cal, inv.RecurrenceID); comp != nil {
				savedSeq, _ := componentVersion(comp)
				if savedSeq > declineInv.Sequence {
					declineInv.Sequence = savedSeq
				}
			}
		}
		proposer := Party{Name: view.Replier.Name, Address: view.Replier.Address}
		trimmedComment := strings.TrimSpace(comment)
		icsData, err := BuildDeclineCounter(declineInv, proposer, trimmedComment, s.clock.Now())
		if err != nil {
			return FieldsError(err)
		}
		title := subjectTitle(view.Summary)
		senderName := sender.From.Name
		if senderName == "" {
			senderName = sender.From.Address
		}
		intro := senderName + " declined your proposed time for " + title + "."
		if trimmedComment != "" {
			intro += "\n\n" + trimmedComment
		}
		refs := msg.References
		if msg.MessageIDHeader != "" && (len(refs) == 0 || refs[len(refs)-1] != msg.MessageIDHeader) {
			refs = append(append([]string{}, refs...), msg.MessageIDHeader)
		}
		stampKey := counterStampKey(inv.Stamp, msg.MessageIDHeader)
		err = s.mailer.QueueOrganizerMessageTx(ctx, q, OrganizerMessage{
			WorkspaceID:    workspace,
			Sender:         sender,
			To:             []string{proposer.Address},
			Subject:        "Declined new time: " + title,
			Intro:          intro,
			Calendar:       icsData,
			Method:         "DECLINECOUNTER",
			InReplyTo:      msg.MessageIDHeader,
			References:     refs,
			IdempotencyKey: OutboxKeyPrefix + "declinecounter:" + local.row.ID + ":" + AttendeeKey(proposer.Address) + ":" + stampKey,
		})
		if err != nil {
			if errors.Is(err, ErrMailUnavailable) {
				return httpx.NewProblem(503, "service_unavailable", "Mail is unavailable.")
			}
			var invErr InvalidRecipientError
			if errors.As(err, &invErr) {
				return httpx.NewProblem(422, "invalid_calendar_event", "The attendee's address can't be emailed: "+invErr.Detail)
			}
			return err
		}
		return s.recordCounterDecisionTx(ctx, q, workspace, inv, proposer.Address, msg.MessageIDHeader, "declined")
	})
}

// invitationCopy is one saved event with the invitation's UID.
type invitationCopy struct {
	row      sqlcgen.CalendarEvent
	calendar sqlcgen.Calendar
	// address is the attendee address that answers for this copy: the synced
	// account's address, or the address a local copy was invited as.
	address string
	synced  bool
	// invited is set when a local copy was saved from an email invitation.
	invited *sqlcgen.GetCalendarEventInvitationRow
}

// invitationCopiesTx finds the saved copies of an invitation's event. synced is
// the copy on a writable synced Calendar whose account is invited, and local
// the copy on a writable local Calendar. Either may be nil.
//
// The account that received the message answers. A synced copy answers for it
// when its account has the same address, or when the receiving address isn't
// on the guest list (the invitation came to an alias). When the receiving
// address is a different guest, a synced copy belongs to someone else and is
// not used. A local copy always answers as the receiving address.
func invitationCopiesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation, accountEmail string) (synced, local *invitationCopy, err error) {
	rows, err := q.ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: workspaceID, Uid: inv.UID})
	if err != nil {
		return nil, nil, err
	}
	_, receiverInvited := inv.Attendee(accountEmail)
	var other *invitationCopy
	for _, row := range rows {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: row.CalendarID})
		if err != nil {
			return nil, nil, err
		}
		if cal.ReadOnly {
			continue
		}
		address, err := AccountAddressTx(ctx, q, workspaceID, row.CalendarID)
		if err != nil {
			return nil, nil, err
		}
		if address != "" {
			if ParticipationForOccurrence(row.Ical, address, inv.RecurrenceID) == "" && anyVEventParticipation(row.Ical, address) == "" {
				continue
			}
			c := &invitationCopy{row: row, calendar: cal, address: address, synced: true}
			if sameInvitationAddress(address, accountEmail) {
				if synced == nil {
					synced = c
				}
			} else if other == nil {
				other = c
			}
			continue
		}
		if cal.SyncConnectionID.Valid {
			continue
		}
		c := &invitationCopy{row: row, calendar: cal, address: accountEmail}
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: workspaceID, EventID: row.ID})
		if err == nil {
			c.invited = &invited
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, nil, err
		}
		// Prefer the copy saved from an email invitation.
		if local == nil || (local.invited == nil && c.invited != nil) {
			local = c
		}
	}
	if synced == nil && !receiverInvited {
		synced = other
	}
	return synced, local, nil
}

// cancelledInvitationTx reports whether a cancellation applied from email
// deleted the event after this invitation was sent.
func cancelledInvitationTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation) (bool, error) {
	row, err := q.GetCalendarInvitationCancellation(ctx, sqlcgen.GetCalendarInvitationCancellationParams{WorkspaceID: workspaceID, Uid: inv.UID})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !sameInvitationAddress(row.OrganizerAddress, inv.Organizer.Address) {
		return false, nil
	}
	stamp, _ := time.Parse(time.RFC3339, row.Stamp)
	newer := int64(inv.Sequence) > row.Sequence || (int64(inv.Sequence) == row.Sequence && inv.Stamp.After(stamp))
	return !newer, nil
}

// rememberCancellationTx records a cancellation that deleted the event.
func (s *Service) rememberCancellationTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation) error {
	return q.UpsertCalendarInvitationCancellation(ctx, sqlcgen.UpsertCalendarInvitationCancellationParams{
		WorkspaceID: workspaceID, Uid: inv.UID, OrganizerAddress: inv.Organizer.Address,
		Sequence: int64(inv.Sequence), Stamp: inv.Stamp.UTC().Format(time.RFC3339), Now: db.FormatTime(s.clock.Now()),
	})
}

func sameInvitationAddress(a, b string) bool {
	return a != "" && b != "" && AttendeeKey(strings.TrimSpace(a)) == AttendeeKey(strings.TrimSpace(b))
}

func invitationViewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg EmailInvitationMessage, inv Invitation) (EmailInvitationView, error) {
	view := EmailInvitationView{
		Method: inv.Method, UID: inv.UID, Summary: inv.Event.Summary, Start: inv.Event.Start, End: inv.Event.End,
		AllDay: len(inv.Event.Start) == len(time.DateOnly), Comment: inv.Comment, Location: inv.Event.Location,
		Description: inv.Event.Description, URL: inv.Event.URL, ConferenceURL: inv.Event.ConferenceURL,
		RecurrenceSummary: inv.Event.RecurrenceSummary, Occurrence: inv.RecurrenceID != "", RecurrenceID: inv.RecurrenceID,
		Organizer: EmailInvitationParty{Name: inv.Organizer.Name, Address: inv.Organizer.Address},
		State:     "new", Changes: []FieldChange{}, Clashes: []EmailInvitationClash{},
	}
	view.Trusted = sameInvitationAddress(msg.From, inv.Organizer.Address)
	switch inv.Method {
	case MethodReply:
		if len(inv.Attendees) == 1 {
			replier := inv.Attendees[0]
			view.Replier = &EmailInvitationParty{Name: replier.Name, Address: replier.Address, Status: replier.Status}
			view.Trusted = sameInvitationAddress(msg.From, replier.Address)
		}
	case MethodCounter:
		view.ProposedStart = inv.Event.Start
		view.ProposedEnd = inv.Event.End
		view.ProposedAllDay = len(inv.Event.Start) == len(time.DateOnly)
		if proposer, trusted, ok := counterProposer(inv, msg.From); ok {
			view.Replier = &EmailInvitationParty{Name: proposer.Name, Address: proposer.Address, Status: proposer.Status}
			view.Trusted = trusted
		} else {
			view.Trusted = false
		}
	}
	synced, local, err := invitationCopiesTx(ctx, q, workspaceID, inv, msg.AccountEmail)
	if err != nil {
		return view, err
	}
	if synced == nil && local == nil && inv.Method == MethodRequest {
		if view.cancelled, err = cancelledInvitationTx(ctx, q, workspaceID, inv); err != nil {
			return view, err
		}
		if view.cancelled {
			view.State = "outdated"
		}
	}
	saved := local
	if synced != nil {
		saved = synced
	}
	if attendee, ok := inv.Attendee(msg.AccountEmail); ok {
		view.Status = attendee.Status
	}
	if saved != nil {
		view.Saved = &EmailInvitationSaved{EventID: saved.row.ID, CalendarID: saved.row.CalendarID, Synced: saved.synced}
		if status := savedInvitationParticipation(saved.row.Ical, saved.address, inv.RecurrenceID); status != "" {
			view.Status = status
		}
		switch CompareInvitation(saved.row.Ical, inv) {
		case InvitationNewer:
			view.State = "newer"
		case InvitationSame:
			view.State = "current"
		default:
			view.State = "outdated"
		}
		switch inv.Method {
		case MethodRequest:
			if view.State == "newer" && inv.Stored != "" {
				view.Changes = invitationChangedFields(ctx, inv, saved.row.Ical)
			}
		case MethodCounter:
			if sStart, sEnd, sAllDay, sSummary, sLocation, ok := savedEventDisplay(ctx, saved.row.Ical, inv.RecurrenceID); ok {
				view.Start, view.End, view.AllDay = sStart, sEnd, sAllDay
				if view.Summary == "" {
					view.Summary = sSummary
				}
				if view.Location == "" {
					view.Location = sLocation
				}
			}
			view.Changes = counterChangedFields(ctx, inv, saved.row.Ical)
		case MethodDeclineCounter:
			if sStart, sEnd, sAllDay, sSummary, sLocation, ok := savedEventDisplay(ctx, saved.row.Ical, inv.RecurrenceID); ok {
				if view.Start == "" {
					view.Start, view.End, view.AllDay = sStart, sEnd, sAllDay
				}
				if view.Summary == "" {
					view.Summary = sSummary
				}
				if view.Location == "" {
					view.Location = sLocation
				}
			}
		}
	}
	if (inv.Method == MethodRequest || inv.Method == MethodCounter) && inv.Event.Availability != "free" {
		view.Clashes, err = invitationClashesTx(ctx, q, workspaceID, inv)
		if err != nil {
			return view, err
		}
	}
	if inv.Method == MethodReply && local != nil {
		if view.organizes, err = accountSendsAsTx(ctx, q, workspaceID, msg, inv.Organizer.Address); err != nil {
			return view, err
		}
	}
	if inv.Method == MethodCounter {
		if view.Replier != nil {
			if view.CounterDecision, err = counterDecisionTx(ctx, q, workspaceID, inv, view.Replier.Address, msg.MessageIDHeader); err != nil {
				return view, err
			}
		}
		if local != nil {
			if view.organizerIdentityID, view.organizerCanSend, view.organizes, err = organizerIdentityTx(ctx, q, workspaceID, msg, inv.Organizer.Address); err != nil {
				return view, err
			}
		}
	}
	view.CanReply, view.ReplyBlocked = canReplyEmailInvitation(ctx, view, inv, msg, synced, local)
	view.CanCounter, view.CounterBlocked = canCounterEmailInvitation(ctx, view, inv, msg, synced, local)
	view.CanApply = canApplyEmailInvitation(view, inv, local)
	if view.Trusted && (inv.Method == MethodRequest || inv.Method == MethodCancel || inv.Method == MethodReply) {
		if view.AutoApplied, err = autoAppliedTx(ctx, q, workspaceID, inv, msg.From, msg.MessageIDHeader); err != nil {
			return view, err
		}
	}
	view.CanAcceptCounter, view.CanDeclineCounter = canDecideCounterProposal(ctx, view, inv, local)
	return view, nil
}

func savedInvitationParticipation(raw, address, recurrenceID string) string {
	if address == "" {
		return ""
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	if recurrenceID == "" && !hasMasterEvent(cal) {
		return ""
	}
	return componentParticipation(componentForOccurrence(cal, recurrenceID), address)
}

func invitationChangedFields(ctx context.Context, inv Invitation, savedRaw string) []FieldChange {
	if inv.RecurrenceID == "" {
		return ChangedFields(inv.Stored, savedRaw)
	}
	remoteRaw, err := occurrenceComparableRaw(inv.cal, inv.RecurrenceID)
	if err != nil {
		return ChangedFields(inv.Stored, savedRaw)
	}
	sel, err := readSeriesSelection(ctx, savedRaw, inv.RecurrenceID)
	if err != nil {
		return []FieldChange{}
	}
	source := sel.master
	if sel.effective != nil {
		source = *sel.effective
	}
	eventRaw := source.raw
	if sel.exact == nil {
		rebased, err := rebaseComponent(source, sel.start, sel.end, sel.period)
		if err != nil {
			return []FieldChange{}
		}
		eventRaw = rebased
	}
	eventRaw = editComponent(source.event, eventRaw, clearSchedule())
	return ChangedFields(remoteRaw, sel.object(eventRaw))
}

func occurrenceComparableRaw(cal *ical.Calendar, recurrenceID string) (string, error) {
	if cal == nil {
		return "", ErrInvitation
	}
	comp := savedComponent(cal, recurrenceID)
	if comp == nil {
		events := cal.Events()
		if len(events) == 0 {
			return "", ErrInvitation
		}
		comp = events[0].Component
	}
	shown := ical.NewCalendar()
	for _, child := range cal.Children {
		if child.Name == ical.CompTimezone {
			shown.Children = append(shown.Children, child)
		}
	}
	single := ical.NewComponent(ical.CompEvent)
	for name, props := range comp.Props {
		if name != ical.PropRecurrenceID {
			single.Props[name] = props
		}
	}
	if single.Props.Get(ical.PropDateTimeStart) == nil {
		if rid := comp.Props.Get(ical.PropRecurrenceID); rid != nil {
			start := *rid
			start.Name = ical.PropDateTimeStart
			single.Props.Set(&start)
		}
	}
	shown.Children = append(shown.Children, single)
	return encodeCalendar(shown)
}

func canReplyEmailInvitation(ctx context.Context, view EmailInvitationView, inv Invitation, msg EmailInvitationMessage, synced, local *invitationCopy) (bool, string) {
	switch {
	case inv.Method != MethodRequest:
		return false, ""
	case inv.multipleOccurrences():
		return false, "This message covers multiple occurrences of a repeating event. Answer each occurrence in Calendar."
	case synced != nil:
		if inv.RecurrenceID != "" {
			if _, err := readSeriesSelection(ctx, synced.row.Ical, inv.RecurrenceID); err != nil {
				return false, "This occurrence is no longer in your Calendar."
			}
		}
		return true, ""
	case view.cancelled:
		return false, "The organizer cancelled this event."
	case view.State == "outdated":
		return false, "A newer version of this invitation is in your Calendar. Answer it there."
	case local == nil && inv.Stored == "":
		return false, "This message changes one occurrence of an event that isn't in your Calendar."
	}
	if local != nil {
		saved, err := SavedInvitation(local.row.Ical)
		if err != nil || !sameInvitationAddress(saved.Organizer.Address, inv.Organizer.Address) {
			return false, "This invitation's organizer doesn't match the event in your Calendar."
		}
		if inv.RecurrenceID != "" {
			if !local.row.Recurring {
				return false, "This message is about one occurrence of a repeating event, but the saved event doesn't repeat."
			}
			if !(view.State == "newer" && view.Trusted) {
				if _, err := readSeriesSelection(ctx, local.row.Ical, inv.RecurrenceID); err != nil {
					return false, "This occurrence is no longer in your Calendar."
				}
			}
		}
	}
	if _, ok := inv.Attendee(msg.AccountEmail); !ok {
		return false, "You can't answer from here: " + msg.AccountEmail + " isn't on this invitation's guest list."
	}
	if !msg.AccountCanSend {
		return false, "Set up sending for " + msg.AccountEmail + " in Mail settings to answer invitations."
	}
	return true, ""
}

// canApplyEmailInvitation reports whether an update, cancellation or reply may
// change the saved local copy: it must come from the organizer (or the replying
// attendee) and be newer than the copy. A synced copy is updated by its
// provider.
func canApplyEmailInvitation(view EmailInvitationView, inv Invitation, local *invitationCopy) bool {
	if local == nil || view.Saved == nil || view.Saved.Synced || !view.Trusted {
		return false
	}
	saved, err := SavedInvitation(local.row.Ical)
	if err != nil || !sameInvitationAddress(saved.Organizer.Address, inv.Organizer.Address) {
		return false
	}
	switch inv.Method {
	case MethodReply:
		if view.Replier == nil || !view.organizes {
			return false
		}
		// A newer reply with the answer already shown is still taken, so an
		// older answer that arrives after it can't win.
		_, ok := saved.AttendeeForOccurrence(view.Replier.Address, inv.RecurrenceID)
		return ok && ReplyIsNewer(local.row.Ical, inv)
	case MethodRequest, MethodCancel:
		if inv.RecurrenceID != "" && !local.row.Recurring {
			return false
		}
		return view.State == "newer"
	default:
		return false
	}
}

func canCounterEmailInvitation(ctx context.Context, view EmailInvitationView, inv Invitation, msg EmailInvitationMessage, synced, local *invitationCopy) (bool, string) {
	switch {
	case inv.Method != MethodRequest:
		return false, ""
	case inv.multipleOccurrences():
		return false, "This message covers multiple occurrences of a repeating event. Propose a new time for one occurrence in Calendar."
	case synced != nil:
		return false, "Proposing a new time isn't available for events on synced calendars."
	case view.cancelled:
		return false, "The organizer cancelled this event."
	case view.State == "outdated":
		return false, "A newer version of this invitation is in your Calendar. Propose a new time from there."
	case local == nil && inv.Stored == "":
		return false, "This message changes one occurrence of an event that isn't in your Calendar."
	}
	if local != nil {
		saved, err := SavedInvitation(local.row.Ical)
		if err != nil || !sameInvitationAddress(saved.Organizer.Address, inv.Organizer.Address) {
			return false, "This invitation's organizer doesn't match the event in your Calendar."
		}
		if inv.RecurrenceID != "" {
			if !local.row.Recurring {
				return false, "This message is about one occurrence of a repeating event, but the saved event doesn't repeat."
			}
			if !(view.State == "newer" && view.Trusted) {
				if _, err := readSeriesSelection(ctx, local.row.Ical, inv.RecurrenceID); err != nil {
					return false, "This occurrence is no longer in your Calendar."
				}
			}
		}
	}
	if _, ok := inv.Attendee(msg.AccountEmail); !ok {
		return false, "You can't propose a new time from here: " + msg.AccountEmail + " isn't on this invitation's guest list."
	}
	if !msg.AccountCanSend {
		return false, "Set up sending for " + msg.AccountEmail + " in Mail settings to propose a new time."
	}
	return true, ""
}

func canDecideCounterProposal(ctx context.Context, view EmailInvitationView, inv Invitation, local *invitationCopy) (canAccept, canDecline bool) {
	if inv.Method != MethodCounter || inv.multipleOccurrences() || view.Replier == nil || !view.Trusted {
		return false, false
	}
	if view.CounterDecision != "" {
		return false, false
	}
	if local == nil || local.invited != nil || view.Saved == nil || view.Saved.Synced {
		return false, false
	}
	if !view.organizes || !view.organizerCanSend || view.organizerIdentityID == "" {
		return false, false
	}
	saved, err := SavedInvitation(local.row.Ical)
	if err != nil || !sameInvitationAddress(saved.Organizer.Address, inv.Organizer.Address) {
		return false, false
	}
	if counterIsSequenceOutdated(local.row.Ical, inv) {
		return false, false
	}
	if _, ok := saved.AttendeeForOccurrence(view.Replier.Address, inv.RecurrenceID); !ok {
		return false, false
	}
	if inv.RecurrenceID != "" {
		if !local.row.Recurring {
			return false, false
		}
		if _, err := readSeriesSelection(ctx, local.row.Ical, inv.RecurrenceID); err != nil {
			return false, false
		}
	}
	return true, true
}

func counterIsSequenceOutdated(stored string, inv Invitation) bool {
	cal, err := decodeCalendar(stored)
	if err != nil {
		return false
	}
	comp := savedComponent(cal, inv.RecurrenceID)
	if comp == nil {
		return false
	}
	savedSeq, _ := componentVersion(comp)
	return inv.Sequence < savedSeq
}

func counterProposer(inv Invitation, from string) (Party, bool, bool) {
	if len(inv.Attendees) == 1 {
		p := inv.Attendees[0]
		return p, sameInvitationAddress(from, p.Address), true
	}
	for _, p := range inv.Attendees {
		if sameInvitationAddress(from, p.Address) {
			return p, true, true
		}
	}
	return Party{}, false, false
}

func savedEventDisplay(ctx context.Context, savedRaw, recurrenceID string) (start, end string, allDay bool, summary, location string, ok bool) {
	if recurrenceID != "" {
		if sel, err := readSeriesSelection(ctx, savedRaw, recurrenceID); err == nil {
			source := sel.master
			if sel.effective != nil {
				source = *sel.effective
			}
			sum, _ := source.event.Props.Text(ical.PropSummary)
			loc, _ := source.event.Props.Text(ical.PropLocation)
			return utcInstant(sel.start.key()), utcInstant(sel.end.key()), sel.start.date, sum, loc, true
		}
	}
	payload, err := Inspect(savedRaw)
	if err != nil {
		return "", "", false, "", "", false
	}
	s := utcInstant(payload.Start)
	e := utcInstant(payload.End)
	return s, e, len(s) == len(time.DateOnly), payload.Summary, payload.Location, true
}

func counterChangedFields(ctx context.Context, inv Invitation, savedRaw string) []FieldChange {
	proposedRaw, err := occurrenceComparableRaw(inv.cal, inv.RecurrenceID)
	if err != nil {
		return []FieldChange{}
	}
	localRaw := savedRaw
	if inv.RecurrenceID != "" {
		sel, err := readSeriesSelection(ctx, savedRaw, inv.RecurrenceID)
		if err != nil {
			return []FieldChange{}
		}
		source := sel.master
		if sel.effective != nil {
			source = *sel.effective
		}
		eventRaw := source.raw
		if sel.exact == nil {
			rebased, err := rebaseComponent(source, sel.start, sel.end, sel.period)
			if err != nil {
				return []FieldChange{}
			}
			eventRaw = rebased
		}
		eventRaw = editComponent(source.event, eventRaw, clearSchedule())
		localRaw = sel.object(eventRaw)
	}
	all := ChangedFields(proposedRaw, localRaw)
	out := make([]FieldChange, 0, 3)
	for _, ch := range all {
		if ch.Field == "start" || ch.Field == "end" || ch.Field == "timezone" {
			out = append(out, ch)
		}
	}
	return out
}

func proposedFieldsFromCounter(inv Invitation) (Fields, error) {
	if inv.Event.Start == "" {
		return Fields{}, ErrInvitation
	}
	if len(inv.Event.Start) == len(time.DateOnly) {
		start := inv.Event.Start
		end := inv.Event.End
		tz := ""
		return Fields{Start: &start, End: &end, Timezone: &tz}, nil
	}
	tz := inv.Event.Details.Timezone
	if tz != "" && tz != "UTC" {
		if _, err := time.LoadLocation(tz); err != nil || tz == "Local" {
			s, err1 := time.Parse(time.RFC3339, inv.Event.Start)
			e, err2 := time.Parse(time.RFC3339, inv.Event.End)
			if err1 == nil && err2 == nil && e.After(s) {
				start := s.UTC().Format("2006-01-02T15:04:05")
				end := e.UTC().Format("2006-01-02T15:04:05")
				utc := "UTC"
				return Fields{Start: &start, End: &end, Timezone: &utc}, nil
			}
			if inv.cal != nil {
				clocks := newOccurrenceClocks(inv.cal, maxCalendarWall(inv.cal).AddDate(0, 0, 2))
				if ev := savedComponent(inv.cal, inv.RecurrenceID); ev != nil {
					if sp := ev.Props.Get(ical.PropDateTimeStart); sp != nil {
						if ps, err := clocks.parse(sp); err == nil && ps.absolute {
							clock := clocks.forProperty(sp)
							dur := clocks.duration(ical.Event{Component: ev}, ps, clock)
							pe := dur.apply(ps, clock)
							if pe.absolute && pe.at.After(ps.at) {
								start := ps.at.UTC().Format("2006-01-02T15:04:05")
								end := pe.at.UTC().Format("2006-01-02T15:04:05")
								utc := "UTC"
								return Fields{Start: &start, End: &end, Timezone: &utc}, nil
							}
						}
					}
				}
			}
			return Fields{}, errors.New("counter-proposal has an unsupported time zone")
		}
	}
	start := inv.Event.Details.WallStart
	end := inv.Event.Details.WallEnd
	if end == "" || (inv.Event.Details.EndTimezone != "" && inv.Event.Details.EndTimezone != tz) {
		if at, err := time.Parse(time.RFC3339, inv.Event.End); err == nil {
			if tz == "" || tz == "UTC" {
				end = at.UTC().Format("2006-01-02T15:04:05")
			} else if loc, err := time.LoadLocation(tz); err == nil {
				end = at.In(loc).Format("2006-01-02T15:04:05")
			}
		} else if end == "" {
			end = inv.Event.End
		}
	}
	return Fields{Start: &start, End: &end, Timezone: &tz}, nil
}

func counterStampKey(stamp time.Time, messageIDHeader string) string {
	if !stamp.IsZero() {
		return stamp.UTC().Format(time.RFC3339)
	}
	if trimmed := strings.TrimSpace(messageIDHeader); trimmed != "" {
		return "msgid:" + trimmed
	}
	return ""
}

func counterDecisionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation, proposerAddress, messageIDHeader string) (string, error) {
	row, err := q.GetCalendarCounterDecision(ctx, sqlcgen.GetCalendarCounterDecisionParams{
		WorkspaceID:     workspaceID,
		EventUid:        inv.UID,
		RecurrenceID:    inv.RecurrenceID,
		AttendeeAddress: AttendeeKey(proposerAddress),
		Stamp:           counterStampKey(inv.Stamp, messageIDHeader),
	})
	if err == nil {
		return row.Decision, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if strings.TrimSpace(messageIDHeader) == "" {
		return "", nil
	}
	byMsg, err := q.GetCalendarCounterDecisionByMessageID(ctx, sqlcgen.GetCalendarCounterDecisionByMessageIDParams{
		WorkspaceID:     workspaceID,
		MessageIDHeader: messageIDHeader,
		EventUid:        inv.UID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return byMsg.Decision, nil
}

func (s *Service) recordCounterDecisionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation, proposerAddress, messageIDHeader, decision string) error {
	return q.UpsertCalendarCounterDecision(ctx, sqlcgen.UpsertCalendarCounterDecisionParams{
		WorkspaceID:     workspaceID,
		EventUid:        inv.UID,
		RecurrenceID:    inv.RecurrenceID,
		AttendeeAddress: AttendeeKey(proposerAddress),
		Stamp:           counterStampKey(inv.Stamp, messageIDHeader),
		MessageIDHeader: messageIDHeader,
		Decision:        decision,
		Now:             db.FormatTime(s.clock.Now()),
	})
}

func autoAppliedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation, senderAddress, messageIDHeader string) (bool, error) {
	normSender := AttendeeKey(strings.TrimSpace(senderAddress))
	normMsgID := normalizeEmailMessageID(messageIDHeader)
	if normSender != "" {
		_, err := q.GetCalendarAutoAppliedInvitation(ctx, sqlcgen.GetCalendarAutoAppliedInvitationParams{
			WorkspaceID:   workspaceID,
			EventUid:      inv.UID,
			RecurrenceID:  inv.RecurrenceID,
			Method:        inv.Method,
			SenderAddress: normSender,
			Sequence:      int64(inv.Sequence),
			Stamp:         counterStampKey(inv.Stamp, normMsgID),
		})
		if err == nil {
			return true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	if normMsgID == "" || normSender == "" {
		return false, nil
	}
	_, err := q.GetCalendarAutoAppliedInvitationByMessageID(ctx, sqlcgen.GetCalendarAutoAppliedInvitationByMessageIDParams{
		WorkspaceID:     workspaceID,
		MessageIDHeader: normMsgID,
		EventUid:        inv.UID,
		RecurrenceID:    inv.RecurrenceID,
		Method:          inv.Method,
		SenderAddress:   normSender,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func (s *Service) recordAutoAppliedInvitationTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation, senderAddress, messageIDHeader string) error {
	normSender := AttendeeKey(strings.TrimSpace(senderAddress))
	normMsgID := normalizeEmailMessageID(messageIDHeader)
	return q.UpsertCalendarAutoAppliedInvitation(ctx, sqlcgen.UpsertCalendarAutoAppliedInvitationParams{
		WorkspaceID:     workspaceID,
		EventUid:        inv.UID,
		RecurrenceID:    inv.RecurrenceID,
		Method:          inv.Method,
		SenderAddress:   normSender,
		Sequence:        int64(inv.Sequence),
		Stamp:           counterStampKey(inv.Stamp, normMsgID),
		MessageIDHeader: normMsgID,
		Now:             db.FormatTime(s.clock.Now()),
	})
}

func organizerIdentityTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg EmailInvitationMessage, organizerAddress string) (identityID string, canSend bool, organizes bool, err error) {
	identities, err := q.ListMailIdentities(ctx, workspaceID)
	if err != nil {
		return "", false, false, err
	}
	type candidate struct {
		id        string
		accountID string
		onMsgAcct bool
	}
	var matches []candidate
	for _, identity := range identities {
		if sameInvitationAddress(identity.Email, organizerAddress) {
			matches = append(matches, candidate{
				id:        identity.ID,
				accountID: identity.MailAccountID,
				onMsgAcct: identity.MailAccountID == msg.AccountID,
			})
		}
	}
	if len(matches) == 0 {
		return "", false, false, nil
	}
	organizes = true
	var fallbackID string
	for _, onMsgAcct := range []bool{true, false} {
		for _, m := range matches {
			if m.onMsgAcct != onMsgAcct {
				continue
			}
			if fallbackID == "" {
				fallbackID = m.id
			}
			acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
				WorkspaceID: workspaceID,
				ID:          m.accountID,
			})
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				return "", false, organizes, err
			}
			if strings.TrimSpace(acct.SmtpHost) != "" {
				return m.id, true, true, nil
			}
		}
	}
	return fallbackID, false, organizes, nil
}

// accountSendsAsTx reports whether address is the receiving Mail Account's own
// address or one of its Sending Identities: an invitation sent from an
// identity gets its replies at that identity's address.
func accountSendsAsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg EmailInvitationMessage, address string) (bool, error) {
	if sameInvitationAddress(msg.AccountEmail, address) {
		return true, nil
	}
	identities, err := q.ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: msg.AccountID,
	})
	if err != nil {
		return false, err
	}
	for _, identity := range identities {
		if sameInvitationAddress(identity.Email, address) {
			return true, nil
		}
	}
	return false, nil
}

// invitationClashesTx lists busy timed events that overlap the invitation's
// first occurrence. All-day invitations are not checked.
func invitationClashesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv Invitation) ([]EmailInvitationClash, error) {
	clashes := []EmailInvitationClash{}
	start, err1 := time.Parse(time.RFC3339, inv.Event.Start)
	end, err2 := time.Parse(time.RFC3339, inv.Event.End)
	if err1 != nil || err2 != nil || !end.After(start) {
		return clashes, nil
	}
	window, err := NewOccurrenceWindow(start.AddDate(0, 0, -1).Format(time.DateOnly), end.AddDate(0, 0, 2).Format(time.DateOnly), "UTC")
	if err != nil {
		return clashes, nil
	}
	after := ""
	for page := 0; page < 20; page++ {
		rows, err := q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
			WorkspaceID: workspaceID, AfterID: after,
			LatestStart: window.End.AddDate(0, 0, 2).Format(time.DateOnly),
			EarliestEnd: window.Start.AddDate(0, 0, -2).Format(time.DateOnly),
			PageSize:    200,
		})
		if err != nil {
			return clashes, err
		}
		for _, row := range rows {
			after = row.ID
			if row.Uid == inv.UID {
				continue
			}
			expansion, err := ExpandOccurrences(ctx, row.Ical, window)
			if err != nil {
				if ctx.Err() != nil {
					return clashes, ctx.Err()
				}
				continue
			}
			for _, o := range expansion.Occurrences {
				if o.Availability == "free" {
					continue
				}
				oStart, err1 := time.Parse(time.RFC3339, o.Start)
				oEnd, err2 := time.Parse(time.RFC3339, o.End)
				if err1 != nil || err2 != nil || !oStart.Before(end) || !oEnd.After(start) {
					continue
				}
				clashes = append(clashes, EmailInvitationClash{Summary: o.Summary, Start: o.Start, End: o.End})
				if len(clashes) == maxInvitationClashes {
					return clashes, nil
				}
			}
		}
		if len(rows) < 200 {
			break
		}
	}
	return clashes, nil
}

type invitationCalendarPrefs struct {
	CalendarDefaultID    string `json:"calendar_default_id"`
	MailInviteCalendarID string `json:"mail_invite_calendar_id"`
}

func invitationCalendarPreferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (invitationCalendarPrefs, error) {
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return invitationCalendarPrefs{}, nil
	}
	if err != nil {
		return invitationCalendarPrefs{}, err
	}
	var prefs invitationCalendarPrefs
	_ = json.Unmarshal([]byte(row.Document), &prefs)
	return prefs, nil
}

// invitationCalendarTx is the local, writable Calendar a new invitation is
// saved in: the one asked for, or (when omitted) the Default Calendar when it
// is writable and local, falling back to the one chosen last time.
func invitationCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (sqlcgen.Calendar, error) {
	if calendarID != "" {
		if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
			return sqlcgen.Calendar{}, httpx.NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
		}
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
		if errors.Is(err, sql.ErrNoRows) {
			return cal, httpx.NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
		}
		if err != nil {
			return cal, err
		}
		if cal.ReadOnly || cal.SyncConnectionID.Valid {
			return cal, httpx.NewProblem(422, "local_calendar_required", "Save email invitations in a Calendar that isn't synced or read-only.")
		}
		return cal, nil
	}
	prefs, err := invitationCalendarPreferencesTx(ctx, q, workspaceID)
	if err != nil {
		return sqlcgen.Calendar{}, err
	}
	for _, candidate := range []string{prefs.CalendarDefaultID, prefs.MailInviteCalendarID} {
		cal, ok, err := tryInvitationCalendarTx(ctx, q, workspaceID, candidate)
		if err != nil {
			return sqlcgen.Calendar{}, err
		}
		if ok {
			return cal, nil
		}
	}
	return sqlcgen.Calendar{}, httpx.NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
}

func tryInvitationCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (sqlcgen.Calendar, bool, error) {
	if calendarID == "" {
		return sqlcgen.Calendar{}, false, nil
	}
	if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
		return sqlcgen.Calendar{}, false, nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.Calendar{}, false, nil
	}
	if err != nil {
		return sqlcgen.Calendar{}, false, err
	}
	if cal.ReadOnly || cal.SyncConnectionID.Valid {
		return sqlcgen.Calendar{}, false, nil
	}
	return cal, true, nil
}

// MailInviteEventInput describes the canonical organizer event built when a
// Mail draft with calendar_invite was queued, plus metadata for the private
// local email link.
type MailInviteEventInput struct {
	WorkspaceID     string
	UserID          string
	CalendarID      string
	RawICal         string
	MailAccountID   string
	MessageIDHeader string
	Subject         string
	Sender          string
	SentAt          string
}

// MailInviteEventResult reports whether the local Calendar event was created
// (or already existed idempotently) or skipped because no writable local
// Calendar exists in the Workspace.
type MailInviteEventResult struct {
	EventID string
	Skipped bool
}

// CreateMailInviteEvent idempotently creates the local Calendar event for a
// Mail-composer invitation after SMTP has accepted the email, suppressing
// organizer re-mailing and recording the private calendar_event_email_links
// entry. It writes under OriginUser(..., InvitationOptions{SendFrom: ""}) so
// normal organizer versioning applies (which refreshes DTSTAMP at persistence
// time while preserving the exact emailed UID, ORGANIZER, and SEQUENCE:0). If
// the target Calendar was deleted or became non-local/read-only before
// dispatch, it falls back to the Workspace's default local writable Calendar
// or first local writable Calendar; if none exist, it returns Skipped=true
// without error.
func (s *Service) CreateMailInviteEvent(ctx context.Context, in MailInviteEventInput) (MailInviteEventResult, error) {
	if strings.TrimSpace(in.WorkspaceID) == "" || strings.TrimSpace(in.UserID) == "" || strings.TrimSpace(in.RawICal) == "" {
		return MailInviteEventResult{}, errors.New("calendar: missing mail invite event input")
	}
	payload, err := Create(in.RawICal, "", Fields{}, s.clock.Now())
	if err != nil {
		return MailInviteEventResult{}, FieldsError(err)
	}
	var out MailInviteEventResult
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		existing, err := q.ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{
			WorkspaceID: in.WorkspaceID,
			Uid:         payload.UID,
		})
		if err != nil {
			return err
		}
		if len(existing) > 0 {
			if err := upsertMailInviteEmailLinkTx(ctx, q, s.clock.Now(), in, existing[0].ID); err != nil {
				return err
			}
			out = MailInviteEventResult{EventID: existing[0].ID}
			return nil
		}
		targetCal, found, err := resolveMailInviteCalendarTx(ctx, q, in.WorkspaceID, in.CalendarID)
		if err != nil {
			return err
		}
		if !found {
			out = MailInviteEventResult{Skipped: true}
			return nil
		}
		entityID, err := id.New(id.PrefixEvent)
		if err != nil {
			return err
		}
		origin := OriginUser(in.UserID, InvitationOptions{SendFrom: ""})
		row, err := s.InsertEventTx(ctx, q, origin, in.WorkspaceID, targetCal.ID, entityID, "", payload)
		if err != nil {
			return err
		}
		if err := upsertMailInviteEmailLinkTx(ctx, q, s.clock.Now(), in, row.ID); err != nil {
			return err
		}
		out = MailInviteEventResult{EventID: row.ID}
		return nil
	})
	return out, MapError(err)
}

// resolveMailInviteCalendarTx picks the target local writable Calendar,
// falling back to calendar_default_id (if local & writable) and then the first
// local writable Calendar in workspaceID.
func resolveMailInviteCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, preferredID string) (sqlcgen.Calendar, bool, error) {
	if cal, ok, err := tryInvitationCalendarTx(ctx, q, workspaceID, preferredID); err != nil || ok {
		return cal, ok, err
	}
	prefs, err := invitationCalendarPreferencesTx(ctx, q, workspaceID)
	if err != nil {
		return sqlcgen.Calendar{}, false, err
	}
	if cal, ok, err := tryInvitationCalendarTx(ctx, q, workspaceID, prefs.CalendarDefaultID); err != nil || ok {
		return cal, ok, err
	}
	afterID := ""
	for {
		rows, err := q.ListCalendars(ctx, sqlcgen.ListCalendarsParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			PageSize:    100,
		})
		if err != nil {
			return sqlcgen.Calendar{}, false, err
		}
		for _, c := range rows {
			if !c.ReadOnly && !c.SyncConnectionID.Valid {
				return c, true, nil
			}
			afterID = c.ID
		}
		if len(rows) < 100 {
			break
		}
	}
	return sqlcgen.Calendar{}, false, nil
}

func upsertMailInviteEmailLinkTx(ctx context.Context, q *sqlcgen.Queries, now time.Time, in MailInviteEventInput, eventID string) error {
	nowStr := now.UTC().Format(time.RFC3339)
	msgIDHeader := normalizeEmailMessageID(in.MessageIDHeader)
	messageID := ""
	mailAccountID := strings.TrimSpace(in.MailAccountID)
	subject := strings.TrimSpace(in.Subject)
	sender := strings.TrimSpace(in.Sender)
	sentAt := strings.TrimSpace(in.SentAt)
	if msgIDHeader != "" {
		candidates, err := q.FindCalendarLinkMailMessagesByMessageID(ctx, sqlcgen.FindCalendarLinkMailMessagesByMessageIDParams{
			WorkspaceID:     in.WorkspaceID,
			MessageIDHeader: msgIDHeader,
		})
		if err != nil {
			return err
		}
		if len(candidates) > 0 {
			best := pickBestCalendarMailCopy(candidates, mailAccountID)
			messageID = best.ID
			mailAccountID = firstNonEmptyString(best.MailAccountID, mailAccountID)
			msgIDHeader = firstNonEmptyString(normalizeEmailMessageID(best.MessageIDHeader), msgIDHeader)
			subject = firstNonEmptyString(best.Subject, subject)
			sender = firstNonEmptyString(emailSenderDisplay(best.FromName, best.FromAddress), sender)
			sentAt = firstNonEmptyString(best.SentAt, best.ReceivedAt, sentAt)
		}
	}
	return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
		EventID:         eventID,
		WorkspaceID:     in.WorkspaceID,
		MessageID:       messageID,
		MailAccountID:   mailAccountID,
		MessageIDHeader: msgIDHeader,
		Subject:         subject,
		Sender:          sender,
		SentAt:          sentAt,
		CreatedAt:       nowStr,
		UpdatedAt:       nowStr,
	})
}

// rememberInvitationTx records which Mail Account and address a local copy was
// invited as, so answering it in Calendar emails the organizer.
func (s *Service) rememberInvitationTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, msg EmailInvitationMessage, address string) error {
	refs := append([]string{}, msg.References...)
	if msg.MessageIDHeader != "" {
		refs = append(refs, msg.MessageIDHeader)
	}
	refsJSON, err := json.Marshal(refs)
	if err != nil {
		return err
	}
	return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
		EventID: row.ID, WorkspaceID: row.WorkspaceID, MailAccountID: msg.AccountID, AttendeeAddress: address,
		MessageIDHeader: msg.MessageIDHeader, ReferencesJson: string(refsJSON), Now: db.FormatTime(s.clock.Now()),
	})
}
