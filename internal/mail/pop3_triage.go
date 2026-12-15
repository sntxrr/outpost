package mail

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Triage on a local account (POP3) changes only Outpost's own rows: a move
// files the message into the destination folder under a fresh local UID,
// a delete forgets it, and a flag change is done once stored. No job dials
// the server for any of them.

// localAccount returns the message's account when its folders exist only in
// Outpost, or nil for an IMAP account.
func (r *triageRun) localAccount(ctx context.Context, accountID string) (*sqlcgen.MailAccount, error) {
	if r.local == nil {
		r.local = map[string]*sqlcgen.MailAccount{}
	}
	if acct, ok := r.local[accountID]; ok {
		return acct, nil
	}
	row, err := r.q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: r.ws, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		r.local[accountID] = nil
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var acct *sqlcgen.MailAccount
	if isLocalAccount(row.Protocol) {
		acct = &row
	}
	r.local[accountID] = acct
	return acct, nil
}

// moveLocal files a local message into dest at once, returning true when the
// row moved.
func (r *triageRun) moveLocal(ctx context.Context, m sqlcgen.MailMessage, dest sqlcgen.MailFolder, markRead, clearFlag, recordHistory bool) (bool, error) {
	uid, err := r.q.NextLocalMailUID(ctx, sqlcgen.NextLocalMailUIDParams{WorkspaceID: r.ws, FolderID: dest.ID})
	if err != nil {
		return false, err
	}
	n, err := r.q.SetMailMessageLocation(ctx, sqlcgen.SetMailMessageLocationParams{
		FolderID:        dest.ID,
		Uidvalidity:     localUIDValidity,
		Uid:             uid,
		UpdatedAt:       r.nowStr,
		WorkspaceID:     r.ws,
		ID:              m.ID,
		FromFolderID:    m.FolderID,
		FromUidvalidity: m.Uidvalidity,
		FromUid:         m.Uid,
	})
	if err != nil || n == 0 {
		return false, err
	}
	if !isViewExcludedFolderRole(dest.Role) && m.IsDraft == 0 {
		movedMsg := m
		movedMsg.FolderID = dest.ID
		if _, err := r.s.classifyAndSyncMessageViewsTx(ctx, r.q, r.ws, movedMsg, r.nowStr); err != nil {
			return false, err
		}
	}
	var historyID int64
	if recordHistory {
		historyID, err = recordManualMoveHistoryTx(ctx, r.q, r.ws, m, dest.ID, r.nowStr)
		if err != nil {
			return false, err
		}
	}
	r.noteMove(m, historyID)
	version, err := r.applyMoveLocalFlags(ctx, m, markRead, clearFlag)
	if err != nil {
		return false, err
	}
	r.touch(m.MailAccountID, m.FolderID, dest.ID)
	if err := r.record(ctx, m.ID, dest.ID, version, wsync.OpUpsert); err != nil {
		return false, err
	}
	return true, nil
}
