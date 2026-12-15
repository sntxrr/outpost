package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// MCPSourceKindConnection identifies an Outbox entry staged by an OAuth MCP Connection.
	MCPSourceKindConnection = "connection"
	// MCPSourceKindToken identifies an Outbox entry staged by an MCP Access Token.
	MCPSourceKindToken = "token"

	// MaxPendingApprovalOutboxPerWorkspace caps unapproved MCP-staged emails per Workspace.
	MaxPendingApprovalOutboxPerWorkspace = 25

	mcpOutboxKeyPrefix      = "mcp:"
	maxMCPIdempotencyKeyLen = 256
	maxMCPSourceIDLen       = 128
	maxMCPSourceLabelLen    = 256
)

// Audit action codes for MCP-staged Mail Outbox lifecycle transitions.
// Metadata for every action uses opaque IDs only (never user-typed labels,
// email subjects, bodies, or recipient addresses).
const (
	AuditActionMCPOutboxQueued    = "mcp.outbox_queued"
	AuditActionMCPOutboxApproved  = "mcp.outbox_approved"
	AuditActionMCPOutboxEdited    = "mcp.outbox_edited"
	AuditActionMCPOutboxDiscarded = "mcp.outbox_discarded"
)

var (
	// ErrOutboxApprovalLimitReached means the Workspace already holds 25 pending_approval messages.
	ErrOutboxApprovalLimitReached = errors.New("Mail Outbox already has 25 messages waiting for approval. Approve or discard some before staging more.")
	// ErrOutboxNotPendingApproval means the Outbox entry is no longer waiting for approval.
	ErrOutboxNotPendingApproval = errors.New("This Outbox message is not waiting for approval.")
	// ErrOutboxPendingApproval refuses actions (such as send-now) that require explicit approval first.
	ErrOutboxPendingApproval = errors.New("This message is waiting for approval. Approve it to send.")
	// ErrOutboxIfMatchRequired indicates ApproveOutbox was called without an ETag/version precondition.
	ErrOutboxIfMatchRequired = errors.New("Send the Outbox message's current ETag in If-Match or etag so a stale preview can never be approved.")
	// ErrIdentityNotAllowed means the resolved Sending Identity is outside the MCP credential's allowlist.
	ErrIdentityNotAllowed = errors.New("This Sending Identity is not allowed for this MCP credential.")
)

// MCPSourceRef identifies one snapshotted MCP credential on a mail_outbox row.
type MCPSourceRef struct {
	Kind string
	ID   string
}

// MCPSourceRevocationChecker reports which of the given (kind, id) MCP
// credentials in workspaceID have been revoked or deleted.
type MCPSourceRevocationChecker func(ctx context.Context, workspaceID string, refs []MCPSourceRef) (map[MCPSourceRef]bool, error)

// MailOutboxAttachment describes one attachment in an Outbox entry's preview.
type MailOutboxAttachment struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	Inline      bool   `json:"inline,omitempty"`
}

// StageMCPOutboxInput holds structured send or reply parameters staged by an
// MCP tool into Mail Outbox in pending_approval status.
type StageMCPOutboxInput struct {
	WorkspaceID string
	UserID      string

	// AccountID selects the Mail Account (mac_...). Optional when IdentityID
	// or ReplyToMessageID resolves the account.
	AccountID string
	// IdentityID optionally selects a Sending Identity (sid_...). When empty,
	// defaults to the account's primary identity (or the reply identity for
	// threaded replies when AccountID is also empty).
	IdentityID string
	// AllowedIdentityIDs, when non-empty, restricts sending to the listed
	// Sending Identity IDs.
	AllowedIdentityIDs []string

	// Recipients. For threaded replies (ReplyToMessageID != ""), leaving To,
	// Cc, and Bcc empty derives addressees from the source message using
	// ReplyAll.
	To  []MailAddress
	Cc  []MailAddress
	Bcc []MailAddress

	// Subject. For threaded replies, leaving Subject empty defaults to
	// "Re: <original subject>".
	Subject string
	// BodyText is the plain-text body. When BodyHTML is empty (or PlainText is
	// true), the message is assembled as text/plain.
	BodyText string
	// BodyHTML is an optional HTML body. Ignored when PlainText is true.
	BodyHTML  string
	PlainText bool

	// ReplyToMessageID turns this staged email into a threaded reply (setting
	// In-Reply-To, References, ThreadID, SourceMessageID, and SourceKind).
	ReplyToMessageID string
	ReplyAll         bool
	IncludeQuote     bool

	// IdempotencyKey is an optional workspace-scoped retry key so agent retries
	// return the existing Outbox entry and never duplicate pending approvals.
	IdempotencyKey string

	// Non-cascading source attribution snapshotted onto mail_outbox.
	SourceKind  string // "connection" or "token"
	SourceID    string // opaque credential ID
	SourceLabel string // human-readable connection or token name

	// ClientIP is optional and recorded on the mcp.outbox_queued audit row.
	ClientIP string
}

