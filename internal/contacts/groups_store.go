package contacts

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// MaxGroupCardBytes is the maximum allowed byte length of a Contact Group vCard.
const MaxGroupCardBytes = 1 << 20

// GroupCreate specifies either a new empty Contact Group name or a raw vCard
// group card.
type GroupCreate struct {
	Name  string
	VCard string
}

// GroupEdit specifies an optional rename and atomic membership additions or
// removals for a Contact Group.
type GroupEdit struct {
	Name             *string
	AddContactIDs    []string
	RemoveContactIDs []string
}

// GroupSummary is the list projection of a Contact Group.
type GroupSummary struct {
	ID            string
	AddressBookID string
	Name          string
	ETag          string
	MemberCount   *int64
}

// ContactMemberships returns a Contact's separate Contact Groups page plus any
// legacy inline CATEGORIES read from its canonical vCard.
type ContactMemberships struct {
	pagination.Page[GroupSummary]
	InlineCategories []string
}

// ValidateGroupName trims and validates a Contact Group name.
func ValidateGroupName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || utf8.RuneCountInString(name) > 128 || strings.ContainsAny(name, "\r\n\x00") {
		return "", httpx.NewProblem(422, "invalid_contact_group", "Enter a Contact Group name")
	}
	return name, nil
}

func groupWriteError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return httpx.NewProblem(409, "contact_group_conflict", "This Address Book already contains a Contact Group with that name or UID")
	}
	return err
}

// EnsureGroupNameAvailableTx checks that no other Contact Group in bookID
// already uses name.
func EnsureGroupNameAvailableTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, groupID, name string) error {
	used, err := q.IsGroupNameInUse(ctx, sqlcgen.IsGroupNameInUseParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		ID:            groupID,
		Name:          name,
	})
	if err == nil && used {
		return groupWriteError(sql.ErrNoRows)
	}
	return err
}

// GetContactGroupTx loads a Contact Group in workspaceID or returns 404.
func GetContactGroupTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, groupID string) (sqlcgen.ContactGroup, error) {
	if id.IsValid(id.PrefixContactGroup, groupID) {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{
			WorkspaceID: workspaceID,
			ID:          groupID,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
	}
	return sqlcgen.ContactGroup{}, httpx.NewProblem(404, "not_found", "Contact Group not found")
}

// GetContactGroup loads a Contact Group in workspaceID.
func (s *Service) GetContactGroup(ctx context.Context, workspaceID, groupID string) (sqlcgen.ContactGroup, error) {
	return GetContactGroupTx(ctx, s.store.Queries(), workspaceID, groupID)
}

// ListContactGroups returns a cursor-paginated page of Contact Groups in bookID.
func (s *Service) ListContactGroups(ctx context.Context, workspaceID, bookID, rawCursor string, limit int) (pagination.Page[GroupSummary], error) {
	q := s.store.Queries()
	if err := CheckAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
		return pagination.Page[GroupSummary]{}, err
	}
	scope := bookID + ":groups"
	cursor, err := ReadCursor(rawCursor, scope, id.PrefixContactGroup)
	if err != nil {
		return pagination.Page[GroupSummary]{}, err
	}
	rows, err := q.ListContactGroups(ctx, sqlcgen.ListContactGroupsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		ID:            cursor.ID,
		Limit:         int64(limit + 1),
	})
	if err != nil {
		return pagination.Page[GroupSummary]{}, err
	}
	items := make([]GroupSummary, 0, len(rows))
	for _, row := range rows {
		count := row.MemberCount
		items = append(items, GroupSummary{
			ID:            row.ID,
			AddressBookID: row.AddressBookID,
			Name:          row.Name,
			ETag:          GroupETag(row.ID, row.Version),
			MemberCount:   &count,
		})
	}
	return BuildPage(items, limit, func(item GroupSummary) (pagination.Cursor, error) {
		return pagination.Cursor{Timestamp: scope, ID: item.ID}, nil
	})
}

