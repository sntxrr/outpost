package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const draftAttachFromDrivePath = draftAttachmentsPath + "/from-drive"

// ErrDriveItemNotFile means the chosen Drive item is a folder, not a file.
var ErrDriveItemNotFile = errors.New("Only files can be attached. Send a folder as a Share Link instead.")

// DriveAttachmentTooLargeError reports that a Drive file exceeds either the
// per-file attachment limit or the account's message size limit, together with
// whether the caller can send it as a Share Link instead.
type DriveAttachmentTooLargeError struct {
	Err                error
	FileSizeBytes      int64
	LimitBytes         int64
	ShareLinkAvailable bool
}

func (e *DriveAttachmentTooLargeError) Error() string {
	if errors.Is(e.Err, ErrAttachmentTooLarge) {
		if e.ShareLinkAvailable {
			return "This file is larger than Outpost accepts as an attachment. Send it as a Share Link instead."
		}
		return ErrAttachmentTooLarge.Error()
	}
	if e.ShareLinkAvailable {
		return "This message would be larger than this account's mail server accepts. Send the file as a Share Link instead."
	}
	return ErrMessageTooLarge.Error()
}

func (e *DriveAttachmentTooLargeError) Unwrap() error { return e.Err }

// messageFramingBytes allows for the headers and MIME boundaries a sent
// message adds around its text and files.
const messageFramingBytes = 4 << 10

// messageTextEstimate is roughly what a draft's text takes in a sent
// message: its bodies and quote, with room for quoted-printable escapes
// and the plain-text copy derived from HTML, plus headers and framing.
func messageTextEstimate(d sqlcgen.MailDraft) int64 {
	text := int64(len(d.BodyText))
	if !d.PlainText {
		text += int64(len(d.BodyHtml) + len(d.QuoteHtml))
	}
	return text*3/2 + messageFramingBytes
}

func (s *Service) shareLinkAvailable() bool {
	if s.shares == nil {
		return false
	}
	cfg := s.Config()
	return cfg == nil || cfg.SharesEnabled
}

// AttachFromDrive copies a visible Drive file from the caller's Workspace into
// a draft's attachment store on the server. The stored bytes are a snapshot;
// later changes to the Drive file do not alter the draft. Size and count limits
// match uploaded attachments, and an oversized file fails before its bytes are
// read into memory.
func (s *Service) AttachFromDrive(ctx context.Context, workspaceID, userID, draftID, itemID string) (MailDraftAttachment, error) {
	if s.drive == nil {
		return MailDraftAttachment{}, ErrDriveUnavailable
	}
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftAttachment{}, ErrDraftNotFound
	}
	if !id.IsValid(id.PrefixItem, itemID) {
		return MailDraftAttachment{}, drive.ErrNotFound
	}

	fileLimit := s.MaxSimpleUploadBytes()
	var msgLimit, inlineDraftLimit, existingRegularEncoded, existingInlineRaw int64
	if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		draft, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, draft.MailAccountID)
		if err != nil {
			return err
		}
		rows, err := q.ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{
			WorkspaceID: workspaceID,
			DraftID:     draftID,
		})
		if err != nil {
			return err
		}
		if len(rows) >= maxDraftAttachments {
			return fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
		}
		msgLimit = s.messageLimit(acct.SmtpMaxMessageBytes)
		inlineDraftLimit = s.inlineDraftUploadLimit(acct.SmtpMaxMessageBytes)
		// Count the saved text too, so a file that fits on its own but not
		// with the message around it gets the Share Link offer now instead
		// of failing at Send.
		existingRegularEncoded = messageTextEstimate(draft)
		for _, r := range rows {
			if r.Inline {
				existingInlineRaw += r.SizeBytes
			} else {
				existingRegularEncoded += encodedAttachmentSize(r.SizeBytes)
			}
		}
		return nil
	}); err != nil {
		return MailDraftAttachment{}, err
	}

	item, err := s.drive.Get(ctx, workspaceID, itemID)
	if err != nil {
		return MailDraftAttachment{}, err
	}
	if item.Kind != "file" {
		return MailDraftAttachment{}, ErrDriveItemNotFile
	}

	content, err := s.drive.OpenContent(ctx, workspaceID, itemID)
	if err != nil {
		return MailDraftAttachment{}, err
	}
	tooLarge := func(base error, size, limit int64) error {
		return &DriveAttachmentTooLargeError{
			Err:                base,
			FileSizeBytes:      size,
			LimitBytes:         limit,
			ShareLinkAvailable: s.shareLinkAvailable(),
		}
	}
	if content.Size > fileLimit {
		_ = content.Reader.Close()
		return MailDraftAttachment{}, tooLarge(ErrAttachmentTooLarge, content.Size, fileLimit)
	}
	if existingRegularEncoded+encodedAttachmentSize(content.Size) > msgLimit {
		_ = content.Reader.Close()
		return MailDraftAttachment{}, tooLarge(ErrMessageTooLarge, content.Size, msgLimit)
	}
	if existingInlineRaw > 0 && existingRegularEncoded+encodedAttachmentSize(content.Size)+existingInlineRaw > inlineDraftLimit {
		_ = content.Reader.Close()
		return MailDraftAttachment{}, tooLarge(ErrMessageTooLarge, content.Size, inlineDraftLimit)
	}

	data, readErr := io.ReadAll(io.LimitReader(content.Reader, fileLimit+1))
	_ = content.Reader.Close()
	if readErr != nil {
		return MailDraftAttachment{}, readErr
	}
	actualSize := int64(len(data))
	if actualSize != content.Size && actualSize <= fileLimit {
		// The file changed in place while it was read: never store a
		// truncated copy as a good one.
		return MailDraftAttachment{}, drive.ErrContentChanged
	}
	if actualSize > fileLimit {
		return MailDraftAttachment{}, tooLarge(ErrAttachmentTooLarge, actualSize, fileLimit)
	}
	if existingRegularEncoded+encodedAttachmentSize(actualSize) > msgLimit {
		return MailDraftAttachment{}, tooLarge(ErrMessageTooLarge, actualSize, msgLimit)
	}
	if existingInlineRaw > 0 && existingRegularEncoded+encodedAttachmentSize(actualSize)+existingInlineRaw > inlineDraftLimit {
		return MailDraftAttachment{}, tooLarge(ErrMessageTooLarge, actualSize, inlineDraftLimit)
	}

	att, err := s.UploadDraftAttachment(ctx, workspaceID, userID, draftID, AttachmentUpload{
		Filename: content.Name,
		Inline:   false,
		Data:     data,
	})
	if err != nil {
		if errors.Is(err, ErrAttachmentTooLarge) {
			return MailDraftAttachment{}, tooLarge(ErrAttachmentTooLarge, actualSize, fileLimit)
		}
		if errors.Is(err, ErrMessageTooLarge) {
			return MailDraftAttachment{}, tooLarge(ErrMessageTooLarge, actualSize, msgLimit)
		}
		return MailDraftAttachment{}, err
	}
	return att, nil
}