// SetMCPSourceRevocationChecker configures live revocation resolution for
// snapshotted MCP credentials returned by GetOutbox and ListOutbox.
func (s *Service) SetMCPSourceRevocationChecker(fn MCPSourceRevocationChecker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkMCPSourceRevoked = fn
}

func (s *Service) mcpSourceRevocationChecker() MCPSourceRevocationChecker {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.checkMCPSourceRevoked
}

// authorizeMCPWriteTx re-verifies an MCP Principal (active user, live Instance
// and User MCP enablement, live credential validity, and live Admin ceiling ∩
// connection/token grants) inside a SQLite write transaction so mid-request
// revocations or ceiling tightening cannot race a Mail commit.
func (s *Service) authorizeMCPWriteTx(ctx context.Context, q *sqlcgen.Queries) error {
	p, ok := authctx.FromContext(ctx)
	if !ok || p == nil || p.AuthKind != authctx.AuthKindMCP {
		return nil
	}
	if s.authorizeMutation == nil {
		return ErrUnauthenticated
	}
	return s.authorizeMutation(ctx, q, p, false, false)
}

// loadMCPAllowedIdentityIDsTx reloads the live Sending Identity allowlist for
// an MCP credential inside the staging write transaction so mid-request
// allowlist narrowing cannot be bypassed by a stale snapshot from request start.
func loadMCPAllowedIdentityIDsTx(ctx context.Context, q *sqlcgen.Queries, userID, sourceKind, sourceID string) ([]string, error) {
	var raw string
	switch sourceKind {
	case MCPSourceKindConnection:
		row, err := q.GetMCPConnectionByID(ctx, sqlcgen.GetMCPConnectionByIDParams{
			ID:     sourceID,
			UserID: userID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrUnauthenticated
		}
		if err != nil {
			return nil, err
		}
		raw = row.AllowedIdentityIdsJson
	case MCPSourceKindToken:
		row, err := q.GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{
			ID:     sourceID,
			UserID: userID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrUnauthenticated
		}
		if err != nil {
			return nil, err
		}
		raw = row.AllowedIdentityIdsJson
	default:
		return nil, ErrUnauthenticated
	}
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" || raw == "null" {
		return nil, nil
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return nil, fmt.Errorf("mail: parse MCP allowed_identity_ids_json: %w", err)
	}
	return ids, nil
}

