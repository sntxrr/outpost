package mail

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// A POP3 Mail Account keeps its mail in folders that exist only in Outpost.
// The server is a drop box: Outpost downloads from it and, as the User
// chooses, deletes from it. Local messages use UIDVALIDITY 1 and UIDs
// Outpost hands out, so the folder, triage, search and unified views work on
// them as on IMAP mail.

// localUIDValidity is the UIDVALIDITY of every message in a local folder.
const localUIDValidity = 1

// pop3LocalFolders are the folders every POP3 account starts with.
var pop3LocalFolders = []struct{ name, role string }{
	{"INBOX", RoleInbox},
	{"Sent", RoleSent},
	{"Drafts", RoleDrafts},
	{"Archive", RoleArchive},
	{"Trash", RoleTrash},
}

// isLocalAccount reports whether an account's folders live only in Outpost,
// so nothing is dialled to move, flag, delete or file its mail.
func isLocalAccount(protocol string) bool { return protocol == protocolPOP3 }

// localAccountTx reports whether accountID is a local (POP3) account.
func localAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (bool, error) {
	acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return isLocalAccount(acct.Protocol), nil
}

// presetProtocol is the incoming protocol of a provider preset.
func presetProtocol(provider string) string {
	if p, ok := LookupProviderPreset(provider); ok && p.Protocol != "" {
		return p.Protocol
	}
	return protocolIMAP
}

// ensureLocalFoldersTx creates the standard local folders an account lacks.
func (s *Service) ensureLocalFoldersTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	for _, f := range pop3LocalFolders {
		folderID, err := id.New(id.PrefixMailFolder)
		if err != nil {
			return err
		}
		_, err = q.CreateLocalMailFolder(ctx, sqlcgen.CreateLocalMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			ImapName:      f.name,
			DisplayName:   f.name,
			Role:          f.role,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			continue // already there
		}
		if err != nil {
			return err
		}
		if _, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   folderID,
			ParentID:     accountID,
			Op:           wsync.OpUpsert,
		}); err != nil {
			return err
		}
	}
	return nil
}

// localFolderByRole returns an account's folder with role.
func localFolderByRole(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, role string) (sqlcgen.MailFolder, error) {
	folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return sqlcgen.MailFolder{}, err
	}
	for _, f := range folders {
		if f.Role == role {
			return f, nil
		}
	}
	return sqlcgen.MailFolder{}, sql.ErrNoRows
}

// localMessage is a message to file into a local folder. Its raw bytes are
// already in the blob store, held from eviction by the caller.
type localMessage struct {
	raw        []byte
	blob       BlobMeta
	auth       TrustedAuthResult
	isRead     bool
	receivedAt time.Time
	sizeBytes  int64
}

