package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Folder management: the User creates, renames and deletes folders on the
// mail server from the sidebar.
//
// Each change runs while the request waits, on the account's one command
// connection (connslot.go), so it queues behind a running sync and no sync
// can list the folders halfway through it. The server answers first; the
// local rows change only after it agreed.
//
//   - Rename keeps the folder's ID, UIDVALIDITY and messages and renames the
//     folders under it, as the server does. The next sync opens the folder
//     under its new name and, when the server kept UIDVALIDITY (RFC 3501
//     requires it), only fetches what changed. A server that changes
//     UIDVALIDITY on rename gets the ordinary full refresh of that folder.
//   - Delete only removes an empty folder with no folders under it. A folder
//     that still holds mail on the server, or mail still moving into it, is
//     refused with how many messages are left, so a delete never takes mail
//     with it.
//   - Special-use folders (Inbox, Sent, Drafts, Archive, Trash, Spam,
//     Snoozed), and folders that hold one, are never renamed or deleted.

var (
	// ErrInvalidFolderName rejects a name the server cannot take as one folder.
	ErrInvalidFolderName = errors.New("Enter a folder name.")
	// ErrFolderProtected rejects renaming or deleting a special-use folder.
	ErrFolderProtected = errors.New("Inbox, Sent, Drafts, Archive, Trash, Spam and Snoozed folders, and folders that hold them, can't be renamed or deleted.")
	// ErrFolderExists means the account already has a folder by that name.
	ErrFolderExists = errors.New("A folder with that name already exists.")
	// ErrFolderHasChildren rejects deleting a folder that has folders under it.
	ErrFolderHasChildren = errors.New("This folder has folders inside it. Delete or move those first.")
	// ErrFolderCannotEmpty rejects emptying a folder other than Drafts, Trash or Spam.
	ErrFolderCannotEmpty = errors.New("Only Drafts, Trash and Spam folders can be emptied.")
	// ErrFolderMessagesMoving rejects emptying a folder while messages are still moving into it.
	ErrFolderMessagesMoving = errors.New("Messages are still moving into this folder. Try again in a moment.")
	// ErrMailAccountNeedsReconnect means the account must be reconnected in
	// Mail settings before Outpost changes anything on its server.
	ErrMailAccountNeedsReconnect = errors.New("Reconnect this Mail Account in Mail settings before changing its folders.")
)

// EmptyMailFolderResult reports what emptying a Drafts, Trash or Spam folder
// removed locally (and queued for permanent server deletion on IMAP accounts).
type EmptyMailFolderResult struct {
	Folder              MailFolderResource `json:"folder" doc:"The folder with its updated counts."`
	DeletedCount        int64              `json:"deleted_count" doc:"How many messages or drafts were removed from the folder."`
	DiscardedDraftIDs   []string           `json:"discarded_draft_ids,omitempty" doc:"Outpost drafts (drf_...) discarded when emptying a Drafts folder."`
	DiscardedMessageIDs []string           `json:"discarded_message_ids,omitempty" doc:"Synced remote draft messages (msg_...) discarded when emptying a Drafts folder."`
}

// FolderNotEmptyError rejects deleting a folder that still holds mail.
type FolderNotEmptyError struct {
	Count  int64
	Moving bool
}

func (e *FolderNotEmptyError) Error() string {
	if e.Moving {
		return "Messages are still moving into this folder. Try again when they arrive."
	}
	if e.Count == 1 {
		return "This folder still has 1 message. Move it to another folder or Trash first."
	}
	return fmt.Sprintf("This folder still has %d messages. Move them to another folder or Trash first.", e.Count)
}

// FolderServerError carries the mail server's refusal of a folder change.
type FolderServerError struct{ Text string }

func (e *FolderServerError) Error() string {
	if e.Text == "" {
		return "The mail server refused the folder change."
	}
	return "The mail server refused the folder change: " + e.Text
}

// maxFolderNameRunes bounds one folder name segment.
const maxFolderNameRunes = 200

// CreateFolderParams is a request to create one folder.
type CreateFolderParams struct {
	AccountID      string
	Name           string
	ParentFolderID string
	// Method, Path and IdempotencyKey identify a retried request.
	Method, Path, IdempotencyKey string
}

