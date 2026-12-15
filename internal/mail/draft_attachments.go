package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Files and inline images on a draft.
//
// An upload is stored at once, staged (attached = 0), without touching the
// draft's version, so autosave never conflicts with it. The next draft save
// attaches it: a file when the save lists it, an inline image when the body
// shows it. Only attached rows are sent. The bytes stay while the draft, or an
// Outbox entry that can still come back as the draft, exists; triggers in the
// migration remove them after that.

const (
	// maxDraftAttachments bounds the stored rows of one draft, staged ones
	// included, so many small uploads can't fill the disk.
	maxDraftAttachments  = 100
	draftAttachmentsPath = mailDraftsPath + "/{id}/attachments"
)

var (
	// ErrDraftAttachmentNotFound indicates no such file on the draft.
	ErrDraftAttachmentNotFound = errors.New("Attachment not found.")
	// ErrAttachmentTooLarge indicates one file over the upload limit.
	ErrAttachmentTooLarge = errors.New("This file is larger than Outpost accepts as an attachment.")
	// ErrMessageTooLarge indicates a message larger than the account's mail
	// server accepts.
	ErrMessageTooLarge = errors.New("This message is larger than this account's mail server accepts. Remove an attachment to send it.")
)

// MailDraftAttachment is a file or inline image stored on a draft.
type MailDraftAttachment struct {
	ID          string `json:"id" doc:"Attachment identifier (att_...)."`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	Inline      bool   `json:"inline" doc:"An image shown in the body. It is sent when body_html shows content_url, and never in plain text."`
	Width       int    `json:"width,omitempty" doc:"Natural display width in pixels for image attachments (adjusted for EXIF orientation)."`
	Height      int    `json:"height,omitempty" doc:"Natural display height in pixels for image attachments (adjusted for EXIF orientation)."`
	Animated    bool   `json:"animated,omitempty" doc:"True when an image attachment is animated (for example an animated GIF or WebP)."`
	// SourcePartID names the part of the forwarded message this file came from.
	SourcePartID string `json:"source_part_id,omitempty" doc:"A forwarded file: its part_id in the message being forwarded."`
	ContentURL   string `json:"content_url" doc:"Where the composer loads the bytes. An inline image's <img src> in body_html."`
}

// DraftAttachmentRef is one file a draft save lists: an upload by its id, or a
// file of the message being forwarded by its part_id.
type DraftAttachmentRef struct {
	ID           string `json:"id,omitempty" maxLength:"64" doc:"An uploaded file on this draft (att_...)."`
	SourcePartID string `json:"source_part_id,omitempty" maxLength:"8" doc:"Forwarding: a file of the forwarded message, by the part_id the reply seed lists."`
}

// AttachmentUpload is one file the composer sends.
type AttachmentUpload struct {
	Filename    string
	ContentType string
	Inline      bool
	Data        []byte
}

func draftAttachmentURL(draftID, attachmentID string) string {
	return mailDraftsPath + "/" + draftID + "/attachments/" + attachmentID
}

// encodedAttachmentSize is what a file of n bytes takes in a sent message:
// base64 writes every 57 bytes as a 76-character line and a line break.
func encodedAttachmentSize(n int64) int64 {
	return (n + 56) / 57 * 78
}

// MaxSimpleUploadBytes is the largest single upload, as /me/capabilities
// advertises it.
func (s *Service) MaxSimpleUploadBytes() int64 {
	if cfg := s.Config(); cfg != nil && cfg.DriveMaxSimpleUploadBytes > 0 {
		return cfg.DriveMaxSimpleUploadBytes
	}
	return drive.MaxSimpleUploadBytes
}

// messageHeadroomBytes is the room left for the text and headers when the
// limit comes from the upload limit.
const messageHeadroomBytes = 1 << 20

// messageLimit is the largest message the account can send: its SMTP
// server's SIZE once known. Until then it is a message holding one file as
// large as the upload limit, so that file always fits; the first send
// learns the real SIZE.
func (s *Service) messageLimit(smtpMaxMessageBytes int64) int64 {
	if smtpMaxMessageBytes > 0 {
		return smtpMaxMessageBytes
	}
	return encodedAttachmentSize(s.MaxSimpleUploadBytes()) + messageHeadroomBytes
}