// ListContactMemberships returns the Contact Groups containing contactID plus
// its inline vCard CATEGORIES.
func (s *Service) ListContactMemberships(ctx context.Context, workspaceID, contactID, rawCursor string, limit int) (ContactMemberships, error) {
	scope := contactID + ":groups"
	cursor, err := ReadCursor(rawCursor, scope, id.PrefixContactGroup)
	if err != nil {
		return ContactMemberships{}, err
	}
	var out ContactMemberships
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		contact, err := GetContactTx(ctx, q, workspaceID, contactID)
		if err != nil {
			return err
		}
		rows, err := q.ListGroupsForContact(ctx, sqlcgen.ListGroupsForContactParams{
			WorkspaceID:   workspaceID,
			AddressBookID: contact.AddressBookID,
			MemberUid:     contact.Uid,
			IDCursor:      cursor.ID,
			PageLimit:     int64(limit + 1),
		})
		if err != nil {
			return err
		}
		items := make([]GroupSummary, 0, len(rows))
		for _, row := range rows {
			items = append(items, GroupSummary{
				ID:            row.ID,
				AddressBookID: row.AddressBookID,
				Name:          row.Name,
				ETag:          GroupETag(row.ID, row.Version),
			})
		}
		out.Page, err = BuildPage(items, limit, func(item GroupSummary) (pagination.Cursor, error) {
			return pagination.Cursor{Timestamp: scope, ID: item.ID}, nil
		})
		out.InlineCategories = InlineCategories(contact.Card)
		return err
	})
	return out, err
}

func prepareGroupCard(groupID string, req GroupCreate, style GroupStyle) (string, GroupCard, error) {
	var projected GroupCard
	if (req.Name == "") == (req.VCard == "") {
		return "", projected, httpx.NewProblem(422, "invalid_contact_group", "Supply either a Contact Group name or a group vCard")
	}
	if req.VCard == "" {
		name, err := ValidateGroupName(req.Name)
		if err != nil {
			return "", projected, err
		}
		return NewGroupCardStyle(groupID, name, style), GroupCard{UID: groupID, Name: name}, nil
	}
	if len(req.VCard) > MaxGroupCardBytes {
		return "", projected, httpx.NewProblem(422, "contact_group_too_large", "The group vCard exceeds 1 MiB")
	}
	projected, err := ParseGroupCard(req.VCard)
	if err != nil {
		return "", projected, httpx.NewProblem(422, "invalid_contact_group", err.Error())
	}
	projected.Name, err = ValidateGroupName(projected.Name)
	return req.VCard, projected, err
}

// CreateContactGroupTx validates and creates a Contact Group inside the
// caller's write transaction (such as the transactional creation middleware).
func (s *Service) CreateContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, req GroupCreate) (sqlcgen.ContactGroup, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return sqlcgen.ContactGroup{}, err
		}
	}
	groupID, err := id.New(id.PrefixContactGroup)
	if err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	style, err := NativeGroupStyleTx(ctx, q, workspaceID, bookID)
	if err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	card, projected, err := prepareGroupCard(groupID, req, style)
	if err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	if err := EnsureAvailableAddressObjectUIDTx(ctx, q, workspaceID, bookID, projected.UID); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	if err := EnsureGroupNameAvailableTx(ctx, q, workspaceID, bookID, "", projected.Name); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	return s.InsertContactGroupTx(ctx, q, origin, workspaceID, bookID, groupID, "", card, projected)
}

// EditContactGroup renames and/or updates memberships on a Contact Group inside
// an authorized write transaction with ETag precondition checking.
func (s *Service) EditContactGroup(ctx context.Context, p *authctx.Principal, origin Origin, groupID, ifMatch string, edit GroupEdit) (sqlcgen.ContactGroup, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	var updated sqlcgen.ContactGroup
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		current, err := GetContactGroupTx(ctx, q, workspace, groupID)
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, current.AddressBookID); err != nil {
				return err
			}
		}
		if err := CheckGroupMatch(current, ifMatch); err != nil {
			return err
		}
		updated, err = s.editContactGroupTx(ctx, q, origin, current, edit)
		return err
	})
	return updated, err
}

// DeleteContactGroup deletes a Contact Group (keeping its member Contacts)
// inside an authorized write transaction with ETag precondition checking.
func (s *Service) DeleteContactGroup(ctx context.Context, p *authctx.Principal, origin Origin, groupID, ifMatch string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Contact Group deletion is not allowed")
	}
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		current, err := GetContactGroupTx(ctx, q, workspace, groupID)
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, current.AddressBookID); err != nil {
				return err
			}
		}
		if err := CheckGroupMatch(current, ifMatch); err != nil {
			return err
		}
		return s.DeleteContactGroupTx(ctx, q, origin, current)
	})
}