// StageMCPOutbox assembles a MIME message from structured send or reply input
// and stages it in mail_outbox with status = 'pending_approval' and zero
// scheduled SMTP delivery. Retries with the same workspace-scoped
// IdempotencyKey return the stable existing Outbox entry with created = false.
func (s *Service) StageMCPOutbox(ctx context.Context, in StageMCPOutboxInput) (out MailOutboxResource, created bool, err error) {
	if in.WorkspaceID == "" || in.UserID == "" {
		return MailOutboxResource{}, false, ErrUnauthenticated
	}
	sourceKind := strings.TrimSpace(in.SourceKind)
	if sourceKind != MCPSourceKindConnection && sourceKind != MCPSourceKindToken {
		return MailOutboxResource{}, false, fmt.Errorf("%w: invalid MCP source kind", ErrInvalidCompose)
	}
	sourceID := strings.TrimSpace(in.SourceID)
	if sourceID == "" || len(sourceID) > maxMCPSourceIDLen || !utf8.ValidString(sourceID) || strings.ContainsFunc(sourceID, unicode.IsControl) {
		return MailOutboxResource{}, false, fmt.Errorf("%w: invalid MCP source ID", ErrInvalidCompose)
	}
	sourceLabel := cleanHeaderText(in.SourceLabel)
	if !utf8.ValidString(sourceLabel) || len(sourceLabel) > maxMCPSourceLabelLen {
		return MailOutboxResource{}, false, fmt.Errorf("%w: invalid MCP source label", ErrInvalidCompose)
	}
	idemKey, ok := parseMCPIdempotencyKey(in.IdempotencyKey)
	if !ok {
		return MailOutboxResource{}, false, ErrInvalidIdempotencyKey
	}
	if !utf8.ValidString(in.Subject) || !utf8.ValidString(in.BodyHTML) || !utf8.ValidString(in.BodyText) {
		return MailOutboxResource{}, false, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidCompose)
	}
	if len(in.BodyHTML) > maxDraftBodyBytes || len(in.BodyText) > maxDraftBodyBytes {
		return MailOutboxResource{}, false, fmt.Errorf("%w: the message is too long", ErrInvalidCompose)
	}
	if in.AccountID != "" && !id.IsValid(id.PrefixMailAccount, in.AccountID) {
		return MailOutboxResource{}, false, ErrAccountNotFound
	}
	if in.IdentityID != "" && !id.IsValid(id.PrefixSendingIdentity, in.IdentityID) {
		return MailOutboxResource{}, false, ErrIdentityNotFound
	}
	if in.ReplyToMessageID != "" && !id.IsValid(id.PrefixMessage, in.ReplyToMessageID) {
		return MailOutboxResource{}, false, ErrMessageNotFound
	}

	// Load raw original message bytes outside WriteTx when quoting a reply
	// (plain-text replies omit HTML quotes so draft_json and raw_message agree).
	var replyRaw []byte
	if in.ReplyToMessageID != "" && in.IncludeQuote && !in.PlainText {
		_, replyRaw, err = s.messageRow(ctx, in.WorkspaceID, in.ReplyToMessageID)
		if err != nil {
			return MailOutboxResource{}, false, err
		}
	}

	var (
		change *wsync.Change
		row    sqlcgen.MailOutbox
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		user, err := q.GetUserWithWorkspaceByID(ctx, in.UserID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != in.WorkspaceID)) {
			return ErrUnauthenticated
		}
		if err != nil {
			return err
		}

		allowedIdentityIDs := in.AllowedIdentityIDs
		if p, ok := authctx.FromContext(ctx); ok && p != nil && p.AuthKind == authctx.AuthKindMCP {
			if string(p.MCPCredentialKind) != sourceKind || p.MCPCredentialID != sourceID {
				return ErrUnauthenticated
			}
			liveAllowed, lerr := loadMCPAllowedIdentityIDsTx(ctx, q, in.UserID, sourceKind, sourceID)
			if lerr != nil {
				return lerr
			}
			allowedIdentityIDs = liveAllowed
		}

		// Workspace-scoped idempotency lookup runs before the 25-item cap so
		// retries of an already-staged item succeed even when the queue is full.
		// Refuse collisions from a different MCP credential so one credential
		// cannot read back another credential's staged message.
		if idemKey != "" {
			existing, err := q.GetMailOutboxByIdempotencyKey(ctx, sqlcgen.GetMailOutboxByIdempotencyKeyParams{
				WorkspaceID:    in.WorkspaceID,
				IdempotencyKey: idemKey,
			})
			if err == nil {
				if existing.McpSourceKind != sourceKind || existing.McpSourceID != sourceID {
					return ErrIdempotencyConflict
				}
				row = existing
				out = outboxFromRow(existing)
				populateOutboxPreview(existing, &out)
				return s.enrichOutboxResourcesTx(ctx, q, in.WorkspaceID, []MailOutboxResource{out}, &out)
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}

		pendingCount, err := q.CountPendingApprovalMailOutbox(ctx, in.WorkspaceID)
		if err != nil {
			return err
		}
		if pendingCount >= MaxPendingApprovalOutboxPerWorkspace {
			return ErrOutboxApprovalLimitReached
		}

		var (
			srcMsg         sqlcgen.MailMessage
			hasReplySource bool
			replyKind      string
			inReplyTo      string
			references     []string
			threadID       string
			quoteHTML      string
			to             = append([]MailAddress(nil), in.To...)
			cc             = append([]MailAddress(nil), in.Cc...)
			bcc            = append([]MailAddress(nil), in.Bcc...)
			subject        = in.Subject
			acctID         = in.AccountID
			identityID     = in.IdentityID
		)

		if in.ReplyToMessageID != "" {
			srcMsg, err = q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
				WorkspaceID: in.WorkspaceID,
				ID:          in.ReplyToMessageID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrMessageNotFound
			}
			if err != nil {
				return err
			}
			hasReplySource = true
			replyKind = ReplyKindReply
			if in.ReplyAll {
				replyKind = ReplyKindReplyAll
			}
			inReplyTo, references = replyThreading(srcMsg.MessageIDHeader, srcMsg.InReplyTo, decodeStringSlice(srcMsg.ReferencesJson))
			if srcMsg.ThreadID != "" {
				if threadID, err = resolveThreadAliasTx(ctx, q, in.WorkspaceID, srcMsg.ThreadID); err != nil {
					return err
				}
			}
			if threadID == "" && (inReplyTo != "" || len(references) > 0) {
				if _, threadID, err = resolveDraftThreadByHeadersTx(ctx, q, in.WorkspaceID, srcMsg.MailAccountID, "", inReplyTo, references); err != nil {
					return err
				}
			}

			prefs, err := replyDateTimePrefsTx(ctx, q, in.WorkspaceID)
			if err != nil {
				return err
			}
			loc := resolveReplyLocation("", prefs.CalendarTimezone)
			orig := originalFromRow(srcMsg, loc, prefs)
			replyIdent, foundReplyIdent, isSender, isOwn, err := replyStartTx(ctx, q, in.WorkspaceID, srcMsg.MailAccountID, orig)
			if err != nil {
				return err
			}
			if acctID == "" && identityID == "" {
				if foundReplyIdent {
					acctID = replyIdent.MailAccountID
					identityID = replyIdent.ID
				} else {
					acctID = srcMsg.MailAccountID
				}
			}
			if len(to) == 0 && len(cc) == 0 && len(bcc) == 0 {
				to, cc = replyAddressees(replyKind, orig, isSender, isOwn)
			}
			if strings.TrimSpace(subject) == "" {
				subject = replySubject(replyKind, orig.Subject)
			}
			if in.IncludeQuote && !in.PlainText {
				htmlBody, _ := findHTMLBody(replyRaw)
				quoteHTML = replyQuote(replyKind, orig, htmlBody, srcMsg.TextBody)
			}
		}

		// Resolve Sending Identity and Mail Account.
		var (
			acct     sqlcgen.MailAccount
			identity sqlcgen.MailIdentity
		)
		switch {
		case identityID != "":
			identity, err = requireIdentityTx(ctx, q, in.WorkspaceID, identityID)
			if err != nil {
				return err
			}
			if acctID != "" && identity.MailAccountID != acctID {
				return fmt.Errorf("%w: that From address belongs to another account", ErrInvalidCompose)
			}
			acct, err = requireAccountTx(ctx, q, in.WorkspaceID, identity.MailAccountID)
			if err != nil {
				return err
			}
		case acctID != "":
			acct, err = requireAccountTx(ctx, q, in.WorkspaceID, acctID)
			if err != nil {
				return err
			}
			identity, err = q.GetPrimaryMailIdentity(ctx, sqlcgen.GetPrimaryMailIdentityParams{
				WorkspaceID:   in.WorkspaceID,
				MailAccountID: acct.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrIdentityNotFound
			}
			if err != nil {
				return err
			}
		default:
			return fmt.Errorf("%w: choose a Mail Account or Sending Identity to send from", ErrInvalidCompose)
		}

		if len(allowedIdentityIDs) > 0 && !slices.Contains(allowedIdentityIDs, identity.ID) {
			return ErrIdentityNotAllowed
		}
		if strings.TrimSpace(acct.SmtpHost) == "" {
			return ErrSMTPNotConfigured
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		from, replyTo := senderFor(identity, user.DisplayName)

		plainText := in.PlainText || (strings.TrimSpace(in.BodyHTML) == "" && strings.TrimSpace(quoteHTML) == "")
		var (
			bodyHTML     string
			bodyText     string
			outgoingHTML string
			outgoingText string
		)
		if plainText {
			bodyText, _ = draftBodyText(true, "", in.BodyText)
			outgoingText = bodyText
			quoteHTML = ""
		} else {
			if strings.TrimSpace(in.BodyHTML) != "" {
				// Clean assistant-supplied HTML at staging time so Edit as draft
				// never restores raw scripts or unsafe markup into the composer.
				bodyHTML = renderChildren(cleanedFragment(in.BodyHTML)).String()
			} else if strings.TrimSpace(in.BodyText) != "" {
				bodyHTML = plainTextToSimpleHTML(in.BodyText)
			}
			outgoingHTML = bodyHTML + quoteHTML
			bodyText, _ = draftTextAndSnippet(outgoingHTML)
		}

		built, err := BuildMessage(OutgoingMessage{
			From:       from,
			ReplyTo:    replyTo,
			To:         to,
			Cc:         cc,
			Bcc:        bcc,
			Subject:    subject,
			HTML:       outgoingHTML,
			PlainText:  plainText,
			Text:       outgoingText,
			Date:       now,
			InReplyTo:  inReplyTo,
			References: references,
		})
		if err != nil {
			return err
		}
		if int64(len(built.Raw)) > s.messageLimit(acct.SmtpMaxMessageBytes) {
			return ErrMessageTooLarge
		}

		outboxID, err := id.New(id.PrefixMailOutbox)
		if err != nil {
			return err
		}
		rcptJSON, err := json.Marshal(built.Recipients)
		if err != nil {
			return err
		}

		sourceMsgID := ""
		if hasReplySource {
			sourceMsgID = srcMsg.ID
		}
		savedDraft := outboxDraft{
			MailDraftResource: MailDraftResource{
				AccountID:       acct.ID,
				IdentityID:      identity.ID,
				To:              nonNilAddresses(to),
				Cc:              nonNilAddresses(cc),
				Bcc:             nonNilAddresses(bcc),
				Subject:         cleanHeaderText(subject),
				BodyHTML:        bodyHTML,
				QuoteHTML:       quoteHTML,
				SourceMessageID: sourceMsgID,
				SourceKind:      replyKind,
				ThreadID:        threadID,
				Attachments:     []MailDraftAttachment{},
				PlainText:       plainText,
				BodyText:        bodyText,
				CreatedAt:       nowStr,
				UpdatedAt:       nowStr,
			},
			InReplyTo:  inReplyTo,
			References: references,
		}
		draftJSON, err := json.Marshal(savedDraft)
		if err != nil {
			return err
		}

		row, err = q.CreatePendingApprovalMailOutbox(ctx, sqlcgen.CreatePendingApprovalMailOutboxParams{
			ID:              outboxID,
			WorkspaceID:     in.WorkspaceID,
			MailAccountID:   acct.ID,
			DraftID:         "",
			IdempotencyKey:  idemKey,
			MessageIDHeader: built.MessageID,
			Subject:         cleanHeaderText(subject),
			EnvelopeFrom:    identity.Email,
			RecipientsJson:  string(rcptJSON),
			RawMessage:      built.Raw,
			DraftJson:       string(draftJSON),
			McpSourceKind:   sourceKind,
			McpSourceID:     sourceID,
			McpSourceLabel:  sourceLabel,
			CreatedAt:       nowStr,
			UpdatedAt:       nowStr,
		})
		if err != nil {
			return err
		}

		clientIP := strings.TrimSpace(in.ClientIP)
		if clientIP == "" {
			clientIP = httpx.ClientInfoFromContext(ctx).IP
		}
		if err := insertMCPOutboxAuditTx(ctx, q, nowStr, in.WorkspaceID, in.UserID, AuditActionMCPOutboxQueued, row.ID, clientIP, map[string]any{
			"mail_account_id": acct.ID,
			"identity_id":     identity.ID,
			"mcp_source_kind": sourceKind,
			"mcp_source_id":   sourceID,
		}); err != nil {
			return err
		}

		c, err := s.appendOutboxChangeTx(ctx, q, row)
		if err != nil {
			return err
		}
		change = &c
		out = outboxFromRow(row)
		populateOutboxPreview(row, &out)
		if err := s.enrichOutboxResourcesTx(ctx, q, in.WorkspaceID, []MailOutboxResource{out}, &out); err != nil {
			return err
		}
		created = true
		return nil
	})
	if err != nil {
		return MailOutboxResource{}, false, err
	}
	if change != nil {
		s.notifyChanges([]wsync.Change{*change})
	}
	return out, created, nil
}