// inlineDraftUploadLimit relaxes the raw inline-image draft upload cap to 2x
// the account's SMTP message limit because resized inline images are downscaled
// before SMTP submission.
func (s *Service) inlineDraftUploadLimit(smtpMaxMessageBytes int64) int64 {
	return 2 * s.messageLimit(smtpMaxMessageBytes)
}

// composeImageTypes are the image types a body may show. They are checked
// against the bytes, not the name.
var composeImageTypes = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true}

func attachmentTypeFor(filename, declared string, data []byte) string {
	t := cleanAttachmentType(declared)
	if t == "application/octet-stream" {
		if byExt := mime.TypeByExtension(strings.ToLower(path.Ext(filename))); byExt != "" {
			t = cleanAttachmentType(byExt)
		}
	}
	if t == "application/octet-stream" {
		if sniffed := cleanAttachmentType(http.DetectContentType(data)); composeImageTypes[sniffed] || sniffed == "application/pdf" {
			t = sniffed
		}
	}
	return t
}

func attachmentFromInfo(r sqlcgen.ListMailDraftAttachmentInfoRow) MailDraftAttachment {
	return MailDraftAttachment{
		ID: r.ID, Filename: r.Filename, ContentType: r.ContentType, SizeBytes: r.SizeBytes, Inline: r.Inline,
		Width: int(r.Width), Height: int(r.Height), Animated: r.Animated,
		SourcePartID: r.SourcePartID, ContentURL: draftAttachmentURL(r.DraftID, r.ID),
	}
}

// attachedFilesTx lists what the draft sends: its attached files and the
// inline images its body shows.
func attachedFilesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, draftID string) ([]MailDraftAttachment, error) {
	rows, err := q.ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{WorkspaceID: workspaceID, DraftID: draftID})
	if err != nil {
		return nil, err
	}
	out := []MailDraftAttachment{}
	for _, r := range rows {
		if r.Attached {
			out = append(out, attachmentFromInfo(r))
		}
	}
	return out, nil
}

// withAttachmentsTx fills in the draft's attachments.
func withAttachmentsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, d MailDraftResource) (MailDraftResource, error) {
	atts, err := attachedFilesTx(ctx, q, workspaceID, d.ID)
	if err != nil {
		return d, err
	}
	d.Attachments = atts
	return d, nil
}

// UploadDraftAttachment stores a file on a draft, staged until a save
// attaches it. One file may be up to the upload limit, and every file on the
// draft together, as sent, up to what the account's mail server accepts.
func (s *Service) UploadDraftAttachment(ctx context.Context, workspaceID, userID, draftID string, in AttachmentUpload) (MailDraftAttachment, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftAttachment{}, ErrDraftNotFound
	}
	if int64(len(in.Data)) > s.MaxSimpleUploadBytes() {
		return MailDraftAttachment{}, ErrAttachmentTooLarge
	}
	filename := cleanAttachmentFilename(in.Filename)
	contentType := attachmentTypeFor(filename, in.ContentType, in.Data)
	var imgMeta inlineImageMeta
	if in.Inline {
		// An inline image must be an image the browser shows safely, whatever
		// it claims to be.
		sniffed := cleanAttachmentType(http.DetectContentType(in.Data))
		if !composeImageTypes[sniffed] {
			return MailDraftAttachment{}, fmt.Errorf("%w: only PNG, JPEG, GIF and WebP images can go in the message body", ErrInvalidDraft)
		}
		contentType = sniffed
		imgMeta = inspectDraftImage(in.Data, sniffed)
	} else if sniffed := cleanAttachmentType(http.DetectContentType(in.Data)); composeImageTypes[sniffed] {
		imgMeta = inspectDraftImage(in.Data, sniffed)
	}
	var out MailDraftAttachment
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
		rows, err := q.ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{WorkspaceID: workspaceID, DraftID: draftID})
		if err != nil {
			return err
		}
		if len(rows) >= maxDraftAttachments {
			return fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
		}
		// Staged rows count too, so the files stored for one draft never
		// exceed the draft caps. Regular attachments never downscale and stay
		// within 1x the SMTP message limit; raw inline images allow up to 2x
		// the account's SMTP message limit.
		var regularEncoded, inlineRaw int64
		for _, r := range rows {
			if r.Inline {
				inlineRaw += r.SizeBytes
			} else {
				regularEncoded += encodedAttachmentSize(r.SizeBytes)
			}
		}
		if in.Inline {
			inlineRaw += int64(len(in.Data))
		} else {
			regularEncoded += encodedAttachmentSize(int64(len(in.Data)))
		}
		msgLimit := s.messageLimit(acct.SmtpMaxMessageBytes)
		if regularEncoded > msgLimit {
			return ErrMessageTooLarge
		}
		if inlineRaw > 0 && regularEncoded+inlineRaw > s.inlineDraftUploadLimit(acct.SmtpMaxMessageBytes) {
			return ErrMessageTooLarge
		}
		attID, err := id.New(id.PrefixMailAttachment)
		if err != nil {
			return err
		}
		row, err := q.CreateMailDraftAttachment(ctx, sqlcgen.CreateMailDraftAttachmentParams{
			ID: attID, WorkspaceID: workspaceID, DraftID: draftID, Position: int64(len(rows)),
			Inline: in.Inline, Filename: filename, ContentType: contentType, SizeBytes: int64(len(in.Data)),
			Width: int64(imgMeta.Width), Height: int64(imgMeta.Height), Animated: imgMeta.Animated,
			Data: in.Data, CreatedAt: db.FormatTime(s.clock.Now().UTC()),
		})
		if err != nil {
			return err
		}
		out = attachmentFromInfo(sqlcgen.ListMailDraftAttachmentInfoRow(row))
		return nil
	})
	return out, err
}

