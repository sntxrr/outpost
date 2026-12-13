package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Folder roles. RoleInbox is fixed to the IMAP INBOX; the others come from
// SPECIAL-USE, then name heuristics, then User overrides in Settings → Mail.
const (
	RoleInbox   = "inbox"
	RoleDrafts  = "drafts"
	RoleSent    = "sent"
	RoleArchive = "archive"
	RoleTrash   = "trash"
	RoleSpam    = "spam"
	RoleSnoozed = "snoozed"
)

// OverridableFolderRoles lists the roles a User can point at a folder, in the
// order Settings → Mail shows them.
var OverridableFolderRoles = []string{RoleSent, RoleDrafts, RoleArchive, RoleTrash, RoleSpam, RoleSnoozed}

// ErrInvalidFolderRoles indicates an invalid folder-role override request.
var ErrInvalidFolderRoles = errors.New("Invalid folder role settings.")

// specialUseRoles maps RFC 6154 SPECIAL-USE attributes (and the \Snoozed
// attribute some providers send) to Outpost folder roles.
var specialUseRoles = []struct {
	attr imap.MailboxAttr
	role string
}{
	{imap.MailboxAttrSent, RoleSent},
	{imap.MailboxAttrDrafts, RoleDrafts},
	{imap.MailboxAttrArchive, RoleArchive},
	{imap.MailboxAttrTrash, RoleTrash},
	{imap.MailboxAttrJunk, RoleSpam},
	{imap.MailboxAttr(`\Snoozed`), RoleSnoozed},
}

// folderNameRoles lists folder names (last path segment, case-insensitive)
// that imply a role when the server sends no SPECIAL-USE attribute. Earlier
// names win when several folders match the same role.
var folderNameRoles = []struct {
	role  string
	names []string
}{
	{RoleSent, []string{"sent", "sent items", "sent messages", "sent mail"}},
	{RoleDrafts, []string{"drafts", "draft"}},
	{RoleArchive, []string{"archive", "archives"}},
	{RoleTrash, []string{"trash", "deleted items", "deleted messages", "bin", "deleted"}},
	{RoleSpam, []string{"spam", "junk", "junk e-mail", "junk email", "junk mail", "bulk mail"}},
	{RoleSnoozed, []string{"snoozed"}},
}

// listedFolder is one mailbox from an IMAP LIST response.
type listedFolder struct {
	IMAPName   string
	Delimiter  string
	Attrs      []imap.MailboxAttr
	Status     *imap.StatusData
	Selectable bool
}

func isInboxName(name string) bool { return strings.EqualFold(name, "INBOX") }

// folderLeafName returns the last path segment of an IMAP mailbox name.
func folderLeafName(imapName, delimiter string) string {
	if isInboxName(imapName) {
		return "Inbox"
	}
	if delimiter != "" {
		if i := strings.LastIndex(imapName, delimiter); i >= 0 && i+len(delimiter) < len(imapName) {
			return imapName[i+len(delimiter):]
		}
	}
	return imapName
}

func hasMailboxAttr(attrs []imap.MailboxAttr, want imap.MailboxAttr) bool {
	return slices.ContainsFunc(attrs, func(a imap.MailboxAttr) bool { return strings.EqualFold(string(a), string(want)) })
}

func folderSelectable(attrs []imap.MailboxAttr) bool {
	return !hasMailboxAttr(attrs, imap.MailboxAttrNoSelect) && !hasMailboxAttr(attrs, imap.MailboxAttrNonExistent)
}

// detectFolderRoles assigns each role to at most one folder: INBOX first, then
// SPECIAL-USE attributes, then \All as Archive when nothing has \Archive, then
// folder-name heuristics. It returns IMAP name → role.
func detectFolderRoles(folders []listedFolder) map[string]string {
	sorted := slices.Clone(folders)
	slices.SortFunc(sorted, func(a, b listedFolder) int { return strings.Compare(a.IMAPName, b.IMAPName) })

	roles := make(map[string]string)
	taken := make(map[string]bool)
	assign := func(name, role string) {
		if taken[role] || roles[name] != "" {
			return
		}
		roles[name] = role
		taken[role] = true
	}
	for _, f := range sorted {
		if isInboxName(f.IMAPName) {
			assign(f.IMAPName, RoleInbox)
		}
	}
	for _, su := range specialUseRoles {
		for _, f := range sorted {
			if f.Selectable && hasMailboxAttr(f.Attrs, su.attr) {
				assign(f.IMAPName, su.role)
			}
		}
	}
	for _, f := range sorted {
		if f.Selectable && hasMailboxAttr(f.Attrs, imap.MailboxAttrAll) {
			assign(f.IMAPName, RoleArchive)
		}
	}
	for _, nr := range folderNameRoles {
		for _, name := range nr.names {
			for _, f := range sorted {
				if f.Selectable && strings.EqualFold(folderLeafName(f.IMAPName, f.Delimiter), name) {
					assign(f.IMAPName, nr.role)
				}
			}
		}
	}
	return roles
}

