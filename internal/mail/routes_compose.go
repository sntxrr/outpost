package mail

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const (
	mailDraftsPath = "/api/v1/mail/drafts"
	mailOutboxPath = "/api/v1/mail/outbox"
	// A draft body may be up to maxDraftBodyBytes; leave room for the JSON
	// escaping and the other fields.
	maxDraftRequestBytes = maxDraftBodyBytes + maxDraftBodyBytes/4 + 64<<10
)

// mailDraftBody is what the composer saves. Addresses may be half typed: they
// are checked when the draft is sent, not while it is saved.
type mailDraftBody struct {
	AccountID  string        `json:"account_id" minLength:"1" maxLength:"64" doc:"Mail Account the draft sends from (mac_...)."`
	IdentityID string        `json:"identity_id,omitempty" maxLength:"64" doc:"The Sending Identity on account_id to send as (sid_...). Leave it out to send as the account's own address."`
	To         []MailAddress `json:"to,omitempty" maxItems:"500"`
	Cc         []MailAddress `json:"cc,omitempty" maxItems:"500"`
	Bcc        []MailAddress `json:"bcc,omitempty" maxItems:"500"`
	Subject    string        `json:"subject,omitempty" maxLength:"998"`
	BodyHTML   string        `json:"body_html,omitempty" doc:"The composer's HTML. The server cleans it when the message is sent."`
	QuoteHTML  string        `json:"quote_html,omitempty" doc:"The quoted original of a reply or forward, sent below body_html. Send it on every save: an empty value removes it."`

	SourceMessageID string `json:"source_message_id,omitempty" maxLength:"64" doc:"Creating a reply or forward: the message it answers (msg_...), from the reply seed. The server sets In-Reply-To and References from it. Ignored on update."`
	SourceKind      string `json:"source_kind,omitempty" enum:"reply,reply_all,forward" doc:"Creating a reply or forward: which one. Ignored on update."`

	Attachments    []DraftAttachmentRef     `json:"attachments,omitempty" maxItems:"100" doc:"The files to send, in order: uploads by id, and a forward's original files by source_part_id. Leave it out to keep the draft's files; an empty list removes them. Inline images are sent when body_html shows them."`
	PlainText      *bool                    `json:"plain_text,omitempty" doc:"Send body_text as text/plain only. Left out, a new draft takes the account's plain_text_default and a saved one keeps its mode."`
	BodyText       string                   `json:"body_text,omitempty" doc:"The body in plain-text mode."`
	CalendarInvite OptionalCalendarInvite   `json:"calendar_invite,omitempty" doc:"Optional meeting invite to send with this draft. Omit to keep the existing invite on update; send null to remove it."`
	FollowUp       OptionalMailFollowUpSpec `json:"follow_up,omitempty" doc:"Optional Follow-up Reminder to arm when this draft is sent. Omit to keep the existing follow-up on update; send null to clear it."`
}

func attachmentRefsParam(refs []DraftAttachmentRef) *[]DraftAttachmentRef {
	if refs == nil {
		return nil
	}
	return &refs
}

func (b mailDraftBody) params() DraftParams {
	return DraftParams{
		AccountID: b.AccountID, IdentityID: b.IdentityID, To: b.To, Cc: b.Cc, Bcc: b.Bcc, Subject: b.Subject, BodyHTML: b.BodyHTML,
		QuoteHTML: b.QuoteHTML, SourceMessageID: b.SourceMessageID, SourceKind: b.SourceKind,
		Attachments: attachmentRefsParam(b.Attachments), PlainText: b.PlainText, BodyText: b.BodyText,
		CalendarInvite: b.CalendarInvite.Value, CalendarInviteSet: b.CalendarInvite.Set,
		FollowUp: b.FollowUp.Value, FollowUpSet: b.FollowUp.Set,
	}
}

type mailReplySeedInput struct {
	ID       string `path:"id" doc:"Message identifier (msg_...)."`
	Kind     string `query:"kind" required:"true" enum:"reply,reply_all,forward" doc:"Reply to the sender, reply to everyone, or forward."`
	Timezone string `query:"timezone" required:"false" maxLength:"128" doc:"Optional IANA time zone name for the quoted date header. Falls back to the Workspace's saved time zone, then UTC."`
}

type mailReplySeedOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailReplySeed
}

type createMailDraftInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours. A retry with the same key returns the draft the first request created."`
	Body           mailDraftBody
}

type mailDraftIDInput struct {
	ID string `path:"id" doc:"Draft identifier (drf_...)."`
}

type updateMailDraftInput struct {
	ID      string `path:"id" doc:"Draft identifier (drf_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"The draft's current ETag. Required: a save without it is refused with 428."`
	Body    mailDraftBody
}

type deleteMailDraftInput struct {
	ID      string `path:"id" doc:"Draft identifier (drf_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the draft is only deleted if it still matches."`
}

type sendMailDraftBody struct {
	DeliverAt *time.Time               `json:"deliver_at,omitempty" doc:"Optional future RFC 3339 time to schedule the message to send later. Omit to send now with the User's Undo Send delay."`
	FollowUp  OptionalMailFollowUpSpec `json:"follow_up,omitempty" doc:"Optional Follow-up Reminder override for this send. Omit to use the draft's saved follow_up; send null to clear it."`
}

type sendMailDraftInput struct {
	ID             string             `path:"id" doc:"Draft identifier (drf_...)."`
	IfMatch        string             `header:"If-Match" required:"false" doc:"Optional ETag; when set, the draft is only sent if it still matches."`
	IdempotencyKey string             `header:"Idempotency-Key" required:"false" doc:"UUID retry key. A retried send with the same key returns the same Outbox entry and never sends twice."`
	Body           *sendMailDraftBody `required:"false"`
}

type mailListLimitInput struct {
	Limit int `query:"limit" minimum:"0" maximum:"200" doc:"Maximum number of items (default 50)."`
}

type listMailDraftsViewInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter drafts to one account."`
	Cursor    string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum drafts per page (default 50, max 200)."`
}

type mailDraftsViewOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailDraftsViewPage
}

type discardMailDraftsBody struct {
	DraftIDs   []string `json:"draft_ids,omitempty" maxItems:"500" doc:"Outpost drafts to discard (drf_...)."`
	MessageIDs []string `json:"message_ids,omitempty" maxItems:"500" doc:"Synced remote draft messages in a Drafts folder to discard (msg_...)."`
	All        bool     `json:"all,omitempty" doc:"Discard every draft in the Workspace, or every draft for account_id when set."`
	AccountID  string   `json:"account_id,omitempty" maxLength:"64" doc:"Optional Mail Account (mac_...) scoping all=true."`
}

type discardMailDraftsInput struct {
	Body discardMailDraftsBody
}

type discardMailDraftsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         DiscardMailDraftsResult
}

type openRemoteMailDraftInput struct {
	ID string `path:"id" doc:"Synced remote draft message identifier (msg_...)."`
}

type mailOutboxIDInput struct {
	ID string `path:"id" doc:"Outbox entry identifier (obx_...)."`
}

type approveMailOutboxBody struct {
	ETag string `json:"etag,omitempty" maxLength:"128" doc:"The Outbox entry's current ETag (alternative to sending If-Match)."`
}

type approveMailOutboxInput struct {
	ID      string                 `path:"id" doc:"Outbox entry identifier (obx_...)."`
	IfMatch string                 `header:"If-Match" required:"false" doc:"The Outbox entry's current ETag. Required (here or in body.etag) so a stale preview can never be approved."`
	Body    *approveMailOutboxBody `required:"false"`
}

type mailDraftOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailDraftResource
}

type mailDraftCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailDraftResource
}

type mailDraftListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailDraftResource `json:"items"`
	}
}

type mailOutboxOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailOutboxResource
}

type mailOutboxListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailOutboxResource `json:"items"`
	}
}