// DraftAttachmentContent is one stored file, to serve to the composer.
type DraftAttachmentContent struct {
	MailDraftAttachment
	Data []byte
}

// GetDraftAttachment returns one file of a draft with its bytes.
func (s *Service) GetDraftAttachment(ctx context.Context, workspaceID, draftID, attachmentID string) (DraftAttachmentContent, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) || !id.IsValid(id.PrefixMailAttachment, attachmentID) {
		return DraftAttachmentContent{}, ErrDraftAttachmentNotFound
	}
	row, err := s.store.Queries().GetMailDraftAttachment(ctx, sqlcgen.GetMailDraftAttachmentParams{
		WorkspaceID: workspaceID, DraftID: draftID, ID: attachmentID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return DraftAttachmentContent{}, ErrDraftAttachmentNotFound
	}
	if err != nil {
		return DraftAttachmentContent{}, err
	}
	return DraftAttachmentContent{
		MailDraftAttachment: MailDraftAttachment{
			ID: row.ID, Filename: row.Filename, ContentType: row.ContentType, SizeBytes: row.SizeBytes, Inline: row.Inline,
			Width: int(row.Width), Height: int(row.Height), Animated: row.Animated,
			SourcePartID: row.SourcePartID, ContentURL: draftAttachmentURL(row.DraftID, row.ID),
		},
		Data: row.Data,
	}, nil
}

// forwardedPart is a file of the forwarded message, read before the save's
// transaction because it may have to be downloaded from the mail server.
type forwardedPart struct {
	filename, contentType string
	data                  []byte
}

// readForwardedParts reads the files of the forwarded message that refs
// names and the draft does not hold yet. Only a forward may list them, and
// only files of the message it forwards, read in the draft's own Workspace.
func (s *Service) readForwardedParts(ctx context.Context, workspaceID, draftID, sourceMessageID, sourceKind string, refs []DraftAttachmentRef, limit int64) (map[string]forwardedPart, error) {
	held := map[string]bool{}
	if draftID != "" {
		rows, err := s.store.Queries().ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{WorkspaceID: workspaceID, DraftID: draftID})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if r.SourcePartID != "" && r.SourceMessageID == sourceMessageID {
				held[r.SourcePartID] = true
			}
		}
	}
	out := map[string]forwardedPart{}
	for _, ref := range refs {
		if ref.SourcePartID == "" || held[ref.SourcePartID] {
			continue
		}
		if _, done := out[ref.SourcePartID]; done {
			continue
		}
		if sourceKind != "forward" || sourceMessageID == "" {
			return nil, fmt.Errorf("%w: only a forward can attach the files of another message", ErrInvalidDraft)
		}
		part, err := s.OpenMessagePart(ctx, workspaceID, sourceMessageID, ref.SourcePartID)
		if errors.Is(err, ErrPartNotFound) || errors.Is(err, ErrMessageNotFound) {
			return nil, fmt.Errorf("%w: a forwarded file is no longer in the message", ErrInvalidDraft)
		}
		if err != nil {
			return nil, err
		}
		if part.Size > limit {
			_ = part.Close()
			return nil, ErrMessageTooLarge
		}
		data, err := io.ReadAll(io.LimitReader(part.File, limit+1))
		_ = part.Close()
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > limit {
			return nil, ErrMessageTooLarge
		}
		filename := cleanAttachmentFilename(part.Filename)
		out[ref.SourcePartID] = forwardedPart{filename: filename, contentType: attachmentTypeFor(filename, part.ContentType, data), data: data}
	}
	return out, nil
}