// cleanFolderName trims name and rejects what one folder name segment cannot
// hold: the hierarchy delimiter, LIST wildcards and control characters.
func cleanFolderName(name, delimiter string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", ErrInvalidFolderName
	}
	if !utf8.ValidString(name) || utf8.RuneCountInString(name) > maxFolderNameRunes {
		return "", fmt.Errorf("%w Use up to %d characters.", ErrInvalidFolderName, maxFolderNameRunes)
	}
	if delimiter != "" && strings.Contains(name, delimiter) {
		return "", fmt.Errorf("%w A folder name can't contain %q.", ErrInvalidFolderName, delimiter)
	}
	for _, r := range name {
		if r == '%' || r == '*' {
			return "", fmt.Errorf("%w A folder name can't contain %% or *.", ErrInvalidFolderName)
		}
		if unicode.IsControl(r) {
			return "", fmt.Errorf("%w A folder name can't contain control characters.", ErrInvalidFolderName)
		}
	}
	return name, nil
}

// folderProtected reports whether f, or a folder under it, holds a role.
func folderProtected(f sqlcgen.MailFolder, all []sqlcgen.MailFolder) bool {
	if isInboxName(f.ImapName) || f.Role != "" || f.DetectedRole != "" {
		return true
	}
	prefix := f.ImapName + f.Delimiter
	for _, other := range all {
		if f.Delimiter != "" && strings.HasPrefix(other.ImapName, prefix) && (other.Role != "" || other.DetectedRole != "") {
			return true
		}
	}
	return false
}

// folderManageTarget loads the account and, when folderID is set, the
// folder, checking both belong to the caller's Workspace.
func (s *Service) folderManageTarget(ctx context.Context, workspaceID, userID, accountID, folderID string) (sqlcgen.MailAccount, sqlcgen.MailFolder, error) {
	q := s.store.Queries()
	if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
	}
	var folder sqlcgen.MailFolder
	if folderID != "" {
		f, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: folderID})
		if errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrFolderNotFound
		}
		if err != nil {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
		}
		if accountID != "" && f.MailAccountID != accountID {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrFolderNotFound
		}
		folder = f
		accountID = f.MailAccountID
	}
	acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrAccountNotFound
	}
	if err != nil {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
	}
	if !isLocalAccount(acct.Protocol) && (acct.CredentialCipher == "" || acct.State == accountStatePaused) {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrMailAccountNeedsReconnect
	}
	return acct, folder, nil
}

// withFolderSession runs fn on the account's command connection. The
// folder rows fn reads are current: no sync runs while it holds the slot.
func (s *Service) withFolderSession(ctx context.Context, workspaceID, accountID string, fn func(ctx context.Context, sess *triageSession) error) error {
	sess, ctx, closeFn, err := s.openTriageSession(ctx, workspaceID, accountID)
	if err != nil {
		return err
	}
	if sess == nil {
		return ErrAccountNotFound
	}
	defer closeFn()
	return fn(ctx, sess)
}

// folderServerError turns the server's NO into the error the User sees.
func folderServerError(err error) error {
	var imapErr *imap.Error
	if !errors.As(err, &imapErr) {
		return err
	}
	switch imapErr.Code {
	case imap.ResponseCodeAlreadyExists:
		return ErrFolderExists
	case imap.ResponseCodeNonExistent:
		return ErrFolderNotFound
	}
	return &FolderServerError{Text: imapErr.Text}
}

// accountDelimiter picks the hierarchy delimiter for a new top-level
// folder: the server's personal namespace when it says, else the one its
// folders use.
func accountDelimiter(folders []sqlcgen.MailFolder, ns *imap.NamespaceDescriptor) string {
	if ns != nil && ns.Delim != 0 {
		return string(ns.Delim)
	}
	for _, f := range folders {
		if isInboxName(f.ImapName) && f.Delimiter != "" {
			return f.Delimiter
		}
	}
	for _, f := range folders {
		if f.Delimiter != "" {
			return f.Delimiter
		}
	}
	return "/"
}