// folderRoleOverride is one User choice from Settings → Mail. An empty
// FolderID means the User said no folder has the role.
type folderRoleOverride struct {
	Role     string
	FolderID string
}

// effectiveFolderRoles applies User overrides on top of detected roles and
// returns folder ID → role for every folder in the account.
func effectiveFolderRoles(folders []sqlcgen.MailFolder, overrides []folderRoleOverride) map[string]string {
	roles := make(map[string]string, len(folders))
	for _, f := range folders {
		roles[f.ID] = f.DetectedRole
	}
	for _, o := range overrides {
		for fid, r := range roles {
			if r == o.Role {
				roles[fid] = ""
			}
		}
	}
	for _, o := range overrides {
		if o.FolderID == "" {
			continue
		}
		if _, ok := roles[o.FolderID]; ok && roles[o.FolderID] != RoleInbox {
			roles[o.FolderID] = o.Role
		}
	}
	return roles
}

func overridesFromRows(rows []sqlcgen.ListMailFolderRoleOverridesRow) []folderRoleOverride {
	out := make([]folderRoleOverride, 0, len(rows))
	for _, r := range rows {
		out = append(out, folderRoleOverride{Role: r.Role, FolderID: r.FolderID.String})
	}
	return out
}

// recomputeAccountFolderRolesTx writes the effective role of every folder in
// the account and returns the IDs of folders whose role changed.
func (s *Service) recomputeAccountFolderRolesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) ([]string, error) {
	folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	rows, err := q.ListMailFolderRoleOverrides(ctx, sqlcgen.ListMailFolderRoleOverridesParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	roles := effectiveFolderRoles(folders, overridesFromRows(rows))
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var changed []string
	for _, f := range folders {
		if roles[f.ID] == f.Role {
			continue
		}
		if err := q.SetMailFolderRole(ctx, sqlcgen.SetMailFolderRoleParams{
			Role:        roles[f.ID],
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          f.ID,
		}); err != nil {
			return nil, err
		}
		changed = append(changed, f.ID)
	}
	return changed, nil
}

// MailFolderRoleResource reports which folder holds one role for a Mail Account.
type MailFolderRoleResource struct {
	Role             string `json:"role" enum:"sent,drafts,archive,trash,spam,snoozed" doc:"Folder role."`
	FolderID         string `json:"folder_id,omitempty" doc:"Folder that holds the role now (mfl_...), if any."`
	DetectedFolderID string `json:"detected_folder_id,omitempty" doc:"Folder Outpost found from SPECIAL-USE or the folder name, if any."`
	Overridden       bool   `json:"overridden" doc:"True when the User chose the folder (or chose none) in Settings → Mail."`
}

// FolderRoleChoice is one role the User sets. An empty FolderID means no folder holds the role.
type FolderRoleChoice struct {
	Role     string `json:"role" enum:"sent,drafts,archive,trash,spam,snoozed" doc:"Folder role."`
	FolderID string `json:"folder_id" maxLength:"64" doc:"Folder to use (mfl_...), or empty for no folder."`
}

// ListFolderRoles reports each overridable role for accountID.
func (s *Service) ListFolderRoles(ctx context.Context, workspaceID, accountID string) ([]MailFolderRoleResource, error) {
	if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
		return nil, err
	}
	return s.folderRolesTx(ctx, s.store.Queries(), workspaceID, accountID)
}