// ApproveOutbox transitions a pending_approval Outbox entry to queued over the
// exact previewed raw_message, refreshing only its Date header, re-checking
// Mail Account and Sending Identity validity, applying the User's normal Undo
// Send delay, enqueuing SMTP delivery once in the same transaction, emitting a
// mail_outbox SSE update, and auditing mcp.outbox_approved.
func (s *Service) ApproveOutbox(ctx context.Context, workspaceID, userID, outboxID, ifMatch string) (MailOutboxResource, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	if strings.TrimSpace(ifMatch) == "" {
		return MailOutboxResource{}, ErrOutboxIfMatchRequired
	}
	if s.jobs == nil {
		return MailOutboxResource{}, errors.New("mail: job manager unavailable")
	}

	var (
		out    MailOutboxResource
		change wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := outboxForActionTx(ctx, q, workspaceID, userID, outboxID)
		if err != nil {
			return err
		}
		if row.Status != OutboxPendingApproval || row.SmtpAcceptedAt != "" {
			return ErrOutboxNotPendingApproval
		}
		currentETag := mailOutboxETag(row.ID, row.Version)
		if !strictETagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag, Resource: "outbox"}
		}
		if len(row.RawMessage) == 0 {
			return fmt.Errorf("%w: message bytes are missing", ErrInvalidCompose)
		}

		// Re-check Mail Account validity and SMTP configuration.
		acct, err := requireAccountTx(ctx, q, workspaceID, row.MailAccountID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(acct.SmtpHost) == "" {
			return ErrSMTPNotConfigured
		}

		// Re-check Sending Identity validity and verify its current email still
		// matches the staged message's envelope_from.
		var saved outboxDraft
		if row.DraftJson != "" && row.DraftJson != "{}" {
			_ = json.Unmarshal([]byte(row.DraftJson), &saved)
		}
		var resolvedIdentityID string
		if saved.IdentityID != "" {
			identity, err := q.GetMailIdentity(ctx, sqlcgen.GetMailIdentityParams{
				WorkspaceID: workspaceID,
				ID:          saved.IdentityID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrIdentityRemoved
			}
			if err != nil {
				return err
			}
			if identity.MailAccountID != acct.ID || !strings.EqualFold(identity.Email, row.EnvelopeFrom) {
				return ErrIdentityRemoved
			}
			resolvedIdentityID = identity.ID
		} else {
			identity, err := q.GetPrimaryMailIdentity(ctx, sqlcgen.GetPrimaryMailIdentityParams{
				WorkspaceID:   workspaceID,
				MailAccountID: acct.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrIdentityRemoved
			}
			if err != nil {
				return err
			}
			if !strings.EqualFold(identity.Email, row.EnvelopeFrom) {
				return ErrIdentityRemoved
			}
			resolvedIdentityID = identity.ID
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		delay, err := undoSendDelayTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		deliverAt := now.Add(delay)
		updatedRaw := replaceMessageDate(row.RawMessage, now)
		if int64(len(updatedRaw)) > s.messageLimit(acct.SmtpMaxMessageBytes) {
			return ErrMessageTooLarge
		}

		updated, err := q.ApproveMailOutbox(ctx, sqlcgen.ApproveMailOutboxParams{
			RawMessage:  updatedRaw,
			DeliverAt:   db.FormatTime(deliverAt),
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          row.ID,
			Version:     row.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOutboxNotPendingApproval
		}
		if err != nil {
			return err
		}

		payload, err := json.Marshal(sendMessagePayload{OutboxID: updated.ID})
		if err != nil {
			return err
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        KindSendMessage,
			DedupeKey:   sendJobDedupeKey(updated.ID),
			Payload:     payload,
			MaxAttempts: sendJobMaxAttempts,
			RunAt:       deliverAt,
		}); err != nil {
			return err
		}

		auditMeta := map[string]any{
			"mail_account_id": acct.ID,
			"identity_id":     resolvedIdentityID,
		}
		if updated.McpSourceKind != "" {
			auditMeta["mcp_source_kind"] = updated.McpSourceKind
		}
		if updated.McpSourceID != "" {
			auditMeta["mcp_source_id"] = updated.McpSourceID
		}
		if err := insertMCPOutboxAuditTx(ctx, q, nowStr, workspaceID, userID, AuditActionMCPOutboxApproved, updated.ID, httpx.ClientInfoFromContext(ctx).IP, auditMeta); err != nil {
			return err
		}

		change, err = s.appendOutboxChangeTx(ctx, q, updated)
		if err != nil {
			return err
		}
		out = outboxFromRow(updated)
		populateOutboxPreview(updated, &out)
		return s.enrichOutboxResourcesTx(ctx, q, workspaceID, []MailOutboxResource{out}, &out)
	})
	if err != nil {
		return MailOutboxResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	return out, nil
}

func mailOutboxETag(outboxID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, outboxID, version)
}

// strictETagMatches requires an exact match against current and never accepts "*".
func strictETagMatches(supplied, current string) bool {
	trimmed := strings.TrimSpace(supplied)
	if trimmed == "" || trimmed == "*" {
		return false
	}
	for _, part := range strings.Split(trimmed, ",") {
		tag := strings.TrimSpace(part)
		if tag == "*" {
			return false
		}
		tag = strings.TrimPrefix(tag, "W/")
		if tag == current {
			return true
		}
	}
	return false
}

func parseMCPIdempotencyKey(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", true
	}
	if len(trimmed) > maxMCPIdempotencyKeyLen || !utf8.ValidString(trimmed) || strings.ContainsFunc(trimmed, unicode.IsControl) {
		return "", false
	}
	return mcpOutboxKeyPrefix + trimmed, true
}