// CreateFolder creates a folder on the server, at the top of the account or
// under ParentFolderID, and records it.
func (s *Service) CreateFolder(ctx context.Context, workspaceID, userID string, p CreateFolderParams) (MailFolderResource, error) {
	idemKey, validKey := parseIdempotencyKey(p.IdempotencyKey)
	if !validKey {
		return MailFolderResource{}, ErrInvalidIdempotencyKey
	}
	accountID := strings.TrimSpace(p.AccountID)
	if accountID == "" {
		return MailFolderResource{}, ErrAccountNotFound
	}
	parentID := strings.TrimSpace(p.ParentFolderID)
	acct, parent, err := s.folderManageTarget(ctx, workspaceID, userID, accountID, parentID)
	if err != nil {
		return MailFolderResource{}, err
	}
	if parentID != "" {
		if _, err := cleanFolderName(p.Name, parent.Delimiter); err != nil {
			return MailFolderResource{}, err
		}
	} else if _, err := cleanFolderName(p.Name, ""); err != nil {
		return MailFolderResource{}, err
	}

	var retry *driveSave
	if idemKey != "" {
		raw, err := json.Marshal([3]string{acct.ID, parentID, strings.TrimSpace(p.Name)})
		if err != nil {
			return MailFolderResource{}, err
		}
		digest := sha256.Sum256(raw)
		retry = &driveSave{hash: hex.EncodeToString(digest[:]), key: sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: workspaceID, Method: p.Method, Path: p.Path, Key: idemKey,
		}}
	}

	var out MailFolderResource
	// A retry of a create that already finished gets its answer without a
	// connection to the server.
	if found, err := s.replayDriveSave(ctx, userID, retry, &out); err != nil || found {
		return out, err
	}
	if isLocalAccount(acct.Protocol) {
		return s.createLocalFolder(ctx, workspaceID, userID, acct, parentID, p.Name, retry)
	}
	err = s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		// A retry answered while this waited for the connection gets the
		// first answer, so the folder is created once.
		if found, err := s.replayDriveSave(ctx, userID, retry, &out); err != nil || found {
			return err
		}
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		var prefix, delimiter string
		if parentID != "" {
			parent, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: parentID})
			if errors.Is(err, sql.ErrNoRows) || err == nil && parent.MailAccountID != acct.ID {
				return ErrFolderNotFound
			}
			if err != nil {
				return err
			}
			if parent.Delimiter == "" {
				return &FolderServerError{Text: "this server does not allow folders inside folders"}
			}
			delimiter = parent.Delimiter
			prefix = parent.ImapName + delimiter
		} else {
			var personal *imap.NamespaceDescriptor
			if sess.client.Caps().Has(imap.CapNamespace) {
				if ns, err := sess.client.Namespace().Wait(); err == nil && len(ns.Personal) > 0 {
					personal = &ns.Personal[0]
					// NAMESPACE sends the prefix as the server spells it;
					// CREATE encodes the name again.
					if prefix, ok := decodeModifiedUTF7(personal.Prefix); ok {
						personal.Prefix = prefix
					} else {
						personal = nil
					}
				}
			}
			delimiter = accountDelimiter(folders, personal)
			if personal != nil {
				prefix = personal.Prefix
			}
		}
		name, err := cleanFolderName(p.Name, delimiter)
		if err != nil {
			return err
		}
		full := prefix + name
		for _, f := range folders {
			if f.ImapName == full || isInboxName(full) && isInboxName(f.ImapName) {
				return ErrFolderExists
			}
		}
		if err := sess.client.Create(full, nil).Wait(); err != nil {
			return folderServerError(err)
		}
		// The server made the folder, so record it even if the request
		// went away meanwhile.
		ctx, cancel := afterServerChange(ctx)
		defer cancel()
		// Other mail apps often show only subscribed folders.
		_ = sess.client.Subscribe(full).Wait()

		folderID, err := id.New(id.PrefixMailFolder)
		if err != nil {
			return err
		}
		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			row, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
				ID:            folderID,
				WorkspaceID:   workspaceID,
				MailAccountID: acct.ID,
				ImapName:      full,
				DisplayName:   folderLeafName(full, delimiter),
				Delimiter:     delimiter,
				Selectable:    true,
				CreatedAt:     nowStr,
				UpdatedAt:     nowStr,
			})
			if err != nil {
				return err
			}
			ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, row.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, row.ID)
			if err != nil {
				return err
			}
			if retry != nil {
				return s.rememberDriveSave(ctx, q, userID, retry, out)
			}
			return nil
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		return nil
	})
	return out, err
}

