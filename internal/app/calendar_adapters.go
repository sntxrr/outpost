package app

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// mailInvitationAdapter bridges calendar.InvitationMailer onto mail.Service so
// internal/calendar never imports internal/mail.
type mailInvitationAdapter struct {
	mailFn func() *mail.Service
}

func (a mailInvitationAdapter) SenderTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, identityID string) (calendar.InvitationSender, error) {
	sender, err := mail.CalendarSenderTx(ctx, q, workspaceID, userID, identityID)
	if err != nil {
		switch {
		case errors.Is(err, mail.ErrUnauthenticated):
			return calendar.InvitationSender{}, authctx.ErrUnauthenticated
		case errors.Is(err, mail.ErrIdentityNotFound):
			return calendar.InvitationSender{}, calendar.ErrSenderNotFound
		case errors.Is(err, mail.ErrSMTPNotConfigured):
			return calendar.InvitationSender{}, calendar.ErrSMTPNotConfigured
		}
		return calendar.InvitationSender{}, err
	}
	replyTo := make([]calendar.Party, len(sender.ReplyTo))
	for i, addr := range sender.ReplyTo {
		replyTo[i] = calendar.Party{Name: addr.Name, Address: addr.Address}
	}
	return calendar.InvitationSender{
		IdentityID: sender.IdentityID,
		AccountID:  sender.AccountID,
		From:       calendar.Party{Name: sender.From.Name, Address: sender.From.Address},
		ReplyTo:    replyTo,
	}, nil
}

func (a mailInvitationAdapter) QueueOrganizerMessageTx(ctx context.Context, q *sqlcgen.Queries, msg calendar.OrganizerMessage) error {
	svc := (*mail.Service)(nil)
	if a.mailFn != nil {
		svc = a.mailFn()
	}
	if svc == nil {
		return calendar.ErrMailUnavailable
	}
	to := make([]mail.MailAddress, len(msg.To))
	for i, addr := range msg.To {
		to[i] = mail.MailAddress{Address: addr}
	}
	replyTo := make([]mail.MailAddress, len(msg.Sender.ReplyTo))
	for i, addr := range msg.Sender.ReplyTo {
		replyTo[i] = mail.MailAddress{Name: addr.Name, Address: addr.Address}
	}
	_, err := svc.QueueCalendarMessageTx(ctx, q, mail.CalendarMessage{
		WorkspaceID: msg.WorkspaceID,
		Sender: mail.CalendarSender{
			IdentityID: msg.Sender.IdentityID,
			AccountID:  msg.Sender.AccountID,
			From:       mail.MailAddress{Name: msg.Sender.From.Name, Address: msg.Sender.From.Address},
			ReplyTo:    replyTo,
		},
		To:             to,
		Subject:        msg.Subject,
		Intro:          msg.Intro,
		Calendar:       msg.Calendar,
		Method:         msg.Method,
		InReplyTo:      msg.InReplyTo,
		References:     msg.References,
		IdempotencyKey: msg.IdempotencyKey,
	})
	if errors.Is(err, mail.ErrInvalidCompose) {
		return calendar.InvalidRecipientError{Detail: err.Error()}
	}
	return err
}

func (a mailInvitationAdapter) QueueInvitationReplyTx(ctx context.Context, q *sqlcgen.Queries, msg calendar.InvitationReplyMessage) error {
	svc := (*mail.Service)(nil)
	if a.mailFn != nil {
		svc = a.mailFn()
	}
	if svc == nil {
		return calendar.ErrMailUnavailable
	}
	_, err := svc.QueueInvitationReplyTx(ctx, q, mail.InvitationReply{
		WorkspaceID:    msg.WorkspaceID,
		UserID:         msg.UserID,
		AccountID:      msg.AccountID,
		To:             mail.MailAddress{Name: msg.To.Name, Address: msg.To.Address},
		Status:         msg.Status,
		Summary:        msg.Summary,
		Calendar:       msg.Calendar,
		InReplyTo:      msg.InReplyTo,
		References:     msg.References,
		IdempotencyKey: msg.IdempotencyKey,
	})
	switch {
	case errors.Is(err, mail.ErrAccountNotFound):
		return calendar.ErrAccountNotFound
	case errors.Is(err, mail.ErrSMTPNotConfigured):
		return calendar.ErrSMTPNotConfigured
	case errors.Is(err, mail.ErrInvalidCompose):
		return calendar.InvalidRecipientError{Detail: err.Error()}
	}
	return err
}