// storeLocalMessageTx files m into a local folder with a pinned blob, since
// Outpost's copy may be the only one left. Its text goes into search through
// the mail_fts triggers. It returns the stored mail_messages row.
func (s *Service) storeLocalMessageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, folder sqlcgen.MailFolder, m localMessage) (sqlcgen.MailMessage, []string, error) {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
		WorkspaceID:     workspaceID,
		Sha256:          m.blob.SHA256,
		RawBytes:        m.blob.RawBytes,
		CompressedBytes: m.blob.CompressedBytes,
		Pinned:          1,
		LastAccessedAt:  nowStr,
		CreatedAt:       nowStr,
	}); err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	uid, err := q.NextLocalMailUID(ctx, sqlcgen.NextLocalMailUIDParams{WorkspaceID: workspaceID, FolderID: folder.ID})
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	parsed, _ := ParseMIME(m.raw)
	msgID, err := id.New(id.PrefixMessage)
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	receivedAt := m.receivedAt.UTC()
	sentAt := parsed.Date.UTC()
	var overrideSentAt string
	if !parsed.Date.IsZero() {
		overrideSentAt = sentAt.Format(time.RFC3339)
	}
	if parsed.Date.IsZero() {
		sentAt = receivedAt
	}
	var fromName, fromAddr string
	if len(parsed.From) > 0 {
		fromName, fromAddr = parsed.From[0].Name, parsed.From[0].Address
	}
	refs := parsed.References
	if refs == nil {
		refs = []string{}
	}
	atts := parsed.Attachments
	if atts == nil {
		atts = []MailAttachmentMeta{}
	}
	flags := []string{}
	if m.isRead {
		flags = []string{`\Seen`}
	}
	size := m.sizeBytes
	if size <= 0 {
		size = int64(len(m.raw))
	}
	toList := nonNilAddrs(parsed.To)
	sentAtStr := sentAt.Format(time.RFC3339)
	viewOverrideKey := ComputeViewOverrideKey(parsed.MessageID, fromAddr, toList, overrideSentAt, parsed.Subject, parsed.InReplyTo)
	purchaseRes := ClassifyPurchase(PurchaseClassificationInput{
		FromAddress:     fromAddr,
		Subject:         parsed.Subject,
		TextBody:        parsed.TextBody,
		ListID:          parsed.ListID,
		ListUnsubscribe: parsed.ListUnsubscribe,
		Attachments:     atts,
		Schema:          parsed.PurchaseSchema,
	})
	row, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
		ID:                    msgID,
		WorkspaceID:           workspaceID,
		MailAccountID:         accountID,
		FolderID:              folder.ID,
		Uidvalidity:           localUIDValidity,
		Uid:                   uid,
		MessageIDHeader:       parsed.MessageID,
		InReplyTo:             parsed.InReplyTo,
		ReferencesJson:        mustMarshalJSON(refs),
		Subject:               parsed.Subject,
		FromName:              fromName,
		FromAddress:           fromAddr,
		FromJson:              mustMarshalJSON(nonNilAddrs(parsed.From)),
		ToJson:                mustMarshalJSON(toList),
		CcJson:                mustMarshalJSON(nonNilAddrs(parsed.Cc)),
		BccJson:               mustMarshalJSON(nonNilAddrs(parsed.Bcc)),
		ReplyToJson:           mustMarshalJSON(nonNilAddrs(parsed.ReplyTo)),
		SentAt:                sentAtStr,
		ReceivedAt:            db.FormatTime(receivedAt),
		SizeBytes:             size,
		FlagsJson:             mustMarshalJSON(flags),
		IsRead:                boolToInt64(m.isRead),
		HasAttachments:        boolToInt64(len(atts) > 0),
		BodyStructureJson:     "",
		AttachmentsJson:       mustMarshalJSON(atts),
		Snippet:               parsed.Snippet,
		TextBody:              parsed.TextBody,
		HasHtml:               boolToInt64(parsed.HasHTML),
		RawBlobSha256:         m.blob.SHA256,
		BodyFetched:           1,
		AuthDmarcPass:         boolToInt64(m.auth.DMARCPass),
		AuthBimiSelector:      m.auth.BIMISelector,
		AuthSenderVerified:    boolToInt64(m.auth.SenderVerified),
		ListID:                parsed.ListID,
		ListUnsubscribe:       parsed.ListUnsubscribe,
		ListUnsubscribePost:   parsed.ListUnsubscribePost,
		ListUnsubscribeDkimOk: boolToInt64(m.auth.ListUnsubscribeDKIMOK),
		ListKey:               DeriveListKey(parsed.ListID, parsed.ListUnsubscribe, fromAddr),
		AutoSubmittedKind:     normalizeAutoSubmittedKind(parsed.AutoSubmittedKind),
		HasCalendarInvite:     boolToInt64(parsed.HasCalendarInvite),
		ViewOverrideKey:       viewOverrideKey,
		PurchaseBaseScore:     int64(purchaseRes.PurchaseBaseScore),
		ShippingBaseScore:     int64(purchaseRes.ShippingBaseScore),
		PurchaseKind:          purchaseRes.PurchaseKind,
		CreatedAt:             nowStr,
		UpdatedAt:             nowStr,
	})
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	var changedViews []string
	if !isRuleViewExcludedFolderRole(folder.Role) && row.IsDraft == 0 {
		changedViews, err = s.classifyAndSyncMessageViewsTx(ctx, q, workspaceID, row, folder.Role, nowStr)
		if err != nil {
			return sqlcgen.MailMessage{}, nil, err
		}
	}
	if err := s.onMessageBodyStoredTx(ctx, q, workspaceID, row.ID, parsed); err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	if err := s.threadMessagesTx(ctx, q, workspaceID, accountID, []string{row.ID}); err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
		UpdatedAt: nowStr, WorkspaceID: workspaceID, ID: folder.ID,
	}); err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	return row, changedViews, nil
}

func nonNilAddrs(a []MailAddress) []MailAddress {
	if a == nil {
		return []MailAddress{}
	}
	return a
}

// forgetLocalMessagesTx runs when messages of a local account are deleted
// for good (including Empty Trash and Empty Spam). Their POP3 records stay,
// so they never download again, and ask for deletion on the server when the
// account says to on emptying Trash or Spam.
// Blobs no other message uses are unpinned, so the cache can let them go.
func (s *Service) forgetLocalMessagesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, acct sqlcgen.MailAccount, msgs []sqlcgen.MailMessage) error {
	for _, m := range msgs {
		if err := q.ForgetMailPOP3Message(ctx, sqlcgen.ForgetMailPOP3MessageParams{
			WorkspaceID:   workspaceID,
			MailMessageID: m.ID,
			RequestDelete: boolToInt64(acct.Pop3DeleteOnEmptyTrash),
		}); err != nil {
			return err
		}
	}
	for _, m := range msgs {
		if m.RawBlobSha256 == "" {
			continue
		}
		n, err := q.CountMailBlobReferences(ctx, sqlcgen.CountMailBlobReferencesParams{WorkspaceID: workspaceID, Sha256: m.RawBlobSha256})
		if err != nil {
			return err
		}
		if n == 0 {
			if _, err := q.SetMailBlobPinned(ctx, sqlcgen.SetMailBlobPinnedParams{WorkspaceID: workspaceID, Sha256: m.RawBlobSha256, Pinned: 0}); err != nil {
				return err
			}
		}
	}
	return nil
}
