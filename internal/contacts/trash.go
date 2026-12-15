package contacts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// TrashRetentionDays is the number of days a trashed Contact is kept before
// the daily maintenance job permanently removes it.
const TrashRetentionDays = 30

// TrashRetentionWindow is the duration corresponding to TrashRetentionDays.
const TrashRetentionWindow = TrashRetentionDays * 24 * time.Hour

// TrashGroupRef records a Contact Group membership captured when a Contact was
// trashed, used both for the read-only Trash preview and to restore memberships
// in still-existing groups on Restore.
type TrashGroupRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// TrashContactSummary is one trashed Contact row returned by ListTrash.
type TrashContactSummary struct {
	ID              string
	AddressBookID   string
	AddressBookName string
	DisplayName     string
	FirstName       string
	LastName        string
	Organization    string
	HasPhoto        bool
	DeletedAt       string
}

// TrashLabeledValue is a single typed contact field (email, phone, URL) shown
// in the read-only Trash preview.
type TrashLabeledValue struct {
	Value string `json:"value"`
	Type  string `json:"type,omitempty"`
}

// TrashAddressValue is a single formatted postal address shown in the
// read-only Trash preview.
type TrashAddressValue struct {
	Street     string `json:"street,omitempty"`
	City       string `json:"city,omitempty"`
	Region     string `json:"region,omitempty"`
	PostalCode string `json:"postal_code,omitempty"`
	Country    string `json:"country,omitempty"`
	Type       string `json:"type,omitempty"`
}

// TrashContactDetail is the full read-only detail of one trashed Contact.
type TrashContactDetail struct {
	TrashContactSummary
	Title     string
	Nickname  string
	Birthday  string
	Notes     string
	Emails    []TrashLabeledValue
	Phones    []TrashLabeledValue
	Addresses []TrashAddressValue
	URLs      []TrashLabeledValue
	Groups    []TrashGroupRef
}

// TrashListResult is a cursor-paginated page of trashed Contacts.
type TrashListResult struct {
	pagination.Page[TrashContactSummary]
	RetentionDays int
}

func listContactGroupRefsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string, uids []string) (map[string][]TrashGroupRef, error) {
	out := make(map[string][]TrashGroupRef)
	if len(uids) == 0 {
		return out, nil
	}
	rows, err := q.ListGroupDetailsForContacts(ctx, sqlcgen.ListGroupDetailsForContactsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		MemberUids:    uids,
	})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.MemberUid] = append(out[row.MemberUid], TrashGroupRef{
			ID:   row.GroupID,
			Name: row.GroupName,
		})
	}
	return out, nil
}

func (s *Service) snapshotContactTrashTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, formerGroups []TrashGroupRef) error {
	if formerGroups == nil {
		formerGroups = []TrashGroupRef{}
	}
	groupsJSON, err := json.Marshal(formerGroups)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(formerGroups))
	for _, g := range formerGroups {
		if g.Name != "" {
			names = append(names, g.Name)
		}
	}
	_, err = q.InsertContactTrash(ctx, sqlcgen.InsertContactTrashParams{
		ID:            row.ID,
		WorkspaceID:   row.WorkspaceID,
		AddressBookID: row.AddressBookID,
		Uid:           row.Uid,
		DavName:       row.DavName,
		FirstName:     row.FirstName,
		LastName:      row.LastName,
		Organization:  row.Organization,
		Card:          row.Card,
		GroupsJson:    string(groupsJSON),
		GroupsText:    strings.Join(names, "\n"),
		DeletedAt:     db.FormatTime(s.clock.Now()),
	})
	return err
}