// RenameFolder gives a folder a new name in the same place on the server.
func (s *Service) RenameFolder(ctx context.Context, workspaceID, userID, folderID, newName string) (MailFolderResource, error) {
	acct, folder, err := s.folderManageTarget(ctx, workspaceID, userID, "", folderID)
	if err != nil {
		return MailFolderResource{}, err
	}
	if err := s.refuseProtected(ctx, workspaceID, folder); err != nil {
		return MailFolderResource{}, err
	}
	if _, err := cleanFolderName(newName, folder.Delimiter); err != nil {
		return MailFolderResource{}, err
	}
	if isLocalAccount(acct.Protocol) {
		return s.renameLocalFolder(ctx, workspaceID, acct, folderID, newName)
	}
	var out MailFolderResource
	err = s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		folder, err := findFolder(folders, folderID)
		if err != nil {
			return err
		}
		if folderProtected(folder, folders) {
			return ErrFolderProtected
		}
		onServer, err := listServerFolder(sess, folder)
		if err != nil {
			return err
		}
		if onServer.protected {
			return ErrFolderProtected
		}
		if !onServer.found {
			return ErrFolderNotFound
		}
		name, err := cleanFolderName(newName, folder.Delimiter)
		if err != nil {
			return err
		}
		oldName := folder.ImapName
		newFull := name
		if folder.Delimiter != "" {
			if i := strings.LastIndex(oldName, folder.Delimiter); i >= 0 {
				newFull = oldName[:i+len(folder.Delimiter)] + name
			}
		}
		if newFull == oldName {
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
			return err
		}
		// Rows already under the new name, or under it, are left from
		// folders the server no longer has: it took the name. Only an exact
		// match counts; a row differing by case is another folder on most
		// servers.
		var stale []sqlcgen.MailFolder
		for _, f := range folders {
			if f.ID == folder.ID {
				continue
			}
			if f.ImapName == newFull || folder.Delimiter != "" && strings.HasPrefix(f.ImapName, newFull+folder.Delimiter) {
				stale = append(stale, f)
			}
		}
		if err := sess.client.Rename(oldName, newFull, nil).Wait(); err != nil {
			return folderServerError(err)
		}
		ctx, cancel := afterServerChange(ctx)
		defer cancel()
		_ = sess.client.Unsubscribe(oldName).Wait()
		_ = sess.client.Subscribe(newFull).Wait()

		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			for _, f := range stale {
				if err := q.DeleteMailFolder(ctx, sqlcgen.DeleteMailFolderParams{WorkspaceID: workspaceID, ID: f.ID}); err != nil {
					return err
				}
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, f.ID, wsync.OpDelete)
				if err != nil {
					return err
				}
				changes = append(changes, ch)
			}
			if err := q.RenameMailFolder(ctx, sqlcgen.RenameMailFolderParams{
				ImapName:    newFull,
				DisplayName: folderLeafName(newFull, folder.Delimiter),
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          folder.ID,
			}); err != nil {
				return err
			}
			touched := []string{folder.ID}
			if folder.Delimiter != "" {
				moved, err := q.RenameMailFolderDescendants(ctx, sqlcgen.RenameMailFolderDescendantsParams{
					NewPrefix:     newFull + folder.Delimiter,
					OldPrefix:     oldName + folder.Delimiter,
					UpdatedAt:     nowStr,
					WorkspaceID:   workspaceID,
					MailAccountID: acct.ID,
				})
				if err != nil {
					return err
				}
				touched = append(touched, moved...)
			}
			for _, fid := range touched {
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, fid, wsync.OpUpsert)
				if err != nil {
					return err
				}
				changes = append(changes, ch)
			}
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
			return err
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		return nil
	})
	return out, err
}