func nonNilAddresses(in []MailAddress) []MailAddress {
	if in == nil {
		return []MailAddress{}
	}
	return in
}

func plainTextToSimpleHTML(text string) string {
	norm := strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	if strings.TrimSpace(norm) == "" {
		return ""
	}
	var b strings.Builder
	b.WriteString("<p>")
	for _, r := range norm {
		switch r {
		case '&':
			b.WriteString("&amp;")
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '\n':
			b.WriteString("<br>")
		default:
			b.WriteRune(r)
		}
	}
	b.WriteString("</p>")
	return b.String()
}

func insertMCPOutboxAuditTx(ctx context.Context, q *sqlcgen.Queries, nowStr, workspaceID, userID, action, outboxID, clientIP string, meta map[string]any) error {
	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(meta) > 0 {
		raw, err := json.Marshal(meta)
		if err != nil {
			return err
		}
		metaJSON = string(raw)
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           auditID,
		WorkspaceID:  sql.NullString{String: workspaceID, Valid: workspaceID != ""},
		ActorType:    "user",
		ActorID:      userID,
		Action:       action,
		TargetType:   sql.NullString{String: "mail_outbox", Valid: true},
		TargetID:     sql.NullString{String: outboxID, Valid: outboxID != ""},
		ClientIp:     sql.NullString{String: clientIP, Valid: clientIP != ""},
		MetadataJson: metaJSON,
		CreatedAt:    nowStr,
	})
}