// ListTrash returns a keyset-paginated page of trashed Contacts ordered
// newest-deleted first.
func (s *Service) ListTrash(ctx context.Context, workspaceID, cursorStr string, limit int) (TrashListResult, error) {
	result := TrashListResult{
		Page:          pagination.Page[TrashContactSummary]{Items: []TrashContactSummary{}},
		RetentionDays: TrashRetentionDays,
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cursor, err := ReadCursor(cursorStr, "", id.PrefixContact)
	if err != nil {
		return result, err
	}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListContactTrash(ctx, sqlcgen.ListContactTrashParams{
			WorkspaceID:    workspaceID,
			AfterDeletedAt: cursor.Timestamp,
			AfterID:        cursor.ID,
			PageLimit:      int64(limit + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListContactTrashRow) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.DeletedAt}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, TrashContactSummary{
				ID:              row.ID,
				AddressBookID:   row.AddressBookID,
				AddressBookName: row.AddressBookName,
				DisplayName:     FormattedName(row.Card),
				FirstName:       row.FirstName,
				LastName:        row.LastName,
				Organization:    row.Organization,
				HasPhoto:        HasPhoto(row.Card),
				DeletedAt:       row.DeletedAt,
			})
		}
		return nil
	})
	return result, err
}

// GetTrashContact returns the full read-only preview of one trashed Contact.
func (s *Service) GetTrashContact(ctx context.Context, workspaceID, trashID string) (TrashContactDetail, error) {
	var out TrashContactDetail
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetContactTrash(ctx, sqlcgen.GetContactTrashParams{
			WorkspaceID: workspaceID,
			ID:          trashID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed contact not found")
		}
		if err != nil {
			return err
		}
		out = projectTrashContactDetail(row)
		return nil
	})
	return out, err
}

func projectTrashContactDetail(row sqlcgen.GetContactTrashRow) TrashContactDetail {
	fields, details := Project(row.Card)
	displayName := fields.DisplayName
	if displayName == "" {
		displayName = FormattedName(row.Card)
	}
	var groups []TrashGroupRef
	if row.GroupsJson != "" {
		_ = json.Unmarshal([]byte(row.GroupsJson), &groups)
	}
	if groups == nil {
		groups = []TrashGroupRef{}
	}
	out := TrashContactDetail{
		TrashContactSummary: TrashContactSummary{
			ID:              row.ID,
			AddressBookID:   row.AddressBookID,
			AddressBookName: row.AddressBookName,
			DisplayName:     displayName,
			FirstName:       row.FirstName,
			LastName:        row.LastName,
			Organization:    row.Organization,
			HasPhoto:        HasPhoto(row.Card),
			DeletedAt:       row.DeletedAt,
		},
		Emails:    []TrashLabeledValue{},
		Phones:    []TrashLabeledValue{},
		Addresses: []TrashAddressValue{},
		URLs:      []TrashLabeledValue{},
		Groups:    groups,
	}
	for _, d := range details {
		switch d.Kind {
		case "EMAIL":
			if d.Value != "" {
				out.Emails = append(out.Emails, TrashLabeledValue{Value: d.Value, Type: d.Label})
			}
		case "TEL":
			if d.Value != "" {
				out.Phones = append(out.Phones, TrashLabeledValue{Value: d.Value, Type: d.Label})
			}
		case "URL":
			if d.Value != "" {
				out.URLs = append(out.URLs, TrashLabeledValue{Value: d.Value, Type: d.Label})
			}
		case "ADR":
			if d.Address != nil {
				street := strings.TrimSpace(strings.Join(nonEmpty(d.Address.Street, d.Address.Extended, d.Address.POBox), ", "))
				out.Addresses = append(out.Addresses, TrashAddressValue{
					Street:     street,
					City:       d.Address.Locality,
					Region:     d.Address.Region,
					PostalCode: d.Address.PostalCode,
					Country:    d.Address.Country,
					Type:       d.Label,
				})
			}
		case "TITLE":
			if out.Title == "" {
				out.Title = d.Value
			}
		case "NICKNAME":
			if out.Nickname == "" {
				out.Nickname = d.Value
			}
		case "BDAY":
			if out.Birthday == "" {
				out.Birthday = d.Value
			}
		case "NOTE":
			if out.Notes == "" {
				out.Notes = d.Value
			}
		}
	}
	return out
}