// DeleteFolder deletes an empty folder from the server and from Outpost.
func (s *Service) DeleteFolder(ctx context.Context, workspaceID, userID, folderID string) error {
	acct, folder, err := s.folderManageTarget(ctx, workspaceID, userID, "", folderID)
	if err != nil {
		return err
	}
	if err := s.refuseProtected(ctx, workspaceID, folder); err != nil {
		return err
	}
	if isLocalAccount(acct.Protocol) {
		return s.deleteLocalFolder(ctx, workspaceID, acct, folderID)
	}
	return s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		folder, err := findFolder(folders, folderID)
		if err != nil {
			return err
		}
		if folderProtected(folder, folders) {
			return ErrFolderProtected
		}
		if folder.Delimiter != "" {
			prefix := folder.ImapName + folder.Delimiter
			for _, f := range folders {
				if strings.HasPrefix(f.ImapName, prefix) {
					return ErrFolderHasChildren
				}
			}
		}
		// The server's own view, which may have changed since the last sync.
		onServer, err := listServerFolder(sess, folder)
		if err != nil {
			return err
		}
		if onServer.protected {
			return ErrFolderProtected
		}
		if onServer.children {
			return ErrFolderHasChildren
		}
		if onServer.found && onServer.selectable {
			status, err := sess.client.Status(folder.ImapName, &imap.StatusOptions{NumMessages: true}).Wait()
			if err != nil {
				return folderServerError(err)
			}
			if status.NumMessages != nil && *status.NumMessages > 0 {
				return &FolderNotEmptyError{Count: int64(*status.NumMessages)}
			}
		}

		// The row goes first, in the transaction that checks no move is
		// carrying mail into the folder. A move admitted after it finds no
		// folder to move into, so no mail is left pointing at a deleted one.
		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			moving, err := q.CountMailFolderPlaceholders(ctx, sqlcgen.CountMailFolderPlaceholdersParams{WorkspaceID: workspaceID, FolderID: folder.ID})
			if err != nil {
				return err
			}
			if moving > 0 {
				return &FolderNotEmptyError{Count: moving, Moving: true}
			}
			if err := q.DeleteMailFolder(ctx, sqlcgen.DeleteMailFolderParams{WorkspaceID: workspaceID, ID: folder.ID}); err != nil {
				return err
			}
			ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, folder.ID, wsync.OpDelete)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			return nil
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		if !onServer.found {
			return nil // Already gone on the server.
		}

		delErr := sess.client.Delete(folder.ImapName).Wait()
		if delErr == nil || errors.Is(folderServerError(delErr), ErrFolderNotFound) {
			_ = sess.client.Unsubscribe(folder.ImapName).Wait()
			return nil
		}
		// The server kept the folder: show it again.
		ctx, cancel := afterServerChange(ctx)
		defer cancel()
		if err := s.restoreFolderRow(ctx, folder); err != nil {
			return errors.Join(folderServerError(delErr), err)
		}
		return folderServerError(delErr)
	})
}