func registerComposeRoutes(deps RouteDeps) {
	draftOp := func(opID, method, path, summary string) huma.Operation {
		op := mailOperation(opID, method, path, summary)
		op.MaxBodyBytes = maxDraftRequestBytes
		op.Errors = append(op.Errors, http.StatusPreconditionRequired)
		return op
	}

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailDrafts", http.MethodGet, mailDraftsPath,
		"List the Workspace's drafts, most recently saved first",
	), func(ctx context.Context, in *mailListLimitInput) (*mailDraftListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListDrafts(ctx, principal.WorkspaceID, in.Limit)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		out := &mailDraftListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailDraftsView", http.MethodGet, mailDraftsPath+"/view",
		"List Outpost drafts merged with synced remote drafts (without duplicates), newest first, with a total count",
	), func(ctx context.Context, in *listMailDraftsViewInput) (*mailDraftsViewOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListDraftsView(ctx, principal.WorkspaceID, DraftsViewParams{
			AccountID: in.AccountID,
			Cursor:    in.Cursor,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftsViewOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	discardDraftsOp := mailOperation(
		"discardMailDrafts", http.MethodPost, mailDraftsPath+"/discard",
		"Discard one or more local Outpost drafts and/or synced remote drafts, or empty all drafts",
	)
	discardDraftsOp.Description = "Atomically discards Outpost-owned drafts (drf_..., cancelling queued draft sync and queueing remote IMAP cleanup) " +
		"and unowned synced remote drafts (msg_... in a Drafts folder, expunging directly even when they have attachments). " +
		"If any requested draft_id or message_id is missing, belongs to another Workspace, or (for message_id) is not an unowned message in a Drafts folder, " +
		"the entire request fails with 404 and discards nothing. Pass all=true (optionally with account_id) to discard every draft in scope."
	huma.Register(deps.AuthedAPI, discardDraftsOp, func(ctx context.Context, in *discardMailDraftsInput) (*discardMailDraftsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.DiscardDrafts(ctx, principal.WorkspaceID, principal.UserID, DiscardDraftsParams{
			DraftIDs:   in.Body.DraftIDs,
			MessageIDs: in.Body.MessageIDs,
			All:        in.Body.All,
			AccountID:  in.Body.AccountID,
		})
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &discardMailDraftsOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"openRemoteMailDraft", http.MethodPost, mailMessagesPath+"/{id}/draft",
		"Open a synced remote draft message in the composer, returning its Outpost draft",
	), func(ctx context.Context, in *openRemoteMailDraftInput) (*mailDraftOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		d, err := svc.OpenRemoteDraft(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftOutput{ETag: d.ETag, CacheControl: privateNoStore, Body: d}, nil
	})

	createOp := draftOp("createMailDraft", http.MethodPost, mailDraftsPath, "Save a new draft")
	createOp.DefaultStatus = http.StatusCreated
	createOp.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if r != nil && len(r.Header.Values("Idempotency-Key")) > 1 {
			p := newProblem(hc.Context(), http.StatusUnprocessableEntity, "invalid_idempotency_key", ErrInvalidIdempotencyKey.Error())
			_ = huma.WriteErr(deps.AuthedAPI, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailDraftInput) (*mailDraftCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		d, err := svc.createDraftWithIdempotency(ctx, principal.WorkspaceID, principal.UserID, in.Body.params(), http.MethodPost, mailDraftsPath, in.IdempotencyKey)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftCreateOutput{Location: mailDraftsPath + "/" + d.ID, ETag: d.ETag, CacheControl: privateNoStore, Body: d}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailDraft", http.MethodGet, mailDraftsPath+"/{id}", "Get one draft",
	), func(ctx context.Context, in *mailDraftIDInput) (*mailDraftOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		d, err := svc.GetDraft(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftOutput{ETag: d.ETag, CacheControl: privateNoStore, Body: d}, nil
	})

	huma.Register(deps.AuthedAPI, draftOp(
		"updateMailDraft", http.MethodPut, mailDraftsPath+"/{id}",
		"Overwrite a draft. If-Match is required, so a stale tab never overwrites a newer save",
	), func(ctx context.Context, in *updateMailDraftInput) (*mailDraftOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		d, err := svc.UpdateDraft(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, in.Body.params())
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftOutput{ETag: d.ETag, CacheControl: privateNoStore, Body: d}, nil
	})

	deleteOp := mailOperation("deleteMailDraft", http.MethodDelete, mailDraftsPath+"/{id}", "Discard a draft")
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailDraftInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteDraft(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch); err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return nil, nil
	})

	sendOp := mailOperation(
		"sendMailDraft", http.MethodPost, mailDraftsPath+"/{id}/send",
		"Send a draft: it becomes an Outbox entry and is handed to SMTP in the background",
	)
	sendOp.DefaultStatus = http.StatusAccepted
	sendOp.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if len(r.Header.Values("Idempotency-Key")) > 1 {
			p := newProblem(hc.Context(), http.StatusUnprocessableEntity, "invalid_idempotency_key", ErrInvalidIdempotencyKey.Error())
			_ = huma.WriteErr(deps.AuthedAPI, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(deps.AuthedAPI, sendOp, func(ctx context.Context, in *sendMailDraftInput) (*mailOutboxOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		var opts SendDraftOptions
		if in.Body != nil {
			opts.ScheduleAt = in.Body.DeliverAt
			opts.FollowUp = in.Body.FollowUp.Value
			opts.FollowUpSet = in.Body.FollowUp.Set
		}
		o, _, err := svc.SendDraftWithOptions(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, in.IdempotencyKey, opts)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailOutboxOutput{Location: mailOutboxPath + "/" + o.ID, ETag: o.ETag, CacheControl: privateNoStore, Body: o}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailReplySeed", http.MethodGet, mailMessagesPath+"/{id}/reply-seed",
		"What a reply, reply all or forward of a message starts with: its account, recipients, subject and quoted original",
	), func(ctx context.Context, in *mailReplySeedInput) (*mailReplySeedOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		seed, err := svc.ReplySeed(ctx, principal.WorkspaceID, in.ID, in.Kind, in.Timezone)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailReplySeedOutput{CacheControl: privateNoStore, Body: seed}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailOutbox", http.MethodGet, mailOutboxPath,
		"List the Workspace's Outbox entries that have not been sent yet (held, retrying or failed), newest first",
	), func(ctx context.Context, in *mailListLimitInput) (*mailOutboxListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListOutbox(ctx, principal.WorkspaceID, in.Limit)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		out := &mailOutboxListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailOutbox", http.MethodGet, mailOutboxPath+"/{id}", "Get one Outbox entry and its delivery state",
	), func(ctx context.Context, in *mailOutboxIDInput) (*mailOutboxOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		o, err := svc.GetOutbox(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailOutboxOutput{ETag: o.ETag, CacheControl: privateNoStore, Body: o}, nil
	})

	approveOp := mailOperation(
		"approveMailOutbox", http.MethodPost, mailOutboxPath+"/{id}/approve",
		"Approve a pending_approval Outbox entry in an interactive browser session, refreshing Date and queuing SMTP delivery with the normal Undo Send delay",
	)
	approveOp.Security = httpx.SessionSecurity()
	approveOp.Errors = append(approveOp.Errors, http.StatusPreconditionRequired)
	huma.Register(deps.AuthedAPI, approveOp, func(ctx context.Context, in *approveMailOutboxInput) (*mailOutboxOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if principal.AuthKind != authctx.AuthKindSession || principal.TokenID == "" {
			return nil, newProblem(ctx, http.StatusForbidden, "session_required", "Approving a staged email requires an interactive browser session.")
		}
		ifMatch := strings.TrimSpace(in.IfMatch)
		bodyETag := ""
		if in.Body != nil {
			bodyETag = strings.TrimSpace(in.Body.ETag)
		}
		if ifMatch != "" && bodyETag != "" && !strictETagMatches(ifMatch, strings.TrimPrefix(bodyETag, "W/")) {
			return nil, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", "If-Match header and etag body field do not match.")
		}
		if ifMatch == "" {
			ifMatch = bodyETag
		}
		o, err := svc.ApproveOutbox(ctx, principal.WorkspaceID, principal.UserID, in.ID, ifMatch)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailOutboxOutput{ETag: o.ETag, CacheControl: privateNoStore, Body: o}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"sendMailOutboxNow", http.MethodPost, mailOutboxPath+"/{id}/send-now",
		"Send an Outbox entry now: skip the rest of its Undo delay or its wait before the next retry, or try a failed entry again. A failed entry the mail server already took is not sent again: only its copy in Sent is saved. An entry already sending or sent is returned unchanged",
	), func(ctx context.Context, in *mailOutboxIDInput) (*mailOutboxOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		o, err := svc.SendOutboxNow(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailOutboxOutput{ETag: o.ETag, CacheControl: privateNoStore, Body: o}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"undoMailOutbox", http.MethodPost, mailOutboxPath+"/{id}/undo",
		"Take back an Outbox entry the mail server does not have yet and turn it back into the draft it was sent from (Undo Send, Edit as draft). 409 once it is on its way, or for a message sent from Calendar",
	), func(ctx context.Context, in *mailOutboxIDInput) (*mailDraftOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		d, err := svc.UndoSend(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return &mailDraftOutput{ETag: d.ETag, CacheControl: privateNoStore, Body: d}, nil
	})

	discardOp := mailOperation(
		"discardMailOutbox", http.MethodDelete, mailOutboxPath+"/{id}",
		"Discard an Outbox entry the mail server does not have yet, or a failed entry for an email it already took. No draft is kept. 409 while it is on its way",
	)
	discardOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, discardOp, func(ctx context.Context, in *mailOutboxIDInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DiscardOutbox(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapComposeError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapComposeError(ctx context.Context, deps RouteDeps, err error) error {
	var rejected *SMTPRejectedError
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		detail := "This draft was changed by another save. Reload it and try again."
		if conflict.Resource == "outbox" {
			detail = "This Outbox message changed. Reload it and try again."
		}
		return newProblem(ctx, http.StatusPreconditionFailed, "version_conflict", detail).
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, ErrDraftNotFound), errors.Is(err, ErrOutboxNotFound), errors.Is(err, ErrDraftAttachmentNotFound), errors.Is(err, ErrCalendarNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidDraft), errors.Is(err, ErrInvalidCompose):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrScheduleTimePassed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_schedule_time_passed", err.Error())
	case errors.Is(err, ErrFollowUpTimePassed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_follow_up_time_passed", err.Error())
	case errors.Is(err, ErrFollowUpTimeBeforeDeliverAt):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_follow_up_before_deliver_at", err.Error())
	case errors.Is(err, ErrAttachmentTooLarge):
		return newProblem(ctx, http.StatusRequestEntityTooLarge, "payload_too_large", err.Error())
	case errors.Is(err, ErrMessageTooLarge):
		return newProblem(ctx, http.StatusUnprocessableEntity, "message_too_large", err.Error())
	case errors.Is(err, ErrIfMatchRequired), errors.Is(err, ErrOutboxIfMatchRequired):
		return newProblem(ctx, http.StatusPreconditionRequired, "if_match_required", err.Error())
	case errors.Is(err, ErrOutboxAlreadySent):
		return newProblem(ctx, http.StatusConflict, "already_sent", err.Error())
	case errors.Is(err, ErrOutboxBusy):
		return newProblem(ctx, http.StatusConflict, "outbox_busy", err.Error())
	case errors.Is(err, ErrOutboxCalendar):
		return newProblem(ctx, http.StatusConflict, "calendar_message", err.Error())
	case errors.Is(err, ErrOutboxUnsubscribe):
		return newProblem(ctx, http.StatusConflict, "unsubscribe_message", err.Error())
	case errors.Is(err, ErrOutboxNotPendingApproval):
		return newProblem(ctx, http.StatusConflict, "outbox_not_pending_approval", err.Error())
	case errors.Is(err, ErrOutboxPendingApproval):
		return newProblem(ctx, http.StatusConflict, "outbox_pending_approval", err.Error())
	case errors.Is(err, ErrOutboxApprovalLimitReached):
		return newProblem(ctx, http.StatusTooManyRequests, "outbox_approval_limit_reached", err.Error())
	case errors.Is(err, ErrIdentityNotAllowed):
		return newProblem(ctx, http.StatusForbidden, "identity_not_allowed", err.Error())
	case errors.Is(err, ErrFolderMessagesMoving), errors.Is(err, ErrMessageMoving):
		return newProblem(ctx, http.StatusConflict, "mail_message_moving", err.Error())
	case errors.As(err, &rejected):
		return newProblem(ctx, http.StatusUnprocessableEntity, "smtp_rejected", rejected.Error())
	default:
		return mapMessageError(ctx, deps, err)
	}
}