func nonEmpty(values ...string) []string {
	out := make([]string, 0, len(values))
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// RestoreTrashContact restores a trashed Contact back into its original
// Address Book, re-adds it to any of its former Contact Groups that still
// exist, and pushes both the Contact and updated groups through ProviderOutbox
// if the Address Book is synced.
func (s *Service) RestoreTrashContact(ctx context.Context, p *authctx.Principal, origin Origin, trashID string) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	var restored sqlcgen.Contact
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashed, err := q.GetContactTrash(ctx, sqlcgen.GetContactTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed contact not found")
		}
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, trashed.AddressBookID); err != nil {
				return err
			}
		}

		book, err := GetAddressBookTx(ctx, q, workspace, trashed.AddressBookID)
		if err != nil {
			return err
		}

		// Synced Address Book restore: if an upstream delete push is still
		// pending in the outbox, keep the original ID, UID, and dav_name so
		// the pending delete flips cleanly back into a put. Once the delete has
		// already reached the provider, assign a fresh ID and UID and clear
		// dav_name so CardDAV servers never reject a PUT to a deleted URL/UID.
		reassignIdentity := false
		if book.SyncConnectionID.Valid && book.SyncConnectionID.String != "" {
			pendingDelete, err := s.outbox.HasPendingContactDeleteTx(ctx, q, workspace, trashed.AddressBookID, trashed.ID)
			if err != nil {
				return err
			}
			if !pendingDelete {
				reassignIdentity = true
			}
		}

		contactID := trashed.ID
		if reassignIdentity {
			newID, err := id.New(id.PrefixContact)
			if err != nil {
				return err
			}
			contactID = newID
		} else if _, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: contactID}); err == nil {
			newID, err := id.New(id.PrefixContact)
			if err != nil {
				return err
			}
			contactID = newID
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		uid := trashed.Uid
		card := trashed.Card
		davName := ""
		if !reassignIdentity && trashed.DavName.Valid {
			davName = trashed.DavName.String
		}

		// If the synced delete already completed or another live contact or
		// group took this UID while the contact was in Trash, allocate a fresh
		// ID and UID and rewrite the vCard cleanly so a pending outbox delete
		// for the old ID is never overwritten with a mismatched UID.
		needFreshUID := reassignIdentity
		if !needFreshUID {
			if uidErr := EnsureAvailableAddressObjectUIDTx(ctx, q, workspace, trashed.AddressBookID, uid); uidErr != nil {
				var prob *httpx.Problem
				if !errors.As(uidErr, &prob) || prob.Status != 409 {
					return uidErr
				}
				needFreshUID = true
			}
		}
		if needFreshUID {
			if contactID == trashed.ID {
				newID, genErr := id.New(id.PrefixContact)
				if genErr != nil {
					return genErr
				}
				contactID = newID
			}
			newUIDSource, genErr := id.New(id.PrefixContact)
			if genErr != nil {
				return genErr
			}
			uid = NormalizeUID(newUIDSource)
			card = RewriteImportCard(card, uid, nil)
			davName = ""
		} else if davName == "" && (!book.SyncConnectionID.Valid || book.SyncConnectionID.String == "") {
			// Normalize pre-upgrade trashed local non-DAV-PUT cards so
			// restoring from Trash never reintroduces a legacy urn:uuid:/cnt_ UID.
			if repaired, ok := RepairPersonCardUID(card); ok {
				card = repaired
			}
		}

		// Google Contacts refuses creating a contact with an embedded photo
		// payload via Outpost; strip any stored photo when restoring into a
		// Google Address Book so Restore succeeds cleanly.
		if google, err := googleAddressBookTx(ctx, q, book); err != nil {
			return err
		} else if google && HasPhoto(card) {
			empty := ""
			stripped, stripErr := EditCard(card, Edit{Photo: &empty})
			if stripErr != nil {
				return fmt.Errorf("strip google contact photo: %w", stripErr)
			}
			card = stripped
		}

		// Ensure the DAV member name is available in the destination Address Book.
		if davName != "" {
			inUse, err := q.ContactDAVNameInUse(ctx, sqlcgen.ContactDAVNameInUseParams{
				AddressBookID: trashed.AddressBookID,
				Name:          sql.NullString{String: davName, Valid: true},
			})
			if err != nil {
				return err
			}
			if inUse.Bool {
				davName = ""
			}
		}
		if davName == "" {
			inUse, err := q.ContactDAVNameInUse(ctx, sqlcgen.ContactDAVNameInUseParams{
				AddressBookID: trashed.AddressBookID,
				Name:          sql.NullString{String: contactID + ".vcf", Valid: true},
			})
			if err != nil {
				return err
			}
			if inUse.Bool {
				newID, err := id.New(id.PrefixContact)
				if err != nil {
					return err
				}
				contactID = newID
			}
		}

		restored, err = s.InsertContactTx(ctx, q, origin, workspace, trashed.AddressBookID, contactID, uid, davName, card)
		if err != nil {
			return err
		}

		// Preserve any Mail VIP linked to this Contact when Restore reassigns a
		// fresh Contact ID (synced Address Book after upstream delete completed).
		// Inserting into contacts before deleting from contact_trash also keeps
		// cleanup_mail_vips_on_contact_trash_delete from dropping the VIP link.
		if contactID != trashed.ID {
			if err := q.RepointMailVIPContact(ctx, sqlcgen.RepointMailVIPContactParams{
				NewContactID: sql.NullString{String: contactID, Valid: true},
				WorkspaceID:  workspace,
				OldContactID: sql.NullString{String: trashed.ID, Valid: true},
			}); err != nil {
				return err
			}
		}

		if _, err := q.DeleteContactTrash(ctx, sqlcgen.DeleteContactTrashParams{
			WorkspaceID: workspace,
			ID:          trashed.ID,
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
			WorkspaceID:  workspace,
			Pillar:       "contacts",
			ResourceType: "contact_trash",
			ResourceID:   trashed.ID,
			Op:           wsync.OpDelete,
		}); err != nil {
			return err
		}

		// Restore memberships into any former Contact Groups that still exist in
		// the same Address Book.
		var formerGroups []TrashGroupRef
		if trashed.GroupsJson != "" {
			_ = json.Unmarshal([]byte(trashed.GroupsJson), &formerGroups)
		}
		for _, ref := range formerGroups {
			if ref.ID == "" {
				continue
			}
			group, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{
				WorkspaceID: workspace,
				ID:          ref.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if group.AddressBookID != restored.AddressBookID {
				continue
			}
			if _, err := s.patchContactGroupTx(ctx, q, origin, group, nil, []groupMemberRef{memberRefFromContact(restored)}, nil); err != nil {
				return err
			}
		}

		return nil
	})
	return restored, err
}

