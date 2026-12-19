package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Drafts and the Outbox. A draft is what the composer is writing; sending it
// turns it into an Outbox entry in one transaction (build the message, store
// the exact bytes, delete the draft, queue the send job), so a message is
// never both a draft and queued, and a crash never loses it.

var (
	// ErrDraftNotFound indicates no draft with the given ID exists in the Workspace.
	ErrDraftNotFound = errors.New("Draft not found.")
	// ErrInvalidDraft indicates draft fields that cannot be saved.
	ErrInvalidDraft = errors.New("This draft can't be saved")
	// ErrOutboxNotFound indicates no Outbox entry with the given ID exists in the Workspace.
	ErrOutboxNotFound = errors.New("Outbox message not found.")
	// ErrIfMatchRequired indicates a draft overwrite sent without If-Match.
	ErrIfMatchRequired = errors.New("Send the draft's ETag in If-Match so a newer save is never overwritten.")
)

const (
	// KindSendMessage hands one Outbox entry to SMTP and saves the Sent copy.
	KindSendMessage = "mail.send"

	maxDraftBodyBytes      = 2 << 20
	maxDraftAddresses      = maxComposeRecipients
	maxDraftAddressName    = 256
	sendJobMaxAttempts     = 8
	defaultDraftsPageLimit = 50
)

// Outbox status values.
const (
	OutboxPendingApproval = "pending_approval"
	OutboxQueued          = "queued"
	OutboxSending         = "sending"
	OutboxSent            = "sent"
	OutboxFailed          = "failed"
)

// What a failed Outbox entry says when its User was not active at send time.
// The entry stays failed after the User is reactivated: Outpost never sends
// it by itself, because mail that goes out late without the User knowing can
// do more harm than mail that was not sent.
const (
	outboxOwnerSuspendedNotSent = "Your account was suspended when this email was due, so it was not sent. "
	OutboxOwnerSuspendedError   = outboxOwnerSuspendedNotSent +
		"Use Retry to send it now, or Edit as draft to change or reschedule it."
	// Calendar wrote the message, so it cannot go back to a draft.
	outboxOwnerSuspendedCalendarError = outboxOwnerSuspendedNotSent + "Use Retry to send it now."
	// The mail server had already taken the message; only the work after
	// the send (such as the copy in Sent) was left. Retry finishes that
	// work without sending again.
	OutboxOwnerSuspendedAfterSendError = "The mail server accepted this email, so it was sent. " +
		"Your account was suspended before Outpost finished saving it, so it may be missing from Sent. " +
		"Use Retry to finish saving it, or Discard to remove this entry."
)

// ownerSuspendedError picks what a failed entry says when its User was not
// active at send time.
func ownerSuspendedError(row sqlcgen.MailOutbox) string {
	switch {
	case row.SmtpAcceptedAt != "":
		return OutboxOwnerSuspendedAfterSendError
	case IsCalendarOutboxKey(row.IdempotencyKey):
		return outboxOwnerSuspendedCalendarError
	default:
		return OutboxOwnerSuspendedError
	}
}

// Sent copy states.
const (
	SentCopyPending  = "pending"
	SentCopyAppended = "appended"
	SentCopySkipped  = "skipped"
	SentCopyFailed   = "failed"
)

// MailDraftResource is the public JSON representation of a draft.
type MailDraftResource struct {
	ID        string `json:"id" doc:"Draft identifier (drf_...)."`
	AccountID string `json:"account_id" doc:"Mail Account the draft sends from (mac_...)."`
	// IdentityID is empty when the draft sends as its account's own address.
	IdentityID string        `json:"identity_id" doc:"The Sending Identity the draft sends as (sid_...). Empty, or one removed since, sends as the account's own address."`
	To         []MailAddress `json:"to"`
	Cc         []MailAddress `json:"cc"`
	Bcc        []MailAddress `json:"bcc"`
	Subject    string        `json:"subject"`
	BodyHTML   string        `json:"body_html" doc:"The composer's HTML. It is cleaned when the message is sent."`
	QuoteHTML  string        `json:"quote_html" doc:"The quoted original of a reply or forward, sent below body_html. Empty when there is none."`
	// The message a reply or forward answers. Both are empty for a new message.
	SourceMessageID string `json:"source_message_id" doc:"The message this draft replies to or forwards (msg_...), or empty."`
	SourceKind      string `json:"source_kind" enum:",reply,reply_all,forward" doc:"reply, reply_all or forward, or empty for a new message."`
	ThreadID        string `json:"thread_id,omitempty" doc:"Conversation this draft belongs to (thr_...), or empty for a standalone draft."`
	// The files the draft sends, inline images its body shows included.
	Attachments    []MailDraftAttachment    `json:"attachments" nullable:"false" doc:"Files sent with the message, and the inline images body_html shows, in order."`
	PlainText      bool                     `json:"plain_text" doc:"The message is plain text: body_text is sent as text/plain only, and body_html is not used."`
	BodyText       string                   `json:"body_text,omitempty" doc:"The plain-text body. Set only when plain_text is true."`
	CalendarInvite *MailDraftCalendarInvite `json:"calendar_invite,omitempty" doc:"Optional meeting invitation attached to this draft."`
	FollowUp       *MailFollowUpSpec        `json:"follow_up,omitempty" doc:"Optional Follow-up Reminder armed on this draft."`
	ETag           string                   `json:"etag"`
	CreatedAt      string                   `json:"created_at"`
	UpdatedAt      string                   `json:"updated_at"`
}

// DraftParams are the fields the composer saves.
type DraftParams struct {
	AccountID string
	// IdentityID is the Sending Identity on AccountID to send as, or empty
	// for the account's own address.
	IdentityID string
	To         []MailAddress
	Cc         []MailAddress
	Bcc        []MailAddress
	Subject    string
	BodyHTML   string
	QuoteHTML  string
	// SourceMessageID and SourceKind are read when the draft is created and
	// cannot change after.
	SourceMessageID string
	SourceKind      string
	// Attachments lists the files to send, in order. nil keeps the draft's
	// files as they are; an empty list removes them all.
	Attachments *[]DraftAttachmentRef
	// PlainText nil keeps the draft's mode, or on a new draft takes the
	// account's plain-text default.
	PlainText *bool
	// BodyText is the body in plain-text mode.
	BodyText string
	// CalendarInvite is the optional meeting invite attached to this draft.
	// On UpdateDraft, leaving CalendarInviteSet false and CalendarInvite nil
	// preserves the existing calendar_invite; setting CalendarInviteSet true
	// with CalendarInvite nil removes it.
	CalendarInvite    *MailDraftCalendarInvite
	CalendarInviteSet bool
	// FollowUp is the optional Follow-up Reminder spec attached to this draft.
	// On UpdateDraft, leaving FollowUpSet false and FollowUp nil preserves the
	// existing follow_up; setting FollowUpSet true with FollowUp nil clears it.
	FollowUp    *MailFollowUpSpec
	FollowUpSet bool
}