type groupMemberRef struct {
	uid    string
	rawUID string
}

func memberRef(uid, card string) groupMemberRef {
	raw := CardRawUID(card)
	if raw == "" {
		raw = uid
	}
	return groupMemberRef{uid: uid, rawUID: raw}
}

func memberRefFromContact(c sqlcgen.Contact) groupMemberRef {
	return memberRef(c.Uid, c.Card)
}

func (s *Service) editContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.ContactGroup, edit GroupEdit) (sqlcgen.ContactGroup, error) {
	if edit.Name != nil {
		name, err := ValidateGroupName(*edit.Name)
		if err != nil {
			return current, err
		}
		edit.Name = nil
		if name != current.Name {
			if err := EnsureGroupNameAvailableTx(ctx, q, current.WorkspaceID, current.AddressBookID, current.ID, name); err != nil {
				return current, err
			}
			edit.Name = &name
		}
	}
	add, err := groupMemberRefsTx(ctx, q, current, edit.AddContactIDs)
	if err != nil {
		return current, err
	}
	remove, err := groupMemberUIDsTx(ctx, q, current, edit.RemoveContactIDs)
	if err != nil {
		return current, err
	}
	added := make(map[string]bool, len(add))
	for _, member := range add {
		added[member.uid] = true
	}
	for _, uid := range remove {
		if added[uid] {
			return current, httpx.NewProblem(422, "invalid_group_membership", "Add or remove each Contact only once")
		}
	}
	return s.patchContactGroupTx(ctx, q, origin, current, edit.Name, add, remove)
}

func groupMemberRefsTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup, ids []string) ([]groupMemberRef, error) {
	members := make([]groupMemberRef, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, contactID := range ids {
		if seen[contactID] {
			continue
		}
		seen[contactID] = true
		row, err := q.GetContactUIDAndCardInBook(ctx, sqlcgen.GetContactUIDAndCardInBookParams{
			WorkspaceID:   group.WorkspaceID,
			AddressBookID: group.AddressBookID,
			ID:            contactID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, httpx.NewProblem(422, "invalid_group_membership", "All selected Contacts must belong to this Address Book")
		}
		if err != nil {
			return nil, err
		}
		members = append(members, memberRef(row.Uid, row.Card))
	}
	return members, nil
}

func groupMemberUIDsTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup, ids []string) ([]string, error) {
	uids := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, contactID := range ids {
		if seen[contactID] {
			continue
		}
		seen[contactID] = true
		uid, err := q.GetContactUIDInBook(ctx, sqlcgen.GetContactUIDInBookParams{
			WorkspaceID:   group.WorkspaceID,
			AddressBookID: group.AddressBookID,
			ID:            contactID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, httpx.NewProblem(422, "invalid_group_membership", "All selected Contacts must belong to this Address Book")
		}
		if err != nil {
			return nil, err
		}
		uids = append(uids, uid)
	}
	return uids, nil
}

func (s *Service) patchContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.ContactGroup, name *string, add []groupMemberRef, remove []string) (sqlcgen.ContactGroup, error) {
	addRaw := make([]string, len(add))
	addUIDs := make([]string, len(add))
	for i, member := range add {
		addRaw[i] = member.rawUID
		addUIDs[i] = member.uid
	}
	card := EditGroupCard(current.Card, name, addRaw, remove)
	if card == current.Card {
		return current, nil
	}
	if len(card) > MaxGroupCardBytes {
		return current, httpx.NewProblem(422, "contact_group_too_large", "The group vCard exceeds 1 MiB")
	}
	nextName := current.Name
	if name != nil {
		nextName = *name
	}
	return s.UpdateContactGroupTx(ctx, q, origin, current, nextName, card, addUIDs, remove)
}

// InsertContactGroupTx inserts a Contact Group row and its membership rows,
// enqueues outbound provider sync (when origin.PushesToProvider is true),
// refreshes affected Contact FTS5 group names, and appends the Workspace change
// in the caller's single transaction.
func (s *Service) InsertContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, groupID, davName, card string, projected GroupCard) (sqlcgen.ContactGroup, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return sqlcgen.ContactGroup{}, err
		}
	}
	row, err := q.CreateContactGroup(ctx, sqlcgen.CreateContactGroupParams{
		ID:            groupID,
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		Uid:           projected.UID,
		Name:          projected.Name,
		Card:          card,
		DavName:       sql.NullString{String: davName, Valid: davName != ""},
	})
	if err != nil {
		return row, groupWriteError(err)
	}
	if err := updateGroupMembersTx(ctx, q, row.ID, projected.MemberUIDs, nil); err != nil {
		return row, err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnGroupUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	return row, s.RecordGroupChangeTx(ctx, q, row, wsync.OpUpsert, projected.MemberUIDs)
}