// EmptyFolder snapshots every message currently in a Drafts, Trash or Spam
// folder, deletes those rows locally, updates folder counts, and queues
// permanent deletion of that exact snapshot on the server (IMAP) or forgets
// their POP3 records while honoring delete_on_empty_trash (POP3). On a Drafts
// folder it also discards every local Outpost draft on that account and leaves
// unsent Outbox copies untouched. Mail arriving after the snapshot is never
// touched.
func (s *Service) EmptyFolder(ctx context.Context, workspaceID, userID, folderID string) (EmptyMailFolderResult, error) {
	if !id.IsValid(id.PrefixMailFolder, folderID) {
		return EmptyMailFolderResult{}, ErrFolderNotFound
	}
	var (
		out           EmptyMailFolderResult
		accountID     string
		last          wsync.Change
		countsChanged bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		last = wsync.Change{}
		countsChanged = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: folderID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFolderNotFound
		}
		if err != nil {
			return err
		}
		if !folder.Selectable || (!hiddenRole(folder.Role) && folder.Role != RoleDrafts) {
			return ErrFolderCannotEmpty
		}
		acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: folder.MailAccountID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		if !isLocalAccount(acct.Protocol) && (acct.CredentialCipher == "" || acct.State == accountStatePaused) {
			return ErrMailAccountNeedsReconnect
		}
		accountID = acct.ID

		if folder.Role == RoleDrafts {
			allDrafts, err := q.ListMailDrafts(ctx, sqlcgen.ListMailDraftsParams{
				WorkspaceID: workspaceID,
				PageSize:    -1,
			})
			if err != nil {
				return err
			}
			var acctDrafts []sqlcgen.MailDraft
			for _, d := range allDrafts {
				if d.MailAccountID == acct.ID {
					acctDrafts = append(acctDrafts, d)
				}
			}
			msgs, err := q.ListMailMessagesInFolderForEmpty(ctx, sqlcgen.ListMailMessagesInFolderForEmptyParams{
				WorkspaceID: workspaceID,
				FolderID:    folder.ID,
			})
			if err != nil {
				return err
			}
			var unownedMsgs []sqlcgen.MailMessage
			for _, m := range msgs {
				owned, err := q.DraftsFolderMessageOwned(ctx, sqlcgen.DraftsFolderMessageOwnedParams{
					WorkspaceID:     workspaceID,
					FolderID:        folder.ID,
					Uidvalidity:     m.Uidvalidity,
					Uid:             m.Uid,
					MessageIDHeader: m.MessageIDHeader,
				})
				if err != nil {
					return err
				}
				if !owned {
					if m.Uidvalidity == 0 {
						return ErrFolderMessagesMoving
					}
					unownedMsgs = append(unownedMsgs, m)
				}
			}
			var discardedDraftIDs, discardedMessageIDs []string
			for _, d := range acctDrafts {
				ch, err := s.discardLocalDraftTx(ctx, q, workspaceID, d)
				if err != nil {
					return err
				}
				last = ch
				discardedDraftIDs = append(discardedDraftIDs, d.ID)
			}
			for _, m := range unownedMsgs {
				ch, err := s.discardRemoteDraftMessageTx(ctx, q, workspaceID, m, folder, acct)
				if err != nil {
					return err
				}
				last = ch
				discardedMessageIDs = append(discardedMessageIDs, m.ID)
			}
			nowStr := db.FormatTime(s.clock.Now().UTC())
			if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          folder.ID,
			}); err != nil {
				return err
			}
			folderRes, err := s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
			if err != nil {
				return err
			}
			deletedCount := int64(len(discardedDraftIDs) + len(discardedMessageIDs))
			countsChanged = folderRes.TotalCount != folder.TotalCount || folderRes.UnreadCount != folder.UnreadCount
			if deletedCount > 0 || countsChanged {
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, folder.ID, wsync.OpUpsert)
				if err != nil {
					return err
				}
				last = ch
			}
			out = EmptyMailFolderResult{
				Folder:              folderRes,
				DeletedCount:        deletedCount,
				DiscardedDraftIDs:   discardedDraftIDs,
				DiscardedMessageIDs: discardedMessageIDs,
			}
			return nil
		}

		msgs, err := q.ListMailMessagesInFolderForEmpty(ctx, sqlcgen.ListMailMessagesInFolderForEmptyParams{
			WorkspaceID: workspaceID,
			FolderID:    folder.ID,
		})
		if err != nil {
			return err
		}
		for _, m := range msgs {
			if m.Uidvalidity == 0 {
				return ErrFolderMessagesMoving
			}
		}

		local := isLocalAccount(acct.Protocol)
		groups := map[int64]*deleteJobPayload{}
		var order []int64
		var deletedMsgIDs []string
		var deletedThreadIDs []string
		for _, m := range msgs {
			if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{
				WorkspaceID: workspaceID,
				ID:          m.ID,
			}); err != nil {
				return err
			}
			deletedMsgIDs = append(deletedMsgIDs, m.ID)
			if m.ThreadID != "" {
				deletedThreadIDs = append(deletedThreadIDs, m.ThreadID)
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_message",
				ResourceID:   m.ID,
				ParentID:     folder.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			last = ch
			if !local {
				g, ok := groups[m.Uidvalidity]
				if !ok {
					g = &deleteJobPayload{
						AccountID:   acct.ID,
						FolderID:    folder.ID,
						UIDValidity: m.Uidvalidity,
					}
					groups[m.Uidvalidity] = g
					order = append(order, m.Uidvalidity)
				}
				g.Items = append(g.Items, deleteJobItem{MessageID: m.ID, UID: m.Uid})
			}
		}
		if len(msgs) > 0 {
			if err := s.cancelFollowUpsForTrashedOrDeletedTx(ctx, q, workspaceID, deletedMsgIDs, nil, deletedThreadIDs, db.FormatTime(s.clock.Now().UTC())); err != nil {
				return err
			}
			if local {
				if err := s.forgetLocalMessagesTx(ctx, q, workspaceID, acct, msgs); err != nil {
					return err
				}
			} else {
				for _, uv := range order {
					g := groups[uv]
					for start := 0; start < len(g.Items); start += deleteUIDBatchSize {
						chunk := &deleteJobPayload{
							AccountID:   g.AccountID,
							FolderID:    g.FolderID,
							UIDValidity: g.UIDValidity,
							Items:       g.Items[start:min(start+deleteUIDBatchSize, len(g.Items))],
						}
						if err := s.enqueueMoveTx(ctx, q, workspaceID, KindDeleteMessages, chunk); err != nil {
							return err
						}
					}
				}
			}
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          folder.ID,
		}); err != nil {
			return err
		}
		folderRes, err := s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
		if err != nil {
			return err
		}
		countsChanged = folderRes.TotalCount != folder.TotalCount || folderRes.UnreadCount != folder.UnreadCount
		if len(msgs) > 0 || countsChanged {
			ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, folder.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			last = ch
		}
		out = EmptyMailFolderResult{
			Folder:       folderRes,
			DeletedCount: int64(len(msgs)),
		}
		return nil
	})
	if err != nil {
		return EmptyMailFolderResult{}, err
	}
	if out.DeletedCount > 0 || countsChanged {
		s.publishTouchedCounts(ctx, workspaceID, map[string]map[string]bool{
			accountID: {folderID: true},
		})
	}
	if last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return out, nil
}