// forwardedPartsFor reads, before a save's transaction, the forwarded files
// refs names. draftID is empty for a new draft, whose source comes from the
// save itself; an existing draft keeps the source it was created with.
func (s *Service) forwardedPartsFor(ctx context.Context, workspaceID, draftID, accountID, sourceMessageID, sourceKind string, refs *[]DraftAttachmentRef) (map[string]forwardedPart, error) {
	if refs == nil || !slices.ContainsFunc(*refs, func(r DraftAttachmentRef) bool { return r.SourcePartID != "" }) {
		return nil, nil
	}
	q := s.store.Queries()
	if draftID != "" {
		draft, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrDraftNotFound
		}
		if err != nil {
			return nil, err
		}
		sourceMessageID, sourceKind = draft.SourceMessageID, draft.SourceKind
	}
	acct, err := requireAccountTx(ctx, q, workspaceID, accountID)
	if err != nil {
		return nil, err
	}
	return s.readForwardedParts(ctx, workspaceID, draftID, sourceMessageID, sourceKind, *refs, s.messageLimit(acct.SmtpMaxMessageBytes))
}

// draftSendText is a plain-text draft's text as sent, with the quoted
// original below it.
func draftSendText(d sqlcgen.MailDraft) string {
	if !d.PlainText || strings.TrimSpace(d.QuoteHtml) == "" {
		return d.BodyText
	}
	_, quote := composeBody(d.QuoteHtml)
	return d.BodyText + "\n\n" + quote
}