// UpdateContactGroupTx persists an updated Contact Group card and membership
// diff, enqueues outbound provider sync (when origin.PushesToProvider is true),
// refreshes affected Contact FTS5 group names, and appends the Workspace change
// in the caller's single transaction.
func (s *Service) UpdateContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.ContactGroup, name, card string, add, remove []string) (sqlcgen.ContactGroup, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.ContactGroup{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, current.WorkspaceID, current.AddressBookID); err != nil {
			return sqlcgen.ContactGroup{}, err
		}
	}
	row, err := q.UpdateContactGroup(ctx, sqlcgen.UpdateContactGroupParams{
		WorkspaceID: current.WorkspaceID,
		ID:          current.ID,
		Name:        name,
		Card:        card,
	})
	if err != nil {
		return row, groupWriteError(err)
	}
	if err := updateGroupMembersTx(ctx, q, row.ID, add, remove); err != nil {
		return row, err
	}
	affected := slices.Concat(add, remove)
	if name != current.Name {
		projected, err := ParseGroupCard(row.Card)
		if err != nil {
			return row, err
		}
		affected = slices.Concat(projected.MemberUIDs, remove)
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnGroupUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	return row, s.RecordGroupChangeTx(ctx, q, row, wsync.OpUpsert, affected)
}

// DeleteContactGroupTx removes a Contact Group card (keeping its member
// Contacts), enqueues outbound provider sync (when origin.PushesToProvider is
// true), refreshes affected Contact FTS5 group names, and appends the Workspace
// change in the caller's single transaction.
func (s *Service) DeleteContactGroupTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.ContactGroup) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Contact Group deletion is not allowed")
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, row.WorkspaceID, row.AddressBookID); err != nil {
			return err
		}
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnGroupDeleteTx(ctx, q, row); err != nil {
			return err
		}
	}
	if err := q.DeleteContactGroup(ctx, sqlcgen.DeleteContactGroupParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.ID,
	}); err != nil {
		return err
	}
	projected, err := ParseGroupCard(row.Card)
	if err != nil {
		return err
	}
	return s.RecordGroupChangeTx(ctx, q, row, wsync.OpDelete, projected.MemberUIDs)
}

// DeleteContactGroupByIDTx loads and deletes a Contact Group by ID inside the
// caller's transaction. If the group is already absent, it returns nil.
func (s *Service) DeleteContactGroupByIDTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, groupID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Contact Group deletion is not allowed")
	}
	group, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{
		WorkspaceID: workspaceID,
		ID:          groupID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return s.DeleteContactGroupTx(ctx, q, origin, group)
}

func updateGroupMembersTx(ctx context.Context, q *sqlcgen.Queries, groupID string, add, remove []string) error {
	for _, uid := range add {
		if err := q.InsertContactGroupMember(ctx, sqlcgen.InsertContactGroupMemberParams{
			GroupID:   groupID,
			MemberUid: uid,
		}); err != nil {
			return err
		}
	}
	for _, uid := range remove {
		if err := q.DeleteContactGroupMember(ctx, sqlcgen.DeleteContactGroupMemberParams{
			GroupID:   groupID,
			MemberUid: uid,
		}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) removeContactsFromGroupsTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, uids []string) error {
	memberships, err := q.GroupMembershipsForContacts(ctx, sqlcgen.GroupMembershipsForContactsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		MemberUids:    uids,
	})
	if err != nil {
		return err
	}
	for len(memberships) > 0 {
		groupID := memberships[0].GroupID
		var remove []string
		for len(memberships) > 0 && memberships[0].GroupID == groupID {
			remove = append(remove, memberships[0].MemberUid)
			memberships = memberships[1:]
		}
		group, err := GetContactGroupTx(ctx, q, workspaceID, groupID)
		if err != nil {
			return err
		}
		if _, err := s.patchContactGroupTx(ctx, q, origin, group, nil, nil, remove); err != nil {
			return err
		}
	}
	return nil
}