func (s *Service) folderRolesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) ([]MailFolderRoleResource, error) {
	folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	rows, err := q.ListMailFolderRoleOverrides(ctx, sqlcgen.ListMailFolderRoleOverridesParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	overridden := make(map[string]bool, len(rows))
	for _, r := range rows {
		overridden[r.Role] = true
	}
	out := make([]MailFolderRoleResource, 0, len(OverridableFolderRoles))
	for _, role := range OverridableFolderRoles {
		item := MailFolderRoleResource{Role: role, Overridden: overridden[role]}
		for _, f := range folders {
			if f.Role == role {
				item.FolderID = f.ID
			}
			if f.DetectedRole == role {
				item.DetectedFolderID = f.ID
			}
		}
		out = append(out, item)
	}
	return out, nil
}

// SetFolderRoles replaces the User's folder-role overrides for accountID.
// Roles missing from choices go back to automatic detection.
func (s *Service) SetFolderRoles(ctx context.Context, workspaceID, userID, accountID string, choices []FolderRoleChoice) ([]MailFolderRoleResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return nil, ErrAccountNotFound
	}
	seenRole := make(map[string]bool, len(choices))
	seenFolder := make(map[string]bool, len(choices))
	for _, c := range choices {
		if !slices.Contains(OverridableFolderRoles, c.Role) {
			return nil, fmt.Errorf("%w: unknown role %q", ErrInvalidFolderRoles, c.Role)
		}
		if seenRole[c.Role] {
			return nil, fmt.Errorf("%w: role %q is listed twice", ErrInvalidFolderRoles, c.Role)
		}
		seenRole[c.Role] = true
		if c.FolderID == "" {
			continue
		}
		if seenFolder[c.FolderID] {
			return nil, fmt.Errorf("%w: a folder can hold only one role", ErrInvalidFolderRoles)
		}
		seenFolder[c.FolderID] = true
	}

	var (
		out     []MailFolderRoleResource
		changes []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID}); errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		} else if err != nil {
			return err
		}
		for _, c := range choices {
			if c.FolderID == "" {
				continue
			}
			f, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: c.FolderID})
			if errors.Is(err, sql.ErrNoRows) || (err == nil && f.MailAccountID != accountID) {
				return ErrFolderNotFound
			}
			if err != nil {
				return err
			}
			if !f.Selectable || isInboxName(f.ImapName) {
				return fmt.Errorf("%w: %s cannot hold the %s role", ErrInvalidFolderRoles, f.DisplayName, c.Role)
			}
		}
		if err := q.DeleteMailFolderRoleOverrides(ctx, sqlcgen.DeleteMailFolderRoleOverridesParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		}); err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		for _, c := range choices {
			if err := q.InsertMailFolderRoleOverride(ctx, sqlcgen.InsertMailFolderRoleOverrideParams{
				WorkspaceID:   workspaceID,
				MailAccountID: accountID,
				Role:          c.Role,
				FolderID:      sql.NullString{String: c.FolderID, Valid: c.FolderID != ""},
				CreatedAt:     nowStr,
				UpdatedAt:     nowStr,
			}); err != nil {
				return err
			}
		}
		changed, err := s.recomputeAccountFolderRolesTx(ctx, q, workspaceID, accountID)
		if err != nil {
			return err
		}
		for _, fid := range changed {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   fid,
				ParentID:     accountID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		out, err = s.folderRolesTx(ctx, q, workspaceID, accountID)
		return err
	})
	if err != nil {
		return nil, err
	}
	if s.syncSvc != nil {
		for _, ch := range changes {
			s.syncSvc.NotifyChange(ch)
		}
	}
	if len(changes) > 0 {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return out, nil
}

// assignFolderParents sets ParentID on each folder whose IMAP name, cut at
// its last delimiter, names another folder in the same account.
func assignFolderParents(items []MailFolderResource) {
	byName := make(map[[2]string]string, len(items))
	for _, f := range items {
		byName[[2]string{f.AccountID, f.IMAPName}] = f.ID
	}
	for i, f := range items {
		if f.Delimiter == "" {
			continue
		}
		cut := strings.LastIndex(f.IMAPName, f.Delimiter)
		if cut <= 0 {
			continue
		}
		if pid, ok := byName[[2]string{f.AccountID, f.IMAPName[:cut]}]; ok && pid != f.ID {
			items[i].ParentID = pid
		}
	}
}