// MailOutboxResource is the public JSON representation of an Outbox entry.
type MailOutboxResource struct {
	ID                 string   `json:"id" doc:"Outbox entry identifier (obx_...)."`
	AccountID          string   `json:"account_id"`
	DraftID            string   `json:"draft_id" doc:"The draft this message was sent from. The draft itself is gone."`
	MessageID          string   `json:"message_id" doc:"The Message-ID header, without angle brackets."`
	Subject            string   `json:"subject"`
	Snippet            string   `json:"snippet,omitempty" doc:"Short plain-text preview of the message body."`
	Recipients         []string `json:"recipients" doc:"Every address the message goes to, Bcc included."`
	// Keep the v1.0.0 OpenAPI enum values unchanged so oasdiff stays
	// backward-compatible for strict 1.x clients; MCP-staged entries also emit
	// "pending_approval" (documented below and handled by the web UI).
	Status             string   `json:"status" enum:"queued,sending,sent,failed" doc:"Outbox status (queued, sending, sent, failed, or pending_approval for MCP-staged messages awaiting browser approval)."`
	Attempts           int64    `json:"attempts"`
	LastError          string   `json:"last_error,omitempty"`
	DeliverAt          string   `json:"deliver_at"`
	Scheduled          bool     `json:"scheduled,omitempty" doc:"True while this message is waiting in Scheduled for its deliver_at time."`
	Calendar           bool     `json:"calendar,omitempty" doc:"True for a Calendar invitation, update, cancellation or reply. It has no draft, so it can't go back to one."`
	CalendarEventState string   `json:"calendar_event_state" enum:"none,pending,created,skipped" doc:"State of the local Calendar event created from a Mail-composer meeting invite."`
	SMTPAcceptedAt     string   `json:"smtp_accepted_at,omitempty" doc:"When the SMTP server accepted the message."`
	SentCopy           string   `json:"sent_copy" enum:"pending,appended,skipped,failed" doc:"Whether the copy in Sent was saved, or skipped because the provider saves it."`

	MCPSourceKind          string                 `json:"mcp_source_kind,omitempty" enum:",connection,token" doc:"When staged via MCP, whether the credential was an OAuth connection or an MCP Access Token."`
	MCPSourceID            string                 `json:"mcp_source_id,omitempty" doc:"Opaque identifier of the MCP connection or token that staged this message."`
	MCPSourceLabel         string                 `json:"mcp_source_label,omitempty" doc:"Snapshotted display name of the MCP connection or token that staged this message."`
	MCPSourceRevoked       bool                   `json:"mcp_source_revoked,omitempty" doc:"True when the MCP connection or token that staged this message has since been revoked or deleted."`
	From                   *MailAddress           `json:"from,omitempty" doc:"Resolved From address and display name for the outgoing message."`
	ReplyTo                []MailAddress          `json:"reply_to,omitempty" doc:"Reply-To addresses on the outgoing message, when set."`
	To                     []MailAddress          `json:"to,omitempty" doc:"To recipients of the outgoing message."`
	Cc                     []MailAddress          `json:"cc,omitempty" doc:"Cc recipients of the outgoing message."`
	Bcc                    []MailAddress          `json:"bcc,omitempty" doc:"Bcc recipients of the outgoing message."`
	BodyText               string                 `json:"body_text,omitempty" doc:"Plain-text body preview of the outgoing message."`
	BodyHTML               string                 `json:"body_html,omitempty" doc:"Sanitized HTML body preview of the outgoing message, when present."`
	PlainText              bool                   `json:"plain_text,omitempty" doc:"True when the outgoing message is text/plain only."`
	Attachments            []MailOutboxAttachment `json:"attachments,omitempty" doc:"Attachment metadata (filename, content type, size, inline) for the outgoing message."`
	FirstTimeRecipients    []string               `json:"first_time_recipients,omitempty" doc:"Lowercased recipient addresses not yet seen in mail_correspondents for this Workspace."`
	HasFirstTimeRecipients bool                   `json:"has_first_time_recipients,omitempty" doc:"True when one or more recipients have never been corresponded with in this Workspace."`
	FollowUp               *MailFollowUpSpec      `json:"follow_up,omitempty" doc:"Optional Follow-up Reminder armed for this outgoing message."`

	ETag      string `json:"etag"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type sendMessagePayload struct {
	OutboxID string `json:"outbox_id"`
}

func mailDraftETag(draftID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, draftID, version)
}

func draftFromRow(r sqlcgen.MailDraft) MailDraftResource {
	return MailDraftResource{
		ID:         r.ID,
		AccountID:  r.MailAccountID,
		IdentityID: r.IdentityID,
		To:         decodeAddressList(r.ToJson),
		Cc:         decodeAddressList(r.CcJson),
		Bcc:        decodeAddressList(r.BccJson),
		Subject:    r.Subject,
		BodyHTML:   r.BodyHtml,
		QuoteHTML:  r.QuoteHtml,

		SourceMessageID: r.SourceMessageID,
		SourceKind:      r.SourceKind,
		ThreadID:        r.ThreadID,
		Attachments:     []MailDraftAttachment{},
		PlainText:       r.PlainText,
		BodyText:        plainBodyText(r),
		CalendarInvite:  decodeCalendarInvite(r.CalendarInviteJson),
		FollowUp:        decodeFollowUpSpec(r.FollowUpJson),
		ETag:            mailDraftETag(r.ID, r.Version),
		CreatedAt:       r.CreatedAt,
		UpdatedAt:       r.UpdatedAt,
	}
}

// plainBodyText is a plain-text draft's body. In HTML mode body_text only
// holds text derived for the snippet and drafts sync, so it is not returned.
func plainBodyText(r sqlcgen.MailDraft) string {
	if !r.PlainText {
		return ""
	}
	return r.BodyText
}

// draftBodyText returns what a save stores as the draft's text and snippet.
func draftBodyText(plainText bool, bodyHTML, bodyText string) (text, snippet string) {
	if plainText {
		text = strings.TrimRight(strings.ReplaceAll(strings.ReplaceAll(bodyText, "\r\n", "\n"), "\r", "\n"), " \t\n")
		return text, makeSnippet(text)
	}
	return draftTextAndSnippet(bodyHTML)
}

func outboxFromRow(r sqlcgen.MailOutbox) MailOutboxResource {
	var rcpts []string
	_ = json.Unmarshal([]byte(r.RecipientsJson), &rcpts)
	if rcpts == nil {
		rcpts = []string{}
	}
	var snippet string
	if r.DraftJson != "" && r.DraftJson != "{}" {
		var saved outboxDraft
		if json.Unmarshal([]byte(r.DraftJson), &saved) == nil {
			_, snippet = draftBodyText(saved.PlainText, saved.BodyHTML, saved.BodyText)
		}
	}
	calEventState := r.CalendarEventState
	if calEventState == "" {
		calEventState = CalendarEventStateNone
	}
	return MailOutboxResource{
		ID:                 r.ID,
		AccountID:          r.MailAccountID,
		DraftID:            r.DraftID,
		MessageID:          r.MessageIDHeader,
		Subject:            r.Subject,
		Snippet:            snippet,
		Recipients:         rcpts,
		Status:             r.Status,
		Attempts:           r.Attempts,
		LastError:          r.LastError,
		DeliverAt:          r.DeliverAt,
		Scheduled:          r.Scheduled,
		Calendar:           IsCalendarOutboxKey(r.IdempotencyKey),
		CalendarEventState: calEventState,
		SMTPAcceptedAt:     r.SmtpAcceptedAt,
		SentCopy:           r.SentCopyState,
		MCPSourceKind:      r.McpSourceKind,
		MCPSourceID:        r.McpSourceID,
		MCPSourceLabel:     r.McpSourceLabel,
		FollowUp:           decodeFollowUpSpec(r.FollowUpJson),
		ETag:               mailOutboxETag(r.ID, r.Version),
		CreatedAt:          r.CreatedAt,
		UpdatedAt:          r.UpdatedAt,
	}
}

func decodeAddressList(raw string) []MailAddress {
	var out []MailAddress
	_ = json.Unmarshal([]byte(raw), &out)
	if out == nil {
		out = []MailAddress{}
	}
	return out
}

// normalizeDraft checks sizes only. A draft may hold an address the User is
// still typing; addresses are checked strictly when the draft is sent.
func normalizeDraft(in DraftParams) (DraftParams, error) {
	if !id.IsValid(id.PrefixMailAccount, in.AccountID) {
		return in, fmt.Errorf("%w: choose a Mail Account to send from", ErrInvalidDraft)
	}
	for _, list := range []*[]MailAddress{&in.To, &in.Cc, &in.Bcc} {
		if len(*list) > maxDraftAddresses {
			return in, fmt.Errorf("%w: at most %d addresses per field", ErrInvalidDraft, maxDraftAddresses)
		}
		clean := make([]MailAddress, 0, len(*list))
		for _, a := range *list {
			a.Name = cleanHeaderText(a.Name)
			a.Address = cleanHeaderText(a.Address)
			if a.Address == "" {
				continue
			}
			if len(a.Address) > maxAddressLength || len(a.Name) > maxDraftAddressName {
				return in, fmt.Errorf("%w: an address is too long", ErrInvalidDraft)
			}
			clean = append(clean, a)
		}
		*list = clean
	}
	if len(in.Subject) > maxComposeSubject {
		return in, fmt.Errorf("%w: the subject is too long", ErrInvalidDraft)
	}
	if len(in.BodyHTML)+len(in.QuoteHTML) > maxDraftBodyBytes || len(in.BodyText) > maxDraftBodyBytes {
		return in, fmt.Errorf("%w: the message is too long", ErrInvalidDraft)
	}
	if !utf8.ValidString(in.Subject) || !utf8.ValidString(in.BodyHTML) || !utf8.ValidString(in.QuoteHTML) || !utf8.ValidString(in.BodyText) {
		return in, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidDraft)
	}
	if in.SourceMessageID != "" || in.SourceKind != "" {
		if !validReplyKind(in.SourceKind) || !id.IsValid(id.PrefixMessage, in.SourceMessageID) {
			return in, fmt.Errorf("%w: the message this answers is not in this Workspace", ErrInvalidDraft)
		}
	}
	if in.Attachments != nil {
		if len(*in.Attachments) > maxDraftAttachments {
			return in, fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
		}
		for _, ref := range *in.Attachments {
			if (ref.ID == "") == (ref.SourcePartID == "") || (ref.ID != "" && !id.IsValid(id.PrefixMailAttachment, ref.ID)) {
				return in, fmt.Errorf("%w: an attachment is not on this draft", ErrInvalidDraft)
			}
		}
	}
	// The quote is shown in the composer, so it is cleaned when saved, not
	// only when sent.
	in.QuoteHTML = cleanQuoteHTML(in.QuoteHTML)
	if in.CalendarInvite != nil {
		normalizedInvite, err := normalizeCalendarInvite(in.CalendarInvite, ErrInvalidDraft, false)
		if err != nil {
			return in, err
		}
		in.CalendarInvite = normalizedInvite
	}
	if in.FollowUp != nil {
		normalizedFU, err := normalizeFollowUpSpec(in.FollowUp, ErrInvalidDraft)
		if err != nil {
			return in, err
		}
		in.FollowUp = normalizedFU
	}
	return in, nil
}

func encodeAddressList(list []MailAddress) string {
	if list == nil {
		list = []MailAddress{}
	}
	b, _ := json.Marshal(list)
	return string(b)
}

func requireAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (sqlcgen.MailAccount, error) {
	row, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrAccountNotFound
	}
	return row, err
}

func (s *Service) notifyChanges(changes []wsync.Change) {
	if s.syncSvc == nil {
		return
	}
	for _, ch := range changes {
		s.syncSvc.NotifyChange(ch)
	}
}

func (s *Service) appendDraftChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, draftID, threadID, etag string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "mail", ResourceType: "mail_draft", ResourceID: draftID, ParentID: threadID, Op: op, ETag: etag,
	})
}

func (s *Service) appendOutboxChangeTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.MailOutbox) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: row.WorkspaceID, Pillar: "mail", ResourceType: "mail_outbox", ResourceID: row.ID,
		Op: wsync.OpUpsert, ETag: mailOutboxETag(row.ID, row.Version),
	})
}

// CreateDraft saves a new draft.
func (s *Service) CreateDraft(ctx context.Context, workspaceID, userID string, in DraftParams) (MailDraftResource, error) {
	return s.createDraftWithIdempotency(ctx, workspaceID, userID, in, "", "", "")
}

func hashCreateDraftRequest(p DraftParams) (string, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func (s *Service) replayCreateDraftTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	userID string,
	cacheKey sqlcgen.GetIdempotencyKeyParams,
	requestHash, nowStr string,
) (out MailDraftResource, replayed bool, expired bool, err error) {
	existing, err := q.GetIdempotencyKey(ctx, cacheKey)
	if errors.Is(err, sql.ErrNoRows) {
		return MailDraftResource{}, false, false, nil
	}
	if err != nil {
		return MailDraftResource{}, false, false, err
	}
	if existing.ExpiresAt <= nowStr {
		return MailDraftResource{}, false, true, nil
	}
	if s.crypto == nil {
		return MailDraftResource{}, false, false, ErrIdempotencyUnavailable
	}
	storedHash := existing.RequestHash
	if envelope, sealed := strings.CutPrefix(storedHash, sealedRequestHashPrefix); sealed {
		plain, derr := s.crypto.DecryptForUser(ctx, userID, retryRecordID(cacheKey), retryRequestHashPurpose, envelope)
		if derr != nil {
			return MailDraftResource{}, false, false, ErrIdempotencyUnavailable
		}
		storedHash = string(plain)
		clear(plain)
	}
	if storedHash != requestHash {
		return MailDraftResource{}, false, false, ErrIdempotencyConflict
	}
	if len(existing.ResponseBody) == 0 {
		return MailDraftResource{}, false, false, ErrIdempotencyUnavailable
	}
	plainResp, derr := s.crypto.DecryptForUser(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, string(existing.ResponseBody))
	if derr != nil {
		return MailDraftResource{}, false, false, ErrIdempotencyUnavailable
	}
	defer clear(plainResp)
	if err := json.Unmarshal(plainResp, &out); err != nil {
		return MailDraftResource{}, false, false, ErrIdempotencyUnavailable
	}
	return out, true, false, nil
}

func (s *Service) createDraftWithIdempotency(
	ctx context.Context,
	workspaceID, userID string,
	in DraftParams,
	method, path, rawIdempotencyKey string,
) (MailDraftResource, error) {
	idemKey, validKey := parseIdempotencyKey(rawIdempotencyKey)
	if !validKey {
		return MailDraftResource{}, ErrInvalidIdempotencyKey
	}
	in, err := normalizeDraft(in)
	if err != nil {
		return MailDraftResource{}, err
	}
	var (
		requestHash string
		cacheKey    sqlcgen.GetIdempotencyKeyParams
	)
	if idemKey != "" {
		if s.crypto == nil {
			return MailDraftResource{}, ErrIdempotencyUnavailable
		}
		requestHash, err = hashCreateDraftRequest(in)
		if err != nil {
			return MailDraftResource{}, err
		}
		cacheKey = sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: workspaceID,
			Method:      method,
			Path:        path,
			Key:         idemKey,
		}
		// Check for a live replay before reading forwarded attachment bytes so
		// retries answer cleanly even if the source message or parts changed.
		rq := s.store.Queries()
		if err := s.authorizeMCPWriteTx(ctx, rq); err != nil {
			return MailDraftResource{}, err
		}
		if err := ensureActiveWorkspaceTx(ctx, rq, userID, workspaceID); err != nil {
			return MailDraftResource{}, err
		}
		if replayedDraft, replayed, _, rerr := s.replayCreateDraftTx(ctx, rq, userID, cacheKey, requestHash, db.FormatTime(s.clock.Now().UTC())); rerr != nil {
			return MailDraftResource{}, rerr
		} else if replayed {
			return replayedDraft, nil
		}
	}
	forwarded, err := s.forwardedPartsFor(ctx, workspaceID, "", in.AccountID, in.SourceMessageID, in.SourceKind, in.Attachments)
	if err != nil {
		return MailDraftResource{}, err
	}
	var (
		out      MailDraftResource
		change   wsync.Change
		recorded bool
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		if idemKey != "" {
			replayedDraft, replayed, expired, rerr := s.replayCreateDraftTx(ctx, q, userID, cacheKey, requestHash, nowStr)
			if rerr != nil {
				return rerr
			}
			if replayed {
				out = replayedDraft
				return nil
			}
			if expired {
				if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
					WorkspaceID: workspaceID, Method: method, Path: path, Key: idemKey, ExpiresAt: nowStr,
				}); err != nil {
					return err
				}
			}
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, in.AccountID)
		if err != nil {
			return err
		}
		plainText := acct.PlainTextDefault
		if in.PlainText != nil {
			plainText = *in.PlainText
		}
		identityID, err := draftIdentityTx(ctx, q, workspaceID, acct.ID, in.IdentityID)
		if err != nil {
			return err
		}
		if in.CalendarInvite != nil {
			if err := requireLocalWritableCalendarTx(ctx, q, workspaceID, in.CalendarInvite.CalendarID, ErrInvalidDraft, false); err != nil {
				return err
			}
		}
		inReplyTo, references, threadID := "", []string{}, ""
		if in.SourceMessageID != "" {
			if inReplyTo, references, err = replySourceTx(ctx, q, workspaceID, in.SourceMessageID, in.SourceKind); err != nil {
				return err
			}
			srcMsg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: in.SourceMessageID})
			if err != nil {
				return err
			}
			if srcMsg.ThreadID != "" {
				if threadID, err = resolveThreadAliasTx(ctx, q, workspaceID, srcMsg.ThreadID); err != nil {
					return err
				}
			}
			if threadID == "" && (inReplyTo != "" || len(references) > 0) {
				if _, threadID, err = resolveDraftThreadByHeadersTx(ctx, q, workspaceID, srcMsg.MailAccountID, "", inReplyTo, references); err != nil {
					return err
				}
			}
		}
		refsJSON, err := json.Marshal(references)
		if err != nil {
			return err
		}
		draftID, err := id.New(id.PrefixMailDraft)
		if err != nil {
			return err
		}
		bodyText, snippet := draftBodyText(plainText, in.BodyHTML, in.BodyText)
		row, err := q.CreateMailDraft(ctx, sqlcgen.CreateMailDraftParams{
			ID:             draftID,
			WorkspaceID:    workspaceID,
			MailAccountID:  in.AccountID,
			ToJson:         encodeAddressList(in.To),
			CcJson:         encodeAddressList(in.Cc),
			BccJson:        encodeAddressList(in.Bcc),
			Subject:        in.Subject,
			BodyHtml:       in.BodyHTML,
			BodyText:       bodyText,
			Snippet:        snippet,
			InReplyTo:      inReplyTo,
			ReferencesJson: string(refsJSON),

			SourceMessageID:    in.SourceMessageID,
			SourceKind:         in.SourceKind,
			QuoteHtml:          in.QuoteHTML,
			PlainText:          plainText,
			IdentityID:         identityID,
			ThreadID:           threadID,
			CalendarInviteJson: encodeCalendarInvite(in.CalendarInvite),
			FollowUpJson:       encodeFollowUpSpec(in.FollowUp),
			CreatedAt:          nowStr,
			UpdatedAt:          nowStr,
		})
		if err != nil {
			return err
		}
		if err := s.placeAttachmentsTx(ctx, q, workspaceID, row, acct, in.Attachments, forwarded); err != nil {
			return err
		}
		if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, row.ID); err != nil {
			return err
		}
		if err := syncThreadDraftBumpTx(ctx, q, workspaceID, row.ThreadID); err != nil {
			return err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(row)); err != nil {
			return err
		}
		change, err = s.appendDraftChangeTx(ctx, q, workspaceID, row.ID, row.ThreadID, out.ETag, wsync.OpUpsert)
		if err != nil {
			return err
		}
		recorded = true
		if idemKey != "" {
			respBytes, err := json.Marshal(out)
			if err != nil {
				return err
			}
			defer clear(respBytes)
			sealedBody, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, respBytes)
			if err != nil {
				return err
			}
			sealedHash, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryRequestHashPurpose, []byte(requestHash))
			if err != nil {
				return err
			}
			if err := q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
				WorkspaceID:         workspaceID,
				Method:              method,
				Path:                path,
				Key:                 idemKey,
				RequestHash:         sealedRequestHashPrefix + sealedHash,
				ResponseStatus:      http.StatusCreated,
				ResponseHeadersJson: "{}",
				ResponseBody:        []byte(sealedBody),
				CreatedAt:           nowStr,
				ExpiresAt:           db.FormatTime(now.Add(idempotencyTTL)),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	if recorded {
		s.notifyChanges([]wsync.Change{change})
	}
	return out, nil
}

// GetDraft returns one draft.
func (s *Service) GetDraft(ctx context.Context, workspaceID, draftID string) (MailDraftResource, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	row, err := s.store.Queries().GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
	if errors.Is(err, sql.ErrNoRows) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	if err != nil {
		return MailDraftResource{}, err
	}
	return withAttachmentsTx(ctx, s.store.Queries(), workspaceID, draftFromRow(row))
}

// ListDrafts returns the Workspace's drafts, most recently saved first.
func (s *Service) ListDrafts(ctx context.Context, workspaceID string, limit int) ([]MailDraftResource, error) {
	if limit <= 0 || limit > 200 {
		limit = defaultDraftsPageLimit
	}
	rows, err := s.store.Queries().ListMailDrafts(ctx, sqlcgen.ListMailDraftsParams{WorkspaceID: workspaceID, PageSize: int64(limit)})
	if err != nil {
		return nil, err
	}
	out := make([]MailDraftResource, len(rows))
	for i, r := range rows {
		if out[i], err = withAttachmentsTx(ctx, s.store.Queries(), workspaceID, draftFromRow(r)); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// UpdateDraft overwrites a draft. ifMatch must carry the draft's current
// ETag, so a stale tab or a slow request can never overwrite a newer save.
func (s *Service) UpdateDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch string, in DraftParams) (MailDraftResource, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	if strings.TrimSpace(ifMatch) == "" {
		return MailDraftResource{}, ErrIfMatchRequired
	}
	in, err := normalizeDraft(in)
	if err != nil {
		return MailDraftResource{}, err
	}
	forwarded, err := s.forwardedPartsFor(ctx, workspaceID, draftID, in.AccountID, "", "", in.Attachments)
	if err != nil {
		return MailDraftResource{}, err
	}
	var (
		out    MailDraftResource
		change wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		currentETag := mailDraftETag(current.ID, current.Version)
		if !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, in.AccountID)
		if err != nil {
			return err
		}
		plainText := current.PlainText
		if in.PlainText != nil {
			plainText = *in.PlainText
		}
		identityID, err := draftIdentityTx(ctx, q, workspaceID, acct.ID, in.IdentityID)
		if err != nil {
			return err
		}
		calendarInviteJSON := current.CalendarInviteJson
		if in.CalendarInviteSet || in.CalendarInvite != nil {
			if in.CalendarInvite != nil {
				if err := requireLocalWritableCalendarTx(ctx, q, workspaceID, in.CalendarInvite.CalendarID, ErrInvalidDraft, false); err != nil {
					return err
				}
			}
			calendarInviteJSON = encodeCalendarInvite(in.CalendarInvite)
		}
		followUpJSON := current.FollowUpJson
		if in.FollowUpSet || in.FollowUp != nil {
			followUpJSON = encodeFollowUpSpec(in.FollowUp)
		}
		if in.AccountID != current.MailAccountID {
			// A copy may have been uploaded to the old account's Drafts without
			// being recorded. The sync job now works on the new account and
			// would never look for it there, so queue its removal here.
			if stale := current.PendingSyncMessageID; stale != "" && stale != current.RemoteMessageID {
				if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, current.MailAccountID); err != nil {
					return err
				} else if ok {
					if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.MailAccountID, df.ImapName, 0, 0, stale); err != nil {
						return err
					}
					if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.MailAccountID); err != nil {
						return err
					}
				}
			}
		}
		bodyText, snippet := draftBodyText(plainText, in.BodyHTML, in.BodyText)
		row, err := q.UpdateMailDraft(ctx, sqlcgen.UpdateMailDraftParams{
			MailAccountID:      in.AccountID,
			ToJson:             encodeAddressList(in.To),
			CcJson:             encodeAddressList(in.Cc),
			BccJson:            encodeAddressList(in.Bcc),
			Subject:            in.Subject,
			BodyHtml:           in.BodyHTML,
			BodyText:           bodyText,
			Snippet:            snippet,
			QuoteHtml:          in.QuoteHTML,
			PlainText:          plainText,
			IdentityID:         identityID,
			CalendarInviteJson: calendarInviteJSON,
			FollowUpJson:       followUpJSON,
			UpdatedAt:          db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:        workspaceID,
			ID:                 draftID,
			Version:            current.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if err != nil {
			return err
		}
		if err := s.placeAttachmentsTx(ctx, q, workspaceID, row, acct, in.Attachments, forwarded); err != nil {
			return err
		}
		if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, row.ID); err != nil {
			return err
		}
		if err := syncThreadDraftBumpTx(ctx, q, workspaceID, row.ThreadID); err != nil {
			return err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(row)); err != nil {
			return err
		}
		change, err = s.appendDraftChangeTx(ctx, q, workspaceID, row.ID, row.ThreadID, out.ETag, wsync.OpUpsert)
		return err
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	return out, nil
}

// DiscardDraftsParams names the local drafts and/or synced remote drafts to
// discard in one request, or all=true to discard every draft in the Workspace
// (optionally scoped to AccountID).
type DiscardDraftsParams struct {
	DraftIDs   []string
	MessageIDs []string
	All        bool
	AccountID  string
}

// DiscardMailDraftsResult reports which local drafts and remote draft messages
// were discarded.
type DiscardMailDraftsResult struct {
	DraftIDs     []string `json:"draft_ids" doc:"Outpost drafts (drf_...) discarded."`
	MessageIDs   []string `json:"message_ids" doc:"Synced remote draft messages (msg_...) discarded."`
	DeletedCount int64    `json:"deleted_count" doc:"Total number of drafts discarded."`
}

// discardLocalDraftTx deletes one Outpost-owned draft row, cancels any queued
// draft-sync job, queues remote IMAP cleanup for any synced or in-flight copy,
// removes any stale cached mail_messages copy, and records the sync deletion.
func (s *Service) discardLocalDraftTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, current sqlcgen.MailDraft) (wsync.Change, error) {
	if _, err := q.DeleteMailDraft(ctx, sqlcgen.DeleteMailDraftParams{WorkspaceID: workspaceID, ID: current.ID}); err != nil {
		return wsync.Change{}, err
	}
	if s.jobs != nil {
		if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, draftSyncDedupeKey(current.ID)); err != nil {
			return wsync.Change{}, err
		}
	}
	if current.RemoteAccountID != "" && (current.RemoteUid > 0 || current.RemoteMessageID != "") {
		if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.RemoteAccountID, current.RemoteFolderName, current.RemoteUidvalidity, current.RemoteUid, current.RemoteMessageID); err != nil {
			return wsync.Change{}, err
		}
		if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.RemoteAccountID); err != nil {
			return wsync.Change{}, err
		}
		if err := q.DeleteCachedDraftMessage(ctx, sqlcgen.DeleteCachedDraftMessageParams{
			WorkspaceID:     workspaceID,
			MailAccountID:   current.RemoteAccountID,
			FolderName:      current.RemoteFolderName,
			Uidvalidity:     current.RemoteUidvalidity,
			Uid:             current.RemoteUid,
			MessageIDHeader: current.RemoteMessageID,
		}); err != nil {
			return wsync.Change{}, err
		}
	}
	if current.PendingSyncMessageID != "" {
		if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, current.MailAccountID); err != nil {
			return wsync.Change{}, err
		} else if ok {
			if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.MailAccountID, df.ImapName, 0, 0, current.PendingSyncMessageID); err != nil {
				return wsync.Change{}, err
			}
			if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.MailAccountID); err != nil {
				return wsync.Change{}, err
			}
			if err := q.DeleteCachedDraftMessage(ctx, sqlcgen.DeleteCachedDraftMessageParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   current.MailAccountID,
				FolderName:      df.ImapName,
				Uidvalidity:     0,
				Uid:             0,
				MessageIDHeader: current.PendingSyncMessageID,
			}); err != nil {
				return wsync.Change{}, err
			}
		}
	}
	if err := syncThreadDraftBumpTx(ctx, q, workspaceID, current.ThreadID); err != nil {
		return wsync.Change{}, err
	}
	return s.appendDraftChangeTx(ctx, q, workspaceID, current.ID, current.ThreadID, "", wsync.OpDelete)
}

// discardRemoteDraftMessageTx removes one unowned remote synced draft message
// (msg_... in a RoleDrafts folder) locally and queues permanent IMAP expunge
// via mail_draft_remote_deletes (or forgets it locally for POP3 accounts). It
// never parses MIME or opens the draft, so drafts with attachments discard
// cleanly too.
func (s *Service) discardRemoteDraftMessageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	msg sqlcgen.MailMessage,
	folder sqlcgen.MailFolder,
	acct sqlcgen.MailAccount,
) (wsync.Change, error) {
	if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{
		WorkspaceID: workspaceID,
		ID:          msg.ID,
	}); err != nil {
		return wsync.Change{}, err
	}
	if isLocalAccount(acct.Protocol) {
		if err := s.forgetLocalMessagesTx(ctx, q, workspaceID, acct, []sqlcgen.MailMessage{msg}); err != nil {
			return wsync.Change{}, err
		}
	} else {
		if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, msg.MailAccountID, folder.ImapName, msg.Uidvalidity, msg.Uid, msg.MessageIDHeader); err != nil {
			return wsync.Change{}, err
		}
		if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, msg.MailAccountID); err != nil {
			return wsync.Change{}, err
		}
	}
	if err := syncThreadDraftBumpTx(ctx, q, workspaceID, msg.ThreadID); err != nil {
		return wsync.Change{}, err
	}
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "mail",
		ResourceType: "mail_message",
		ResourceID:   msg.ID,
		ParentID:     folder.ID,
		Op:           wsync.OpDelete,
	})
}

func dedupeStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

// DeleteDraft discards a draft. When ifMatch is set it must match.
func (s *Service) DeleteDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch string) error {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return ErrDraftNotFound
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		if currentETag := mailDraftETag(current.ID, current.Version); strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		change, err = s.discardLocalDraftTx(ctx, q, workspaceID, current)
		return err
	})
	if err != nil {
		return err
	}
	s.notifyChanges([]wsync.Change{change})
	return nil
}

// DiscardDrafts discards one or more Outpost-owned drafts (drf_...) and/or
// unowned remote synced drafts (msg_... in a RoleDrafts folder) atomically, or
// every draft in the Workspace / Account when p.All is true.
//
// Strict 404 isolation: if any explicitly named draft_id or message_id does not
// exist in workspaceID, or any message_id is not an unowned message in a
// RoleDrafts folder, the entire transaction fails with 404 and zero partial
// discards.
func (s *Service) DiscardDrafts(ctx context.Context, workspaceID, userID string, p DiscardDraftsParams) (DiscardMailDraftsResult, error) {
	accountID := strings.TrimSpace(p.AccountID)
	if p.All {
		if len(p.DraftIDs) > 0 || len(p.MessageIDs) > 0 {
			return DiscardMailDraftsResult{}, fmt.Errorf("%w: cannot combine all with draft_ids or message_ids", ErrInvalidDraft)
		}
		if accountID != "" && !id.IsValid(id.PrefixMailAccount, accountID) {
			return DiscardMailDraftsResult{}, ErrAccountNotFound
		}
	} else {
		if len(p.DraftIDs) == 0 && len(p.MessageIDs) == 0 {
			return DiscardMailDraftsResult{}, fmt.Errorf("%w: name at least one draft to discard", ErrInvalidDraft)
		}
		if accountID != "" {
			return DiscardMailDraftsResult{}, fmt.Errorf("%w: account_id is only allowed when all is true", ErrInvalidDraft)
		}
	}

	reqDraftIDs := dedupeStrings(p.DraftIDs)
	reqMessageIDs := dedupeStrings(p.MessageIDs)
	for _, did := range reqDraftIDs {
		if !id.IsValid(id.PrefixMailDraft, did) {
			return DiscardMailDraftsResult{}, ErrDraftNotFound
		}
	}
	for _, mid := range reqMessageIDs {
		if !id.IsValid(id.PrefixMessage, mid) {
			return DiscardMailDraftsResult{}, ErrMessageNotFound
		}
	}

	var (
		out     = DiscardMailDraftsResult{DraftIDs: []string{}, MessageIDs: []string{}}
		touched = map[string]map[string]bool{}
		changes []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		out = DiscardMailDraftsResult{DraftIDs: []string{}, MessageIDs: []string{}}
		touched = map[string]map[string]bool{}
		changes = nil
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}

		type remoteDraftTarget struct {
			msg    sqlcgen.MailMessage
			folder sqlcgen.MailFolder
			acct   sqlcgen.MailAccount
		}
		var (
			localDrafts  []sqlcgen.MailDraft
			remoteDrafts []remoteDraftTarget
		)
		foldersByID := map[string]sqlcgen.MailFolder{}
		acctsByID := map[string]sqlcgen.MailAccount{}
		loadAccount := func(acctID string) (sqlcgen.MailAccount, error) {
			if acct, ok := acctsByID[acctID]; ok {
				return acct, nil
			}
			acct, err := requireAccountTx(ctx, q, workspaceID, acctID)
			if err != nil {
				return sqlcgen.MailAccount{}, err
			}
			acctsByID[acctID] = acct
			return acct, nil
		}

		if p.All {
			if accountID != "" {
				if _, err := loadAccount(accountID); err != nil {
					return err
				}
			}
			allDrafts, err := q.ListMailDrafts(ctx, sqlcgen.ListMailDraftsParams{
				WorkspaceID: workspaceID,
				PageSize:    -1,
			})
			if err != nil {
				return err
			}
			for _, d := range allDrafts {
				if accountID == "" || d.MailAccountID == accountID {
					localDrafts = append(localDrafts, d)
				}
			}
			folders, err := q.ListMailFolders(ctx, sqlcgen.ListMailFoldersParams{
				WorkspaceID: workspaceID,
				AccountID:   accountID,
			})
			if err != nil {
				return err
			}
			for _, f := range folders {
				if f.Role != RoleDrafts {
					continue
				}
				acct, err := loadAccount(f.MailAccountID)
				if err != nil {
					return err
				}
				msgs, err := q.ListMailMessagesInFolderForEmpty(ctx, sqlcgen.ListMailMessagesInFolderForEmptyParams{
					WorkspaceID: workspaceID,
					FolderID:    f.ID,
				})
				if err != nil {
					return err
				}
				for _, m := range msgs {
					owned, err := q.DraftsFolderMessageOwned(ctx, sqlcgen.DraftsFolderMessageOwnedParams{
						WorkspaceID:     workspaceID,
						FolderID:        f.ID,
						Uidvalidity:     m.Uidvalidity,
						Uid:             m.Uid,
						MessageIDHeader: m.MessageIDHeader,
					})
					if err != nil {
						return err
					}
					if owned {
						continue
					}
					if m.Uidvalidity == 0 {
						return ErrFolderMessagesMoving
					}
					remoteDrafts = append(remoteDrafts, remoteDraftTarget{msg: m, folder: f, acct: acct})
				}
			}
		} else {
			// Phase 1: Validate every target before discarding anything so any
			// missing/foreign/non-Drafts ID fails the whole batch with 404.
			localDrafts = make([]sqlcgen.MailDraft, 0, len(reqDraftIDs))
			for _, did := range reqDraftIDs {
				d, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: did})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrDraftNotFound
				}
				if err != nil {
					return err
				}
				localDrafts = append(localDrafts, d)
			}
			remoteDrafts = make([]remoteDraftTarget, 0, len(reqMessageIDs))
			for _, mid := range reqMessageIDs {
				msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: mid})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrMessageNotFound
				}
				if err != nil {
					return err
				}
				folder, ok := foldersByID[msg.FolderID]
				if !ok {
					folder, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: msg.FolderID})
					if errors.Is(err, sql.ErrNoRows) {
						return ErrMessageNotFound
					}
					if err != nil {
						return err
					}
					foldersByID[msg.FolderID] = folder
				}
				if folder.Role != RoleDrafts {
					return ErrMessageNotFound
				}
				owned, err := q.DraftsFolderMessageOwned(ctx, sqlcgen.DraftsFolderMessageOwnedParams{
					WorkspaceID:     workspaceID,
					FolderID:        folder.ID,
					Uidvalidity:     msg.Uidvalidity,
					Uid:             msg.Uid,
					MessageIDHeader: msg.MessageIDHeader,
				})
				if err != nil {
					return err
				}
				if owned {
					return ErrMessageNotFound
				}
				if msg.Uidvalidity == 0 {
					return ErrMessageMoving
				}
				acct, err := loadAccount(msg.MailAccountID)
				if err != nil {
					return err
				}
				remoteDrafts = append(remoteDrafts, remoteDraftTarget{msg: msg, folder: folder, acct: acct})
			}
		}

		// Phase 2: Discard all validated local drafts and remote draft messages.
		markTouched := func(acctID, folderID string) {
			if touched[acctID] == nil {
				touched[acctID] = map[string]bool{}
			}
			touched[acctID][folderID] = true
		}
		for _, d := range localDrafts {
			ch, err := s.discardLocalDraftTx(ctx, q, workspaceID, d)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out.DraftIDs = append(out.DraftIDs, d.ID)
			if d.RemoteAccountID != "" {
				if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, d.RemoteAccountID); err != nil {
					return err
				} else if ok {
					markTouched(d.RemoteAccountID, df.ID)
				}
			}
			if d.PendingSyncMessageID != "" {
				if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, d.MailAccountID); err != nil {
					return err
				} else if ok {
					markTouched(d.MailAccountID, df.ID)
				}
			}
		}
		for _, rt := range remoteDrafts {
			ch, err := s.discardRemoteDraftMessageTx(ctx, q, workspaceID, rt.msg, rt.folder, rt.acct)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out.MessageIDs = append(out.MessageIDs, rt.msg.ID)
			markTouched(rt.msg.MailAccountID, rt.folder.ID)
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		for acctID, fids := range touched {
			for fid := range fids {
				if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
					UpdatedAt:   nowStr,
					WorkspaceID: workspaceID,
					ID:          fid,
				}); err != nil {
					return err
				}
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acctID, fid, wsync.OpUpsert)
				if err != nil {
					return err
				}
				changes = append(changes, ch)
			}
		}
		out.DeletedCount = int64(len(out.DraftIDs) + len(out.MessageIDs))
		return nil
	})
	if err != nil {
		return DiscardMailDraftsResult{}, err
	}
	if len(touched) > 0 {
		s.publishTouchedCounts(ctx, workspaceID, touched)
	}
	s.notifyChanges(changes)
	return out, nil
}

// SendDraftOptions configures optional delivery time and Follow-up Reminder
// overrides when sending a draft.
type SendDraftOptions struct {
	ScheduleAt  *time.Time
	FollowUp    *MailFollowUpSpec
	FollowUpSet bool
}

// SendDraft turns a draft into an Outbox entry and queues it for SMTP using
// the User's Undo Send delay.
func (s *Service) SendDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey string) (out MailOutboxResource, created bool, err error) {
	return s.SendDraftWithOptions(ctx, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey, SendDraftOptions{})
}

// SendDraftAt turns a draft into an Outbox entry and queues it for SMTP. When
// scheduleAt is non-nil, it must be in the future: the entry is marked
// scheduled and queued for that exact time instead of the Undo Send delay.
func (s *Service) SendDraftAt(ctx context.Context, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey string, scheduleAt *time.Time) (out MailOutboxResource, created bool, err error) {
	return s.SendDraftWithOptions(ctx, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey, SendDraftOptions{ScheduleAt: scheduleAt})
}

// SendDraftWithOptions turns a draft into an Outbox entry and queues it for SMTP.
//
// A retried request never sends twice: the same Idempotency-Key returns the
// entry it made (and reusing the key for another draft is refused), and a
// retry without a key finds the entry its draft became. ifMatch, when set,
// must match the draft, so what is sent is what the User last saw saved.
// created is false when an existing entry is returned.
func (s *Service) SendDraftWithOptions(ctx context.Context, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey string, opts SendDraftOptions) (out MailOutboxResource, created bool, err error) {
	scheduleAt := opts.ScheduleAt
	var overrideFollowUp *MailFollowUpSpec
	if opts.FollowUpSet || opts.FollowUp != nil {
		overrideFollowUp, err = normalizeFollowUpSpec(opts.FollowUp, ErrInvalidCompose)
		if err != nil {
			return MailOutboxResource{}, false, err
		}
	}
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailOutboxResource{}, false, ErrDraftNotFound
	}
	idemKey, validKey := parseIdempotencyKey(rawIdempotencyKey)
	if !validKey {
		return MailOutboxResource{}, false, ErrInvalidIdempotencyKey
	}
	if s.jobs == nil {
		return MailOutboxResource{}, false, errors.New("mail: job manager unavailable")
	}
	var changes []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		user, err := q.GetUserWithWorkspaceByID(ctx, userID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != workspaceID)) {
			return ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if idemKey != "" {
			existing, err := q.GetMailOutboxByIdempotencyKey(ctx, sqlcgen.GetMailOutboxByIdempotencyKeyParams{WorkspaceID: workspaceID, IdempotencyKey: idemKey})
			if err == nil {
				if existing.DraftID != draftID {
					return ErrIdempotencyConflict
				}
				out = outboxFromRow(existing)
				return nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		now := s.clock.Now().UTC()
		draft, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			// The draft is gone. If it was sent, this is a retry: return that entry.
			existing, oerr := q.GetLatestMailOutboxForDraft(ctx, sqlcgen.GetLatestMailOutboxForDraftParams{WorkspaceID: workspaceID, DraftID: draftID})
			if oerr == nil && idemKey == "" {
				out = outboxFromRow(existing)
				return nil
			}
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		scheduled := false
		var deliverAt time.Time
		if scheduleAt != nil {
			if scheduleAt.IsZero() || !scheduleAt.After(now) {
				return ErrScheduleTimePassed
			}
			scheduled = true
			deliverAt = scheduleAt.UTC()
		}
		draftRes := draftFromRow(draft)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, draftRes.ETag) {
			return &VersionConflictError{CurrentETag: draftRes.ETag}
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, draft.MailAccountID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(acct.SmtpHost) == "" {
			return ErrSMTPNotConfigured
		}

		if !scheduled {
			// The message waits out the User's Undo delay before the job runs.
			delay, err := undoSendDelayTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			deliverAt = now.Add(delay)
		}
		msgDate := now
		if scheduled {
			msgDate = deliverAt
		}
		effectiveFollowUp := draftRes.FollowUp
		if opts.FollowUpSet || opts.FollowUp != nil {
			effectiveFollowUp = overrideFollowUp
		}
		if err := validateFollowUpForDelivery(effectiveFollowUp, deliverAt, now, scheduled); err != nil {
			return err
		}
		draftRes.FollowUp = effectiveFollowUp
		followUpJSON := encodeFollowUpSpec(effectiveFollowUp)
		var refs []string
		_ = json.Unmarshal([]byte(draft.ReferencesJson), &refs)
		if draftRes, err = withAttachmentsTx(ctx, q, workspaceID, draftRes); err != nil {
			return err
		}
		identity, err := sendingIdentityTx(ctx, q, workspaceID, acct.ID, draft.IdentityID)
		if err != nil {
			return err
		}
		if draft.IdentityID != "" && identity.ID != draft.IdentityID {
			return ErrIdentityRemoved
		}
		from, replyTo := senderFor(identity, user.DisplayName)
		calendarEventState := CalendarEventStateNone
		calendarEventICal := ""
		var calendarIMIP []byte
		var calendarMethod string
		if draftRes.CalendarInvite != nil {
			if err := requireLocalWritableCalendarTx(ctx, q, workspaceID, draftRes.CalendarInvite.CalendarID, ErrInvalidCompose, true); err != nil {
				return err
			}
			defaultTZ := ""
			if !draftRes.CalendarInvite.AllDay && strings.TrimSpace(draftRes.CalendarInvite.Timezone) == "" {
				defaultTZ, err = workspaceCalendarTimezoneTx(ctx, q, workspaceID)
				if err != nil {
					return err
				}
			}
			canonicalICal, imipBytes, err := buildDraftCalendarInvite(draft, draftRes, from, defaultTZ, now)
			if err != nil {
				return err
			}
			calendarEventState = CalendarEventStatePending
			calendarEventICal = canonicalICal
			calendarIMIP = imipBytes
			calendarMethod = "REQUEST"
		}
		combinedHTML := draft.BodyHtml + draft.QuoteHtml
		deferAssembly := draftHasResizedInlineImages(draft.PlainText, combinedHTML, draftRes.Attachments)
		var (
			builtRaw        []byte
			builtMessageID  string
			builtRecipients []string
		)
		if deferAssembly {
			// Validate headers, recipients, threading, and the 2x draft upload
			// cap synchronously without reading or downscaling image bytes on
			// the HTTP request; mail.send performs 2x HiDPI downscaling and
			// exact smtp_max_message_bytes enforcement in the background.
			v, err := validateOutgoingMessage(OutgoingMessage{
				From:           from,
				ReplyTo:        replyTo,
				To:             draftRes.To,
				Cc:             draftRes.Cc,
				Bcc:            draftRes.Bcc,
				Subject:        draft.Subject,
				HTML:           combinedHTML,
				PlainText:      draft.PlainText,
				Text:           draftSendText(draft),
				Date:           msgDate,
				InReplyTo:      draft.InReplyTo,
				References:     refs,
				Calendar:       calendarIMIP,
				CalendarMethod: calendarMethod,
			})
			if err != nil {
				return err
			}
			bodyBytes := int64(len(draft.BodyText))
			if !draft.PlainText {
				bodyBytes += int64(len(draft.BodyHtml) + len(draft.QuoteHtml))
			}
			regularEncoded := bodyBytes
			var inlineRaw int64
			for _, a := range draftRes.Attachments {
				if a.Inline {
					inlineRaw += a.SizeBytes
				} else {
					regularEncoded += encodedAttachmentSize(a.SizeBytes)
				}
			}
			msgLimit := s.messageLimit(acct.SmtpMaxMessageBytes)
			if regularEncoded > msgLimit || regularEncoded+inlineRaw > s.inlineDraftUploadLimit(acct.SmtpMaxMessageBytes) {
				return ErrMessageTooLarge
			}
			builtRaw = []byte{}
			builtMessageID = v.messageID
			builtRecipients = v.recipients
		} else {
			files, inline, err := outgoingPartsTx(ctx, q, workspaceID, draft.ID)
			if err != nil {
				return err
			}
			built, err := BuildMessage(OutgoingMessage{
				From:           from,
				ReplyTo:        replyTo,
				To:             draftRes.To,
				Cc:             draftRes.Cc,
				Bcc:            draftRes.Bcc,
				Subject:        draft.Subject,
				HTML:           combinedHTML,
				PlainText:      draft.PlainText,
				Text:           draftSendText(draft),
				Attachments:    files,
				Inline:         inline,
				Date:           msgDate,
				InReplyTo:      draft.InReplyTo,
				References:     refs,
				Calendar:       calendarIMIP,
				CalendarMethod: calendarMethod,
			})
			if err != nil {
				return err
			}
			if int64(len(built.Raw)) > s.messageLimit(acct.SmtpMaxMessageBytes) {
				return ErrMessageTooLarge
			}
			builtRaw = built.Raw
			builtMessageID = built.MessageID
			builtRecipients = built.Recipients
		}
		outboxID, err := id.New(id.PrefixMailOutbox)
		if err != nil {
			return err
		}
		rcptJSON, err := json.Marshal(builtRecipients)
		if err != nil {
			return err
		}
		draftJSON, err := json.Marshal(outboxDraft{
			MailDraftResource: draftRes,
			From:              &from,
			ReplyTo:           replyTo,
			InReplyTo:         draft.InReplyTo,
			References:        refs,
			DraftVersion:      draft.Version,
			SyncedVersion:     draft.SyncedVersion,
		})
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(now)
		row, err := q.CreateMailOutbox(ctx, sqlcgen.CreateMailOutboxParams{
			ID:                          outboxID,
			WorkspaceID:                 workspaceID,
			MailAccountID:               acct.ID,
			DraftID:                     draft.ID,
			IdempotencyKey:              idemKey,
			MessageIDHeader:             builtMessageID,
			Subject:                     cleanHeaderText(draft.Subject),
			EnvelopeFrom:                identity.Email,
			RecipientsJson:              string(rcptJSON),
			RawMessage:                  builtRaw,
			DraftJson:                   string(draftJSON),
			RemoteDraftAccountID:        draft.RemoteAccountID,
			RemoteDraftFolder:           draft.RemoteFolderName,
			RemoteDraftUidvalidity:      draft.RemoteUidvalidity,
			RemoteDraftUid:              draft.RemoteUid,
			RemoteDraftMessageID:        draft.RemoteMessageID,
			RemoteDraftPendingMessageID: draft.PendingSyncMessageID,
			DeliverAt:                   db.FormatTime(deliverAt),
			Scheduled:                   scheduled,
			CalendarEventState:          calendarEventState,
			CalendarEventIcal:           calendarEventICal,
			FollowUpJson:                followUpJSON,
			CreatedAt:                   nowStr,
			UpdatedAt:                   nowStr,
		})
		if err != nil {
			return err
		}
		// Uploads no save listed are not sent and can't come back with Undo.
		if err := q.DeleteStagedMailDraftAttachments(ctx, sqlcgen.DeleteStagedMailDraftAttachmentsParams{WorkspaceID: workspaceID, DraftID: draft.ID}); err != nil {
			return err
		}
		if _, err := q.DeleteMailDraft(ctx, sqlcgen.DeleteMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID}); err != nil {
			return err
		}
		if err := syncThreadDraftBumpTx(ctx, q, workspaceID, draft.ThreadID); err != nil {
			return err
		}
		if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, draftSyncDedupeKey(draft.ID)); err != nil {
			return err
		}
		payload, err := json.Marshal(sendMessagePayload{OutboxID: row.ID})
		if err != nil {
			return err
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        KindSendMessage,
			DedupeKey:   sendJobDedupeKey(row.ID),
			Payload:     payload,
			MaxAttempts: sendJobMaxAttempts,
			RunAt:       deliverAt,
		}); err != nil {
			return err
		}
		draftChange, err := s.appendDraftChangeTx(ctx, q, workspaceID, draft.ID, draft.ThreadID, "", wsync.OpDelete)
		if err != nil {
			return err
		}
		outboxChange, err := s.appendOutboxChangeTx(ctx, q, row)
		if err != nil {
			return err
		}
		changes = []wsync.Change{draftChange, outboxChange}
		out = outboxFromRow(row)
		created = true
		return nil
	})
	if err != nil {
		return MailOutboxResource{}, false, err
	}
	s.notifyChanges(changes)
	return out, created, nil
}

// GetOutbox returns one Outbox entry, enriched with preview metadata and
// first-time-recipient warnings.
func (s *Service) GetOutbox(ctx context.Context, workspaceID, outboxID string) (MailOutboxResource, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	var out MailOutboxResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: outboxID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOutboxNotFound
		}
		if err != nil {
			return err
		}
		out = outboxFromRow(row)
		populateOutboxPreview(row, &out)
		return s.enrichOutboxResourcesTx(ctx, q, workspaceID, []MailOutboxResource{out}, &out)
	})
	if err != nil {
		return MailOutboxResource{}, err
	}
	return out, nil
}

// ListOutbox returns the Workspace's Outbox entries, newest first, enriched
// with preview metadata and first-time-recipient warnings.
func (s *Service) ListOutbox(ctx context.Context, workspaceID string, limit int) ([]MailOutboxResource, error) {
	if limit <= 0 || limit > 200 {
		limit = defaultDraftsPageLimit
	}
	var out []MailOutboxResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListMailOutbox(ctx, sqlcgen.ListMailOutboxParams{WorkspaceID: workspaceID, PageSize: int64(limit)})
		if err != nil {
			return err
		}
		out = make([]MailOutboxResource, len(rows))
		for i, r := range rows {
			out[i] = outboxFromRow(r)
			populateOutboxPreview(r, &out[i])
		}
		return s.enrichOutboxResourcesTx(ctx, q, workspaceID, out, nil)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// draftHasResizedInlineImages reports whether a draft references at least one
// non-GIF, non-animated inline image with an explicit resized display width
// (and no Original reference for that same image), so SendDraftAt defers
// downscaling and MIME assembly to mail.send.
func draftHasResizedInlineImages(plainText bool, html string, atts []MailDraftAttachment) bool {
	if plainText || len(atts) == 0 {
		return false
	}
	allowed := map[string]bool{}
	for _, a := range atts {
		if a.Inline && a.ContentURL != "" {
			allowed[a.ContentURL] = true
		}
	}
	if len(allowed) == 0 {
		return false
	}
	targets := inlineImageWidthTargets(html, allowed)
	for _, a := range atts {
		if !a.Inline || a.Animated || a.ContentType == "image/gif" {
			continue
		}
		if targets[a.ContentURL] > 0 {
			return true
		}
	}
	return false
}