// populateOutboxPreview extracts From, ReplyTo, To, Cc, Bcc, body preview, and
// attachment metadata from draft_json and raw_message for MailOutboxResource.
func populateOutboxPreview(r sqlcgen.MailOutbox, out *MailOutboxResource) {
	var (
		saved    outboxDraft
		hasSaved bool
	)
	if r.DraftJson != "" && r.DraftJson != "{}" {
		if json.Unmarshal([]byte(r.DraftJson), &saved) == nil {
			hasSaved = true
		}
	}

	var (
		rawFrom        *MailAddress
		rawReplyTo     []MailAddress
		rawTo          []MailAddress
		rawCc          []MailAddress
		rawText        string
		rawHTML        string
		rawAttachments []MailOutboxAttachment
	)
	if len(r.RawMessage) > 0 {
		if hasSaved {
			// When draft_json already holds recipients, body, and attachment
			// metadata, only parse the top-level RFC 5322 headers for From and
			// Reply-To so large attachments are never walked or decoded.
			rawFrom, rawReplyTo = parseOutboxRawHeaders(r.RawMessage)
		} else {
			rawFrom, rawReplyTo, rawTo, rawCc, rawText, rawHTML, rawAttachments = parseOutboxRawPreview(r.RawMessage)
		}
	}

	if rawFrom != nil {
		out.From = rawFrom
	} else if hasSaved && saved.From != nil && strings.TrimSpace(saved.From.Address) != "" {
		cp := *saved.From
		out.From = &cp
	} else if addr := strings.TrimSpace(r.EnvelopeFrom); addr != "" {
		out.From = &MailAddress{Address: addr}
	}
	if len(rawReplyTo) > 0 {
		out.ReplyTo = rawReplyTo
	} else if hasSaved && len(saved.ReplyTo) > 0 {
		out.ReplyTo = saved.ReplyTo
	}

	if hasSaved && (len(saved.To) > 0 || len(saved.Cc) > 0 || len(saved.Bcc) > 0) {
		if len(saved.To) > 0 {
			out.To = saved.To
		}
		if len(saved.Cc) > 0 {
			out.Cc = saved.Cc
		}
		if len(saved.Bcc) > 0 {
			out.Bcc = saved.Bcc
		}
	} else {
		if len(rawTo) > 0 {
			out.To = rawTo
		}
		if len(rawCc) > 0 {
			out.Cc = rawCc
		}
	}

	if hasSaved && (saved.PlainText || saved.BodyHTML != "" || saved.QuoteHTML != "" || saved.BodyText != "") {
		out.PlainText = saved.PlainText
		if saved.PlainText {
			text, _ := draftBodyText(true, "", saved.BodyText)
			out.BodyText = text
		} else {
			combined := saved.BodyHTML + saved.QuoteHTML
			inlineURLs := map[string]bool{}
			// Draft attachment rows stay alive while the outbox entry is unsent
			// (status != 'sent' && smtp_accepted_at == ''). Once accepted, the
			// DB trigger deletes those rows, so stop emitting draft URLs.
			if r.Status != OutboxSent && r.SmtpAcceptedAt == "" {
				for _, a := range saved.Attachments {
					if a.Inline && a.ContentURL != "" {
						inlineURLs[a.ContentURL] = true
					}
				}
			}
			if len(inlineURLs) > 0 {
				out.BodyHTML = composeEditorHTMLWithImages(combined, func(src string) (string, bool) {
					if inlineURLs[src] {
						return src, true
					}
					return "", false
				})
				out.BodyText = strings.TrimSpace(composeText(cleanedFragment(combined)))
			} else {
				frag := cleanedFragment(combined)
				out.BodyHTML = renderChildren(frag).String()
				out.BodyText = strings.TrimSpace(composeText(frag))
			}
		}
	} else {
		if rawHTML != "" {
			frag := cleanedFragment(rawHTML)
			out.BodyHTML = renderChildren(frag).String()
			if rawText != "" {
				out.BodyText = strings.TrimSpace(rawText)
			} else {
				out.BodyText = strings.TrimSpace(composeText(frag))
			}
		} else if rawText != "" {
			out.PlainText = true
			out.BodyText = strings.TrimSpace(rawText)
		}
	}

	if hasSaved && len(saved.Attachments) > 0 {
		atts := make([]MailOutboxAttachment, len(saved.Attachments))
		for i, a := range saved.Attachments {
			atts[i] = MailOutboxAttachment{
				Filename:    a.Filename,
				ContentType: a.ContentType,
				SizeBytes:   a.SizeBytes,
				Inline:      a.Inline,
			}
		}
		out.Attachments = atts
	} else if len(rawAttachments) > 0 {
		out.Attachments = rawAttachments
	}
}