// restoreFolderRow puts back a folder row whose server delete failed. Its
// sync state went with the row, so the next sync reads the folder afresh.
func (s *Service) restoreFolderRow(ctx context.Context, folder sqlcgen.MailFolder) error {
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
			ID:            folder.ID,
			WorkspaceID:   folder.WorkspaceID,
			MailAccountID: folder.MailAccountID,
			ImapName:      folder.ImapName,
			DisplayName:   folder.DisplayName,
			Delimiter:     folder.Delimiter,
			DetectedRole:  folder.DetectedRole,
			Selectable:    folder.Selectable,
			CreatedAt:     folder.CreatedAt,
			UpdatedAt:     db.FormatTime(s.clock.Now().UTC()),
		})
		if err != nil {
			return err
		}
		ch, err := appendFolderChangeTx(ctx, s, q, folder.WorkspaceID, folder.MailAccountID, row.ID, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
		return nil
	})
	if err != nil {
		return err
	}
	s.notifyChanges(changes)
	return nil
}

// afterServerChangeBudget bounds the local work that follows a change the
// server already made.
const afterServerChangeBudget = 30 * time.Second

// afterServerChange returns a context for recording a change the server
// already made: the request going away must not leave Outpost disagreeing
// with the server.
func afterServerChange(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), afterServerChangeBudget)
}

// serverFolder is what the server says about a folder and the folders under
// it.
type serverFolder struct {
	found      bool // the server lists the folder itself
	selectable bool // the folder can hold mail
	children   bool // the server lists folders under it
	protected  bool // the folder, or one under it, is special-use
}