// calendarInviteAdapter bridges mail.CalendarEventCreator onto calendar.Service
// using a late-bound lookup since startMail runs before startCalendar.
type calendarInviteAdapter struct {
	calendarFn func() *calendar.Service
}

func (a calendarInviteAdapter) CreateInviteEvent(ctx context.Context, in mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error) {
	var svc *calendar.Service
	if a.calendarFn != nil {
		svc = a.calendarFn()
	}
	if svc == nil {
		return mail.CreateInviteEventResult{}, errors.New("app: calendar service unavailable")
	}
	res, err := svc.CreateMailInviteEvent(ctx, calendar.MailInviteEventInput{
		WorkspaceID:     in.WorkspaceID,
		UserID:          in.UserID,
		CalendarID:      in.CalendarID,
		RawICal:         in.RawICal,
		MailAccountID:   in.MailAccountID,
		MessageIDHeader: in.MessageIDHeader,
		Subject:         in.Subject,
		Sender:          in.Sender,
		SentAt:          in.SentAt,
	})
	if err != nil {
		return mail.CreateInviteEventResult{}, err
	}
	return mail.CreateInviteEventResult{
		EventID: res.EventID,
		Skipped: res.Skipped,
	}, nil
}

func (a calendarInviteAdapter) AutoApplyEmailInvitation(ctx context.Context, workspaceID string, msg calendar.EmailInvitationMessage, inv calendar.Invitation) (bool, error) {
	var svc *calendar.Service
	if a.calendarFn != nil {
		svc = a.calendarFn()
	}
	if svc == nil {
		return false, errors.New("app: calendar service unavailable")
	}
	return svc.AutoApplyEmailInvitation(ctx, workspaceID, msg, inv)
}

// providerFeedFetcher adapts providersync.FetchFeed to calendar.FeedFetcher so
// internal/calendar never imports internal/providersync.
type providerFeedFetcher struct{}

func (providerFeedFetcher) FetchFeed(ctx context.Context, policy outbound.Policy, source *url.URL, previous calendar.FeedValidators) (calendar.Feed, error) {
	feed, err := providersync.FetchFeed(ctx, policy, source, providersync.Validators{
		URLHash:      previous.URLHash,
		ETag:         previous.ETag,
		LastModified: previous.LastModified,
	})
	if err != nil {
		return calendar.Feed{}, fmt.Errorf("%w", err)
	}
	return calendar.Feed{
		Events: feed.Events,
		Validators: calendar.FeedValidators{
			URLHash:      feed.Validators.URLHash,
			ETag:         feed.Validators.ETag,
			LastModified: feed.Validators.LastModified,
		},
		Unchanged: feed.Unchanged,
	}, nil
}

// calendarSelfAddressAdapter resolves a Workspace's known self email addresses
// (Workspace Sending Identities and synced Calendar account emails) for
// Calendar without introducing reverse imports into mail or sync packages.
type calendarSelfAddressAdapter struct{}

func (calendarSelfAddressAdapter) SelfAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]string, error) {
	identities, err := q.ListMailIdentities(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	syncedLabels, err := q.ListSyncedCalendarAccountAddresses(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	addrs := make([]string, 0, len(identities)+len(syncedLabels))
	for _, ident := range identities {
		if trimmed := strings.TrimSpace(ident.Email); trimmed != "" {
			addrs = append(addrs, trimmed)
		}
	}
	for _, label := range syncedLabels {
		if trimmed := strings.TrimSpace(label); trimmed != "" && calendar.ValidAttendee(trimmed) {
			addrs = append(addrs, trimmed)
		}
	}
	return addrs, nil
}
