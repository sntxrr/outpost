package contacts

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

// MergeSelection names one Contact and its observed ETag in a merge request.
type MergeSelection struct {
	ID      string
	IfMatch string
}

// MergeRequest specifies an atomic merge of two or more Contacts in one
// Address Book into SurvivorID.
type MergeRequest struct {
	SurvivorID string
	Confirmed  bool
	Contacts   []MergeSelection
}

// MergeContacts merges the selected Contacts into req.SurvivorID, combines
// distinct vCard properties and Contact Group memberships, and retires the
// other selected Contacts atomically inside one authorized write transaction.
func (s *Service) MergeContacts(ctx context.Context, p *authctx.Principal, origin Origin, bookID string, req MergeRequest) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	if origin.Kind() == OriginKindMCP {
		return sqlcgen.Contact{}, mcpForbidden("merging Contacts is not allowed")
	}
	var survivor sqlcgen.Contact
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		if !req.Confirmed {
			return httpx.NewProblem(422, "merge_confirmation_required", "Confirm the merge to retire the other selected Contacts")
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, bookID); err != nil {
				return err
			}
		} else if err := CheckAddressBookTx(ctx, q, workspace, bookID); err != nil {
			return err
		}
		seen := make(map[string]bool, len(req.Contacts))
		var selectedSurvivor *MergeSelection
		for _, selection := range req.Contacts {
			if seen[selection.ID] {
				return httpx.NewProblem(422, "duplicate_contact", "Select each Contact only once")
			}
			seen[selection.ID] = true
			if selection.ID == req.SurvivorID {
				sel := selection
				selectedSurvivor = &sel
			}
		}
		if selectedSurvivor == nil {
			return httpx.NewProblem(422, "invalid_merge_survivor", "Choose a Contact from the selection to keep")
		}
		getSelected := func(selection MergeSelection) (sqlcgen.Contact, error) {
			row, err := GetContactTx(ctx, q, workspace, selection.ID)
			if err != nil {
				return row, err
			}
			if row.AddressBookID != bookID {
				return row, httpx.NewProblem(404, "not_found", "Contact not found in the source Address Book")
			}
			return row, CheckContactMatch(row, selection.IfMatch)
		}
		var err error
		survivor, err = getSelected(*selectedSurvivor)
		if err != nil {
			return err
		}
		merge, err := NewCardMerge(survivor.Card)
		if err != nil {
			return contactMergeCardError(err)
		}
		duplicates := make([]sqlcgen.Contact, 0, len(req.Contacts)-1)
		for _, selection := range req.Contacts {
			if selection.ID == survivor.ID {
				continue
			}
			row, err := getSelected(selection)
			if err != nil {
				return err
			}
			if err := merge.Add(row.Card); err != nil {
				return contactMergeCardError(err)
			}
			row.Card = ""
			duplicates = append(duplicates, row)
		}
		survivor, err = s.ReplaceContactTx(ctx, q, origin, survivor, merge.Card())
		if err != nil {
			return err
		}
		if hook := s.getContactFollowHook(); hook != nil {
			if err := hook.OnContactsMergedTx(ctx, q, origin, survivor, duplicates); err != nil {
				return err
			}
		}
		if err := s.transferMergedContactGroupsTx(ctx, q, origin, survivor, duplicates); err != nil {
			return err
		}
		if err := transferMergedMailVIPsTx(ctx, q, workspace, survivor.ID, duplicates); err != nil {
			return err
		}
		for _, duplicate := range duplicates {
			// Merged duplicates were folded into the survivor, so they retire permanently
			// instead of going into Contacts Trash.
			if err := s.deleteContactTxWithOptions(ctx, q, origin, duplicate, ContactFollowActionDefault, false); err != nil {
				return err
			}
		}
		return nil
	})
	return survivor, err
}

func contactMergeCardError(err error) error {
	if errors.Is(err, ErrCardTooLarge) {
		return httpx.NewProblem(422, "contact_too_large", err.Error())
	}
	return httpx.NewProblem(422, "invalid_contact_merge", err.Error())
}

func (s *Service) transferMergedContactGroupsTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, survivor sqlcgen.Contact, duplicates []sqlcgen.Contact) error {
	uids := make([]string, 0, len(duplicates))
	for _, duplicate := range duplicates {
		uids = append(uids, duplicate.Uid)
	}
	memberships, err := q.GroupMembershipsForContacts(ctx, sqlcgen.GroupMembershipsForContactsParams{
		WorkspaceID:   survivor.WorkspaceID,
		AddressBookID: survivor.AddressBookID,
		MemberUids:    uids,
	})
	if err != nil {
		return err
	}
	// Memberships arrive ordered by group, so each group is rewritten once.
	for len(memberships) > 0 {
		groupID := memberships[0].GroupID
		var remove []string
		for len(memberships) > 0 && memberships[0].GroupID == groupID {
			remove = append(remove, memberships[0].MemberUid)
			memberships = memberships[1:]
		}
		group, err := GetContactGroupTx(ctx, q, survivor.WorkspaceID, groupID)
		if err != nil {
			return err
		}
		if _, err := s.patchContactGroupTx(ctx, q, origin, group, nil, []groupMemberRef{memberRefFromContact(survivor)}, remove); err != nil {
			return err
		}
	}
	return nil
}

// transferMergedMailVIPsTx preserves any Contact VIP link attached to a merged
// duplicate by repointing it onto the survivor before the duplicate is retired,
// or dropping the duplicate's redundant VIP row when the survivor is already a VIP.
func transferMergedMailVIPsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, survivorID string, duplicates []sqlcgen.Contact) error {
	survivorHasVIP, err := q.HasMailVIPForContact(ctx, sqlcgen.HasMailVIPForContactParams{
		WorkspaceID: workspaceID,
		ContactID:   sql.NullString{String: survivorID, Valid: true},
	})
	if err != nil {
		return err
	}
	hasVIP := survivorHasVIP
	for _, duplicate := range duplicates {
		dupHasVIP, err := q.HasMailVIPForContact(ctx, sqlcgen.HasMailVIPForContactParams{
			WorkspaceID: workspaceID,
			ContactID:   sql.NullString{String: duplicate.ID, Valid: true},
		})
		if err != nil {
			return err
		}
		if !dupHasVIP {
			continue
		}
		if hasVIP {
			if err := q.DeleteMailVIPByContact(ctx, sqlcgen.DeleteMailVIPByContactParams{
				WorkspaceID: workspaceID,
				ContactID:   sql.NullString{String: duplicate.ID, Valid: true},
			}); err != nil {
				return err
			}
			continue
		}
		if err := q.RepointMailVIPContact(ctx, sqlcgen.RepointMailVIPContactParams{
			NewContactID: sql.NullString{String: survivorID, Valid: true},
			WorkspaceID:  workspaceID,
			OldContactID: sql.NullString{String: duplicate.ID, Valid: true},
		}); err != nil {
			return err
		}
		hasVIP = true
	}
	return nil
}