// listServerFolder asks the server about folder and everything under it,
// with SPECIAL-USE attributes where the server has them, so a folder another
// mail app made special-use, or put folders in, since the last sync is
// still caught.
func listServerFolder(sess *triageSession, folder sqlcgen.MailFolder) (serverFolder, error) {
	opts := &imap.ListOptions{ReturnSpecialUse: sess.client.Caps().Has(imap.CapSpecialUse)}
	rows, err := sess.client.List("", folder.ImapName, opts).Collect()
	if err != nil {
		return serverFolder{}, folderServerError(err)
	}
	var out serverFolder
	for _, r := range rows {
		if r.Mailbox != folder.ImapName {
			continue // a wildcard in another app's folder name
		}
		out.found = true
		out.selectable = folderSelectable(r.Attrs)
		out.protected = out.protected || specialUseAttrs(r.Attrs)
	}
	if folder.Delimiter == "" {
		return out, nil
	}
	prefix := folder.ImapName + folder.Delimiter
	under, err := sess.client.List("", prefix+"*", opts).Collect()
	if err != nil {
		return serverFolder{}, folderServerError(err)
	}
	for _, r := range under {
		if !strings.HasPrefix(r.Mailbox, prefix) {
			continue
		}
		out.children = true
		out.protected = out.protected || specialUseAttrs(r.Attrs)
	}
	return out, nil
}

// specialUseAttrs reports whether a folder's LIST attributes give it a role.
func specialUseAttrs(attrs []imap.MailboxAttr) bool {
	for _, su := range specialUseRoles {
		if hasMailboxAttr(attrs, su.attr) {
			return true
		}
	}
	return hasMailboxAttr(attrs, imap.MailboxAttrAll)
}

// decodeModifiedUTF7 decodes an IMAP mailbox name from modified UTF-7
// (RFC 3501 section 5.1.3).
func decodeModifiedUTF7(s string) (string, bool) {
	if !strings.Contains(s, "&") {
		return s, true
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c > 0x7e {
			return "", false
		}
		if c != '&' {
			b.WriteByte(c)
			continue
		}
		end := strings.IndexByte(s[i+1:], '-')
		if end < 0 {
			return "", false
		}
		chunk := s[i+1 : i+1+end]
		i += end + 1
		if chunk == "" {
			b.WriteByte('&')
			continue
		}
		raw, err := base64.RawStdEncoding.DecodeString(strings.ReplaceAll(chunk, ",", "/"))
		if err != nil || len(raw)%2 != 0 {
			return "", false
		}
		units := make([]uint16, len(raw)/2)
		for j := range units {
			units[j] = uint16(raw[2*j])<<8 | uint16(raw[2*j+1])
		}
		b.WriteString(string(utf16.Decode(units)))
	}
	return b.String(), true
}

// refuseProtected refuses a special-use folder before any connection is
// made; the check runs again on the connection, against current rows.
func (s *Service) refuseProtected(ctx context.Context, workspaceID string, folder sqlcgen.MailFolder) error {
	folders, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: folder.MailAccountID,
	})
	if err != nil {
		return err
	}
	if folderProtected(folder, folders) {
		return ErrFolderProtected
	}
	return nil
}

func findFolder(folders []sqlcgen.MailFolder, folderID string) (sqlcgen.MailFolder, error) {
	for _, f := range folders {
		if f.ID == folderID {
			return f, nil
		}
	}
	return sqlcgen.MailFolder{}, ErrFolderNotFound
}

// folderResourceTx returns one folder as the API shows it, with its parent.
func (s *Service) folderResourceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, folderID string) (MailFolderResource, error) {
	rows, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
	if err != nil {
		return MailFolderResource{}, err
	}
	items := make([]MailFolderResource, 0, len(rows))
	for _, r := range rows {
		items = append(items, folderFromRow(r))
	}
	assignFolderParents(items)
	for _, it := range items {
		if it.ID == folderID {
			if it.Role == RoleTrash || it.Role == RoleSpam {
				usage, err := pop3TrashUsageForAccountTx(ctx, q, workspaceID, accountID)
				if err != nil {
					return MailFolderResource{}, err
				}
				it.POP3TrashUsage = usage
			}
			return it, nil
		}
	}
	return MailFolderResource{}, ErrFolderNotFound
}

func appendFolderChangeTx(ctx context.Context, s *Service, q *sqlcgen.Queries, workspaceID, accountID, folderID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "mail",
		ResourceType: "mail_folder",
		ResourceID:   folderID,
		ParentID:     accountID,
		Op:           op,
	})
}
