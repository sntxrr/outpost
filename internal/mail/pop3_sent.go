package mail

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// saveLocalSentCopy files a sent message into a local account's Sent folder,
// read. A POP3 server has no Sent folder, so Outpost's copy is the only one,
// whatever the account's saves-sent-mail setting says.
func (s *Service) saveLocalSentCopy(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailOutbox) (string, error) {
	if len(row.RawMessage) == 0 {
		return SentCopyFailed, errors.New("mail send: the message bytes are gone")
	}
	bs, err := s.BlobStore()
	if err != nil {
		return SentCopyPending, err
	}
	meta, release, err := s.putHeldBlob(bs, acct.WorkspaceID, row.RawMessage)
	if err != nil {
		return SentCopyPending, err
	}
	defer release()
	var change wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.ensureLocalFoldersTx(ctx, q, acct.WorkspaceID, acct.ID); err != nil {
			return err
		}
		sent, err := localFolderByRole(ctx, q, acct.WorkspaceID, acct.ID, RoleSent)
		if errors.Is(err, sql.ErrNoRows) {
			return errNoSentFolder
		}
		if err != nil {
			return err
		}
		if row.MessageIDHeader != "" {
			// An earlier attempt may have saved it before failing.
			dup, err := q.SentFolderHasMessageID(ctx, sqlcgen.SentFolderHasMessageIDParams{
				WorkspaceID: acct.WorkspaceID, FolderID: sent.ID, MessageIDHeader: row.MessageIDHeader,
			})
			if err != nil || dup {
				return err
			}
		}
		savedMsg, _, err := s.storeLocalMessageTx(ctx, q, acct.WorkspaceID, acct.ID, sent, localMessage{
			raw: row.RawMessage, blob: meta, isRead: true, receivedAt: s.clock.Now(),
		})
		if err != nil {
			return err
		}
		if err := s.linkSentFollowUpsTx(ctx, q, acct.WorkspaceID, acct.ID, []string{savedMsg.ID}, db.FormatTime(s.clock.Now().UTC())); err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  acct.WorkspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   sent.ID,
			ParentID:     acct.ID,
			Op:           wsync.OpUpsert,
		})
		return err
	})
	if errors.Is(err, errNoSentFolder) {
		return SentCopyFailed, err
	}
	if err != nil {
		return SentCopyPending, err
	}
	if change.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	if change.Seq != 0 {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return SentCopyAppended, nil
}