// placeAttachmentsTx makes the draft's stored files match a save. refs nil
// keeps the files as they are; otherwise the listed files are attached in
// that order and the attached files not listed are deleted. Inline images are
// attached when bodyHTML shows them, and never in plain text. Uploads no save
// has listed yet stay staged.
func (s *Service) placeAttachmentsTx(
	ctx context.Context, q *sqlcgen.Queries, workspaceID string, draft sqlcgen.MailDraft, acct sqlcgen.MailAccount,
	refList *[]DraftAttachmentRef, forwarded map[string]forwardedPart,
) error {
	var refs []DraftAttachmentRef
	if refList != nil {
		refs = *refList
		if refs == nil {
			refs = []DraftAttachmentRef{}
		}
	}
	rows, err := q.ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{WorkspaceID: workspaceID, DraftID: draft.ID})
	if err != nil {
		return err
	}
	byID := map[string]sqlcgen.ListMailDraftAttachmentInfoRow{}
	byPart := map[string]string{}
	for _, r := range rows {
		byID[r.ID] = r
		if r.SourcePartID != "" && r.SourceMessageID == draft.SourceMessageID {
			byPart[r.SourcePartID] = r.ID
		}
	}
	place := func(attID string, attached bool, position int64) error {
		return q.SetMailDraftAttachmentPlace(ctx, sqlcgen.SetMailDraftAttachmentPlaceParams{
			Attached: attached, Position: position, WorkspaceID: workspaceID, DraftID: draft.ID, ID: attID,
		})
	}
	if refs != nil {
		if len(refs) > maxDraftAttachments {
			return fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
		}
		listed := map[string]bool{}
		for i, ref := range refs {
			attID := ref.ID
			if attID == "" && ref.SourcePartID != "" {
				attID = byPart[ref.SourcePartID]
				if attID == "" {
					part, ok := forwarded[ref.SourcePartID]
					if !ok {
						return fmt.Errorf("%w: a forwarded file is no longer in the message", ErrInvalidDraft)
					}
					if attID, err = id.New(id.PrefixMailAttachment); err != nil {
						return err
					}
					if _, err := q.CreateMailDraftAttachment(ctx, sqlcgen.CreateMailDraftAttachmentParams{
						ID: attID, WorkspaceID: workspaceID, DraftID: draft.ID, Position: int64(i),
						Filename: part.filename, ContentType: part.contentType, SizeBytes: int64(len(part.data)), Data: part.data,
						SourceMessageID: draft.SourceMessageID, SourcePartID: ref.SourcePartID,
						CreatedAt: db.FormatTime(s.clock.Now().UTC()),
					}); err != nil {
						return err
					}
					byPart[ref.SourcePartID] = attID
					byID[attID] = sqlcgen.ListMailDraftAttachmentInfoRow{ID: attID}
				}
			}
			row, ok := byID[attID]
			if !ok || row.Inline {
				return fmt.Errorf("%w: an attachment is not on this draft", ErrInvalidDraft)
			}
			if listed[attID] {
				continue
			}
			listed[attID] = true
			if err := place(attID, true, int64(i)); err != nil {
				return err
			}
		}
		for _, r := range rows {
			if !r.Inline && r.Attached && !listed[r.ID] {
				if err := q.DeleteMailDraftAttachment(ctx, sqlcgen.DeleteMailDraftAttachmentParams{WorkspaceID: workspaceID, DraftID: draft.ID, ID: r.ID}); err != nil {
					return err
				}
			}
		}
	}
	for _, r := range rows {
		if !r.Inline {
			continue
		}
		shown := !draft.PlainText && strings.Contains(draft.BodyHtml, draftAttachmentURL(draft.ID, r.ID))
		if shown != r.Attached {
			if err := place(r.ID, shown, r.Position); err != nil {
				return err
			}
		}
	}
	if len(forwarded) == 0 {
		return nil
	}
	// Forwarded files are stored here, not uploaded, so count them again. Their
	// size is not checked: a forward too large to send still saves, so the
	// note is kept, and the send refuses it until a file is removed.
	stored, err := q.ListMailDraftAttachmentInfo(ctx, sqlcgen.ListMailDraftAttachmentInfoParams{WorkspaceID: workspaceID, DraftID: draft.ID})
	if err != nil {
		return err
	}
	if len(stored) > maxDraftAttachments {
		return fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
	}
	return nil
}

// outgoingPartsTx returns what a draft sends: its attached files, and the
// inline images its body shows, each under the address the body uses.
func outgoingPartsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, draftID string) (files, inline []OutgoingPart, err error) {
	rows, err := q.ListAttachedMailDraftAttachments(ctx, sqlcgen.ListAttachedMailDraftAttachmentsParams{WorkspaceID: workspaceID, DraftID: draftID})
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		p := OutgoingPart{Filename: r.Filename, ContentType: r.ContentType, Data: r.Data, Animated: r.Animated}
		if r.Inline {
			p.Source = draftAttachmentURL(draftID, r.ID)
			inline = append(inline, p)
		} else {
			files = append(files, p)
		}
	}
	return files, inline, nil
}

// recordSMTPMaxMessageBytes keeps the largest message the account's SMTP
// server last said it accepts, so the composer warns before a send fails.
func (s *Service) recordSMTPMaxMessageBytes(ctx context.Context, workspaceID, accountID string, size int64) {
	if size <= 0 {
		return
	}
	_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailAccountSMTPMaxMessageBytes(ctx, sqlcgen.SetMailAccountSMTPMaxMessageBytesParams{
			SmtpMaxMessageBytes: size, WorkspaceID: workspaceID, ID: accountID,
		})
	})
}

// forwardedFiles lists the files a forward of a message starts with: its
// attachments, without the images its body shows.
func forwardedFiles(kind, attachmentsJSON string) []MailAttachmentMeta {
	out := []MailAttachmentMeta{}
	if kind != ReplyKindForward {
		return out
	}
	for _, a := range decodeAttachmentSlice(attachmentsJSON) {
		if !a.Inline && a.PartID != "" {
			out = append(out, a)
		}
	}
	return out
}