func parseOutboxRawHeaders(raw []byte) (from *MailAddress, replyTo []MailAddress) {
	headerBytes := raw
	if idx := bytes.Index(raw, []byte("\r\n\r\n")); idx >= 0 {
		headerBytes = raw[:idx+4]
	} else if idx := bytes.Index(raw, []byte("\n\n")); idx >= 0 {
		headerBytes = raw[:idx+2]
	}
	mr, err := gomail.CreateReader(bytes.NewReader(headerBytes))
	if err != nil {
		return nil, nil
	}
	defer func() { _ = mr.Close() }()
	if addrs, err := mr.Header.AddressList("From"); err == nil && len(addrs) > 0 && addrs[0] != nil {
		from = &MailAddress{Name: addrs[0].Name, Address: addrs[0].Address}
	}
	if addrs, err := mr.Header.AddressList("Reply-To"); err == nil && len(addrs) > 0 {
		replyTo = fromGoAddresses(addrs)
	}
	return from, replyTo
}

func parseOutboxRawPreview(raw []byte) (
	from *MailAddress,
	replyTo []MailAddress,
	to []MailAddress,
	cc []MailAddress,
	bodyText string,
	bodyHTML string,
	attachments []MailOutboxAttachment,
) {
	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil {
		return nil, nil, nil, nil, "", "", nil
	}
	defer func() { _ = mr.Close() }()

	if addrs, err := mr.Header.AddressList("From"); err == nil && len(addrs) > 0 && addrs[0] != nil {
		from = &MailAddress{Name: addrs[0].Name, Address: addrs[0].Address}
	}
	if addrs, err := mr.Header.AddressList("Reply-To"); err == nil && len(addrs) > 0 {
		replyTo = fromGoAddresses(addrs)
	}
	if addrs, err := mr.Header.AddressList("To"); err == nil && len(addrs) > 0 {
		to = fromGoAddresses(addrs)
	}
	if addrs, err := mr.Header.AddressList("Cc"); err == nil && len(addrs) > 0 {
		cc = fromGoAddresses(addrs)
	}

	for {
		p, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			break
		}
		switch h := p.Header.(type) {
		case *gomail.InlineHeader:
			ct, params, _ := h.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			switch ct {
			case "text/plain":
				if bodyText == "" {
					if b, err := io.ReadAll(io.LimitReader(p.Body, maxDraftBodyBytes)); err == nil {
						bodyText = string(b)
					}
				}
			case "text/html":
				if bodyHTML == "" {
					if b, err := io.ReadAll(io.LimitReader(p.Body, maxDraftBodyBytes)); err == nil {
						bodyHTML = string(b)
					}
				}
			default:
				n, _ := io.Copy(io.Discard, p.Body)
				filename := strings.TrimSpace(params["name"])
				if filename == "" {
					_, dispParams, _ := h.ContentDisposition()
					filename = strings.TrimSpace(dispParams["filename"])
				}
				attachments = append(attachments, MailOutboxAttachment{
					Filename:    filename,
					ContentType: ct,
					SizeBytes:   n,
					Inline:      true,
				})
			}
		case *gomail.AttachmentHeader:
			filename, _ := h.Filename()
			ct, _, _ := h.ContentType()
			n, _ := io.Copy(io.Discard, p.Body)
			attachments = append(attachments, MailOutboxAttachment{
				Filename:    strings.TrimSpace(filename),
				ContentType: strings.ToLower(strings.TrimSpace(ct)),
				SizeBytes:   n,
				Inline:      false,
			})
		}
	}
	return from, replyTo, to, cc, bodyText, bodyHTML, attachments
}