// PermanentDeleteTrashContact removes one Contact from Trash permanently.
func (s *Service) PermanentDeleteTrashContact(ctx context.Context, p *authctx.Principal, trashID string) error {
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		deleted, err := q.DeleteContactTrash(ctx, sqlcgen.DeleteContactTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if err != nil {
			return err
		}
		if deleted == 0 {
			return httpx.NewProblem(404, "not_found", "Trashed contact not found")
		}
		return s.RecordChangeTx(ctx, q, wsync.AppendInput{
			WorkspaceID:  workspace,
			Pillar:       "contacts",
			ResourceType: "contact_trash",
			ResourceID:   trashID,
			Op:           wsync.OpDelete,
		})
	})
}

// EmptyTrash permanently deletes every Contact in the Workspace's Contacts
// Trash and returns the count of deleted contacts.
func (s *Service) EmptyTrash(ctx context.Context, p *authctx.Principal) (int64, error) {
	var count int64
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		ids, err := q.ListContactTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		count, err = q.EmptyContactTrash(ctx, workspace)
		if err != nil {
			return err
		}
		for _, contactID := range ids {
			if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
				WorkspaceID:  workspace,
				Pillar:       "contacts",
				ResourceType: "contact_trash",
				ResourceID:   contactID,
				Op:           wsync.OpDelete,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return count, err
}