func fromGoAddresses(in []*gomail.Address) []MailAddress {
	out := make([]MailAddress, 0, len(in))
	for _, a := range in {
		if a == nil || strings.TrimSpace(a.Address) == "" {
			continue
		}
		out = append(out, MailAddress{Name: a.Name, Address: a.Address})
	}
	return out
}

// enrichOutboxResourcesTx annotates Outbox resources with first-time-recipient
// warning flags derived from mail_correspondents and (when wired) live MCP
// credential revocation status. When singleOut is non-nil, the enriched first
// item is written back to *singleOut.
func (s *Service) enrichOutboxResourcesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, items []MailOutboxResource, singleOut *MailOutboxResource) error {
	if len(items) == 0 {
		return nil
	}

	// 1. Batch-check all unique recipient addresses against mail_correspondents.
	seenKey := make(map[string]struct{})
	uniqueKeys := make([]string, 0)
	for _, item := range items {
		for _, rcpt := range item.Recipients {
			key := strings.ToLower(strings.TrimSpace(rcpt))
			if key == "" {
				continue
			}
			if _, ok := seenKey[key]; !ok {
				seenKey[key] = struct{}{}
				uniqueKeys = append(uniqueKeys, key)
			}
		}
	}
	known := make(map[string]bool, len(uniqueKeys))
	const correspondentChunkSize = 500
	for start := 0; start < len(uniqueKeys); start += correspondentChunkSize {
		end := min(start+correspondentChunkSize, len(uniqueKeys))
		rows, err := q.ListKnownMailCorrespondentAddresses(ctx, sqlcgen.ListKnownMailCorrespondentAddressesParams{
			WorkspaceID: workspaceID,
			AddressKeys: uniqueKeys[start:end],
		})
		if err != nil {
			return err
		}
		for _, k := range rows {
			known[k] = true
		}
	}
	for i := range items {
		var firstTime []string
		itemSeen := make(map[string]struct{}, len(items[i].Recipients))
		for _, rcpt := range items[i].Recipients {
			key := strings.ToLower(strings.TrimSpace(rcpt))
			if key == "" {
				continue
			}
			if _, dup := itemSeen[key]; dup {
				continue
			}
			itemSeen[key] = struct{}{}
			if !known[key] {
				firstTime = append(firstTime, key)
			}
		}
		if len(firstTime) > 0 {
			items[i].FirstTimeRecipients = firstTime
			items[i].HasFirstTimeRecipients = true
		}
	}

	// 2. Live MCP credential revocation resolution. Uses an explicit custom
	// checker when configured (e.g., tests) and defaults to querying
	// mcp_connections / mcp_access_tokens inside the active transaction q.
	seenRef := make(map[MCPSourceRef]struct{})
	refs := make([]MCPSourceRef, 0)
	for _, item := range items {
		if item.MCPSourceKind == "" || item.MCPSourceID == "" {
			continue
		}
		ref := MCPSourceRef{Kind: item.MCPSourceKind, ID: item.MCPSourceID}
		if _, ok := seenRef[ref]; !ok {
			seenRef[ref] = struct{}{}
			refs = append(refs, ref)
		}
	}
	if len(refs) > 0 {
		var (
			revoked map[MCPSourceRef]bool
			err     error
		)
		if checker := s.mcpSourceRevocationChecker(); checker != nil {
			revoked, err = checker(ctx, workspaceID, refs)
		} else {
			revoked, err = checkMCPSourceRevokedTx(ctx, q, workspaceID, refs)
		}
		if err != nil {
			return err
		}
		for i := range items {
			if items[i].MCPSourceKind == "" || items[i].MCPSourceID == "" {
				continue
			}
			if revoked[MCPSourceRef{Kind: items[i].MCPSourceKind, ID: items[i].MCPSourceID}] {
				items[i].MCPSourceRevoked = true
			}
		}
	}

	if singleOut != nil {
		*singleOut = items[0]
	}
	return nil
}
