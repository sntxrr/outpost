package contacts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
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

// TrashRetentionDays is the number of days a trashed Contact or Address Book is
// kept before the daily maintenance job permanently removes it.
const TrashRetentionDays = 30

// TrashRetentionWindow is the duration corresponding to TrashRetentionDays.
const TrashRetentionWindow = TrashRetentionDays * 24 * time.Hour

const addressBookTrashPreviewContactLimit = 200

// TrashGroupRef records a Contact Group membership captured when a Contact was
// trashed, used both for the read-only Trash preview and to restore memberships
// in still-existing groups on Restore.
type TrashGroupRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// TrashAddressBookGroup snapshots one Contact Group and its member UIDs when a
// local Address Book is moved to Trash so atomic Restore recreates the group
// card and memberships faithfully.
type TrashAddressBookGroup struct {
	ID         string   `json:"id"`
	UID        string   `json:"uid"`
	Name       string   `json:"name"`
	Card       string   `json:"card"`
	DAVName    string   `json:"dav_name,omitempty"`
	MemberUIDs []string `json:"member_uids"`
}

// TrashAddressBookGroupSummary is one snapshotted Contact Group shown in a
// trashed Address Book's read-only preview.
type TrashAddressBookGroupSummary struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	MemberCount int    `json:"member_count"`
}

// TrashContactSummary is one trashed Contact row returned by ListTrash or
// previewed inside a trashed Address Book bundle.
type TrashContactSummary struct {
	ID                 string
	AddressBookID      string
	AddressBookName    string
	AddressBookTrashID string
	DisplayName        string
	FirstName          string
	LastName           string
	Organization       string
	HasPhoto           bool
	DeletedAt          string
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

// TrashListResult is a cursor-paginated page of individually trashed Contacts.
type TrashListResult struct {
	pagination.Page[TrashContactSummary]
	RetentionDays int
}

// TrashAddressBookSummary is one trashed local Address Book bundle returned by
// ListTrashAddressBooks.
type TrashAddressBookSummary struct {
	ID           string
	Name         string
	Slug         string
	Color        string
	DAVExposed   bool
	ContactCount int64
	GroupCount   int64
	DeletedAt    string
}

// TrashAddressBookDetail is the full read-only preview of one trashed local
// Address Book bundle, including its snapshotted groups and previewed contacts.
type TrashAddressBookDetail struct {
	TrashAddressBookSummary
	Groups   []TrashAddressBookGroupSummary
	Contacts []TrashContactSummary
}

// TrashAddressBookListResult is a cursor-paginated page of trashed local
// Address Book bundles.
type TrashAddressBookListResult struct {
	pagination.Page[TrashAddressBookSummary]
	RetentionDays int
}

// RestoredAddressBookBundle reports the restored Address Book along with how
// many contacts and groups were restored with it.
type RestoredAddressBookBundle struct {
	AddressBook      AddressBookView
	RestoredContacts int
	RestoredGroups   int
}

func (s *Service) trashCutoff() string {
	return db.FormatTime(s.clock.Now().UTC().Add(-TrashRetentionWindow))
}

func parseTrashAddressBookGroupsStrict(raw string) ([]TrashAddressBookGroup, error) {
	if raw == "" {
		return nil, nil
	}
	var groups []TrashAddressBookGroup
	if err := json.Unmarshal([]byte(raw), &groups); err != nil {
		return nil, fmt.Errorf("decode trashed address book groups: %w", err)
	}
	return groups, nil
}

func parseTrashAddressBookGroups(raw string) []TrashAddressBookGroup {
	groups, err := parseTrashAddressBookGroupsStrict(raw)
	if err != nil {
		return nil
	}
	return groups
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

func (s *Service) insertContactTrashRowTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	row sqlcgen.Contact,
	bookID sql.NullString,
	originalBookID string,
	bookName string,
	bookTrashID sql.NullString,
	formerGroups []TrashGroupRef,
	deletedAt string,
) error {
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
		ID:                    row.ID,
		WorkspaceID:           row.WorkspaceID,
		AddressBookID:         bookID,
		OriginalAddressBookID: originalBookID,
		AddressBookName:       bookName,
		AddressBookTrashID:    bookTrashID,
		Uid:                   row.Uid,
		DavName:               row.DavName,
		FirstName:             row.FirstName,
		LastName:              row.LastName,
		Organization:          row.Organization,
		Card:                  row.Card,
		GroupsJson:            string(groupsJSON),
		GroupsText:            strings.Join(names, "\n"),
		DeletedAt:             deletedAt,
	})
	return err
}

func (s *Service) snapshotContactTrashTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, formerGroups []TrashGroupRef) error {
	bookName := ""
	if book, err := GetAddressBookTx(ctx, q, row.WorkspaceID, row.AddressBookID); err == nil {
		bookName = book.Name
	} else {
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != 404 {
			return err
		}
	}
	return s.insertContactTrashRowTx(
		ctx,
		q,
		row,
		sql.NullString{String: row.AddressBookID, Valid: row.AddressBookID != ""},
		row.AddressBookID,
		bookName,
		sql.NullString{},
		formerGroups,
		db.FormatTime(s.clock.Now()),
	)
}

// ListTrash returns a keyset-paginated page of non-expired individually trashed
// Contacts ordered newest-deleted first. Contacts trashed as part of a local
// Address Book bundle are returned under ListTrashAddressBooks instead.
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
	cutoff := s.trashCutoff()
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListContactTrash(ctx, sqlcgen.ListContactTrashParams{
			WorkspaceID:    workspaceID,
			Cutoff:         cutoff,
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
				ID:                 row.ID,
				AddressBookID:      row.AddressBookID.String,
				AddressBookName:    row.ResolvedAddressBookName,
				AddressBookTrashID: row.AddressBookTrashID.String,
				DisplayName:        FormattedName(row.Card),
				FirstName:          row.FirstName,
				LastName:           row.LastName,
				Organization:       row.Organization,
				HasPhoto:           HasPhoto(row.Card),
				DeletedAt:          row.DeletedAt,
			})
		}
		return nil
	})
	return result, err
}

// GetTrashContact returns the full read-only preview of one non-expired trashed
// Contact (whether individually trashed or part of a trashed Address Book).
func (s *Service) GetTrashContact(ctx context.Context, workspaceID, trashID string) (TrashContactDetail, error) {
	var out TrashContactDetail
	cutoff := s.trashCutoff()
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetContactTrash(ctx, sqlcgen.GetContactTrashParams{
			WorkspaceID: workspaceID,
			ID:          trashID,
			Cutoff:      cutoff,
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
			ID:                 row.ID,
			AddressBookID:      row.AddressBookID.String,
			AddressBookName:    row.ResolvedAddressBookName,
			AddressBookTrashID: row.AddressBookTrashID.String,
			DisplayName:        displayName,
			FirstName:          row.FirstName,
			LastName:           row.LastName,
			Organization:       row.Organization,
			HasPhoto:           HasPhoto(row.Card),
			DeletedAt:          row.DeletedAt,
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

// RestoreTrashContact restores a non-expired trashed Contact back into its
// original Address Book (or a fallback writable local Address Book if the
// original Address Book was deleted).
func (s *Service) RestoreTrashContact(ctx context.Context, p *authctx.Principal, origin Origin, trashID string) (sqlcgen.Contact, error) {
	return s.RestoreTrashContactToBook(ctx, p, origin, trashID, "")
}

// RestoreTrashContactToBook restores a non-expired trashed Contact into
// destinationBookID when supplied, or back into its original Address Book (or a
// fallback writable Address Book when its original Address Book was deleted).
// It re-adds the Contact to any of its former Contact Groups that still exist
// in the destination Address Book and pushes updates through ProviderOutbox if
// the destination Address Book is synced.
func (s *Service) RestoreTrashContactToBook(ctx context.Context, p *authctx.Principal, origin Origin, trashID, destinationBookID string) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	var restored sqlcgen.Contact
	cutoff := s.trashCutoff()
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashed, err := q.GetContactTrash(ctx, sqlcgen.GetContactTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
			Cutoff:      cutoff,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed contact not found")
		}
		if err != nil {
			return err
		}

		book, sameOriginalBook, err := s.resolveTrashRestoreBookTx(ctx, q, origin, workspace, trashed, destinationBookID)
		if err != nil {
			return err
		}

		// Synced Address Book restore: if restoring into the same synced book
		// and an upstream delete push is still pending in the outbox, keep the
		// original ID, UID, and dav_name so the pending delete flips cleanly
		// back into a put. Once the delete has already reached the provider (or
		// when restoring into a different synced book), assign a fresh ID and
		// UID and clear dav_name so CardDAV servers never reject a PUT.
		reassignIdentity := false
		if book.SyncConnectionID.Valid && book.SyncConnectionID.String != "" {
			if !sameOriginalBook {
				reassignIdentity = true
			} else {
				pendingDelete, err := s.outbox.HasPendingContactDeleteTx(ctx, q, workspace, book.ID, trashed.ID)
				if err != nil {
					return err
				}
				if !pendingDelete {
					reassignIdentity = true
				}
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
		if !reassignIdentity && sameOriginalBook && trashed.DavName.Valid {
			davName = trashed.DavName.String
		}

		// If the synced delete already completed or another live contact or
		// group took this UID while the contact was in Trash, allocate a fresh
		// ID and UID and rewrite the vCard cleanly so a pending outbox delete
		// for the old ID is never overwritten with a mismatched UID.
		needFreshUID := reassignIdentity
		if !needFreshUID {
			if uidErr := EnsureAvailableAddressObjectUIDTx(ctx, q, workspace, book.ID, uid); uidErr != nil {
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
				AddressBookID: book.ID,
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
				AddressBookID: book.ID,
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

		restored, err = s.InsertContactTx(ctx, q, origin, workspace, book.ID, contactID, uid, davName, card)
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
		// the destination Address Book.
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

func (s *Service) resolveTrashRestoreBookTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	origin Origin,
	workspace string,
	trashed sqlcgen.GetContactTrashRow,
	destinationBookID string,
) (sqlcgen.AddressBook, bool, error) {
	if destinationBookID != "" {
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, destinationBookID); err != nil {
				return sqlcgen.AddressBook{}, false, err
			}
		}
		book, err := GetAddressBookTx(ctx, q, workspace, destinationBookID)
		if err != nil {
			return sqlcgen.AddressBook{}, false, err
		}
		return book, trashed.AddressBookID.Valid && trashed.AddressBookID.String == book.ID, nil
	}

	if trashed.AddressBookID.Valid && trashed.AddressBookID.String != "" {
		book, err := GetAddressBookTx(ctx, q, workspace, trashed.AddressBookID.String)
		if err == nil {
			if !origin.AllowsReadOnlyAddressBook() && book.ReadOnly {
				return sqlcgen.AddressBook{}, false, ErrReadOnlyAddressBook()
			}
			return book, true, nil
		}
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != 404 {
			return sqlcgen.AddressBook{}, false, err
		}
	}

	// Original Address Book was deleted: restore into the default/first writable
	// local Address Book, or create one if none exist in the Workspace.
	fallback, err := q.FindFallbackWritableAddressBook(ctx, workspace)
	if err == nil {
		return fallback, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.AddressBook{}, false, err
	}
	name := strings.TrimSpace(trashed.ResolvedAddressBookName)
	if name == "" {
		name = "Contacts"
	}
	created, err := s.CreateAddressBookTx(ctx, q, origin, workspace, "", name)
	if err != nil {
		return sqlcgen.AddressBook{}, false, err
	}
	return created, false, nil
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

// ListTrashAddressBooks returns a keyset-paginated page of non-expired trashed
// local Address Book bundles ordered newest-deleted first.
func (s *Service) ListTrashAddressBooks(ctx context.Context, workspaceID, cursorStr string, limit int) (TrashAddressBookListResult, error) {
	result := TrashAddressBookListResult{
		Page:          pagination.Page[TrashAddressBookSummary]{Items: []TrashAddressBookSummary{}},
		RetentionDays: TrashRetentionDays,
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cursor, err := ReadCursor(cursorStr, "", id.PrefixAddressBook)
	if err != nil {
		return result, err
	}
	cutoff := s.trashCutoff()
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListAddressBookTrash(ctx, sqlcgen.ListAddressBookTrashParams{
			Cutoff:         cutoff,
			WorkspaceID:    workspaceID,
			AfterDeletedAt: cursor.Timestamp,
			AfterID:        cursor.ID,
			PageLimit:      int64(limit + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListAddressBookTrashRow) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.DeletedAt}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			groups := parseTrashAddressBookGroups(row.GroupsJson)
			result.Items = append(result.Items, TrashAddressBookSummary{
				ID:           row.ID,
				Name:         row.Name,
				Slug:         row.Slug,
				Color:        row.Color,
				DAVExposed:   row.DavExposed,
				ContactCount: row.ContactCount,
				GroupCount:   int64(len(groups)),
				DeletedAt:    row.DeletedAt,
			})
		}
		return nil
	})
	return result, err
}

// GetTrashAddressBook returns the read-only preview of one non-expired trashed
// local Address Book bundle, including its snapshotted groups and contacts.
func (s *Service) GetTrashAddressBook(ctx context.Context, workspaceID, trashBookID string) (TrashAddressBookDetail, error) {
	var out TrashAddressBookDetail
	if !id.IsValid(id.PrefixAddressBook, trashBookID) {
		return out, httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
	}
	cutoff := s.trashCutoff()
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetAddressBookTrash(ctx, sqlcgen.GetAddressBookTrashParams{
			Cutoff:      cutoff,
			WorkspaceID: workspaceID,
			ID:          trashBookID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
		}
		if err != nil {
			return err
		}
		previewRows, err := q.ListContactTrashPreviewByAddressBookTrash(ctx, sqlcgen.ListContactTrashPreviewByAddressBookTrashParams{
			WorkspaceID:        workspaceID,
			AddressBookTrashID: sql.NullString{String: row.ID, Valid: true},
			Cutoff:             cutoff,
			PageLimit:          addressBookTrashPreviewContactLimit,
		})
		if err != nil {
			return err
		}
		rawGroups := parseTrashAddressBookGroups(row.GroupsJson)
		groups := make([]TrashAddressBookGroupSummary, 0, len(rawGroups))
		for _, g := range rawGroups {
			groups = append(groups, TrashAddressBookGroupSummary{
				ID:          g.ID,
				Name:        g.Name,
				MemberCount: len(g.MemberUIDs),
			})
		}
		contacts := make([]TrashContactSummary, 0, len(previewRows))
		for _, c := range previewRows {
			contacts = append(contacts, TrashContactSummary{
				ID:                 c.ID,
				AddressBookID:      c.AddressBookID.String,
				AddressBookName:    row.Name,
				AddressBookTrashID: row.ID,
				DisplayName:        FormattedName(c.Card),
				FirstName:          c.FirstName,
				LastName:           c.LastName,
				Organization:       c.Organization,
				HasPhoto:           HasPhoto(c.Card),
				DeletedAt:          c.DeletedAt,
			})
		}
		out = TrashAddressBookDetail{
			TrashAddressBookSummary: TrashAddressBookSummary{
				ID:           row.ID,
				Name:         row.Name,
				Slug:         row.Slug,
				Color:        row.Color,
				DAVExposed:   row.DavExposed,
				ContactCount: row.ContactCount,
				GroupCount:   int64(len(groups)),
				DeletedAt:    row.DeletedAt,
			},
			Groups:   groups,
			Contacts: contacts,
		}
		return nil
	})
	return out, err
}

func createRestoredAddressBookRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, name, preferredSlug, color string, davExposed bool) (sqlcgen.AddressBook, error) {
	// Always allocate a fresh Address Book ID on restore so CardDAV sync tokens
	// and CTags from before deletion are invalidated (forcing offline CardDAV
	// clients to do a clean full resync rather than silently missing changes).
	bookID, err := id.New(id.PrefixAddressBook)
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}

	if normalized, ok := NormalizeAddressBookColor(color); ok {
		color = normalized
	} else {
		next, err := NextAddressBookColorTx(ctx, q, workspaceID)
		if err != nil {
			return sqlcgen.AddressBook{}, err
		}
		color = next
	}

	base := strings.TrimSpace(preferredSlug)
	if base == "" {
		base = strings.Join(strings.FieldsFunc(strings.ToLower(name), func(r rune) bool {
			return !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9')
		}), "-")
		if base == "" {
			base = "address-book"
		}
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateRestoredAddressBook(ctx, sqlcgen.CreateRestoredAddressBookParams{
			ID:          bookID,
			WorkspaceID: workspaceID,
			Name:        name,
			Slug:        slug,
			Color:       color,
			DavExposed:  davExposed,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

// RestoreTrashAddressBook atomically restores a non-expired trashed local
// Address Book bundle along with its snapshotted Contact Groups, memberships,
// and grouped Contacts. Previously individually-trashed Contacts from the
// original book stay independent in Trash.
func (s *Service) RestoreTrashAddressBook(ctx context.Context, p *authctx.Principal, origin Origin, trashBookID string) (RestoredAddressBookBundle, error) {
	if err := origin.Validate(); err != nil {
		return RestoredAddressBookBundle{}, err
	}
	if origin.Kind() == OriginKindMCP {
		return RestoredAddressBookBundle{}, mcpForbidden("Address Book restore is not allowed")
	}
	if !id.IsValid(id.PrefixAddressBook, trashBookID) {
		return RestoredAddressBookBundle{}, httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
	}
	var out RestoredAddressBookBundle
	cutoff := s.trashCutoff()
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashedBook, err := q.GetAddressBookTrash(ctx, sqlcgen.GetAddressBookTrashParams{
			Cutoff:      cutoff,
			WorkspaceID: workspace,
			ID:          trashBookID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
		}
		if err != nil {
			return err
		}

		restoredBook, err := createRestoredAddressBookRowTx(
			ctx, q, workspace, trashedBook.Name, trashedBook.Slug, trashedBook.Color, trashedBook.DavExposed,
		)
		if err != nil {
			return err
		}
		if err := s.RecordAddressBookChangeTx(ctx, q, workspace, restoredBook.ID, wsync.OpUpsert); err != nil {
			return err
		}

		bundledContacts, err := q.ListContactTrashByAddressBookTrash(ctx, sqlcgen.ListContactTrashByAddressBookTrashParams{
			WorkspaceID:        workspace,
			AddressBookTrashID: sql.NullString{String: trashedBook.ID, Valid: true},
			Cutoff:             cutoff,
		})
		if err != nil {
			return err
		}

		remappedUIDs := make(map[string]string)
		restoredTrashContactIDs := make([]string, 0, len(bundledContacts))
		for _, tc := range bundledContacts {
			contactID := tc.ID
			if _, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: contactID}); err == nil {
				contactID, err = id.New(id.PrefixContact)
				if err != nil {
					return err
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}

			uid := tc.Uid
			card := tc.Card
			davName := ""
			if tc.DavName.Valid {
				davName = tc.DavName.String
			}

			if uidErr := EnsureAvailableAddressObjectUIDTx(ctx, q, workspace, restoredBook.ID, uid); uidErr != nil {
				var prob *httpx.Problem
				if !errors.As(uidErr, &prob) || prob.Status != 409 {
					return uidErr
				}
				if contactID == tc.ID {
					contactID, err = id.New(id.PrefixContact)
					if err != nil {
						return err
					}
				}
				newUIDSource, genErr := id.New(id.PrefixContact)
				if genErr != nil {
					return genErr
				}
				uid = NormalizeUID(newUIDSource)
				card = RewriteImportCard(card, uid, nil)
				davName = ""
				remappedUIDs[tc.Uid] = uid
			} else if davName == "" {
				if repaired, ok := RepairPersonCardUID(card); ok {
					card = repaired
				}
			}

			if davName != "" {
				inUse, err := q.ContactDAVNameInUse(ctx, sqlcgen.ContactDAVNameInUseParams{
					AddressBookID: restoredBook.ID,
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
					AddressBookID: restoredBook.ID,
					Name:          sql.NullString{String: contactID + ".vcf", Valid: true},
				})
				if err != nil {
					return err
				}
				if inUse.Bool {
					contactID, err = id.New(id.PrefixContact)
					if err != nil {
						return err
					}
				}
			}

			if _, err := s.InsertContactTx(ctx, q, origin, workspace, restoredBook.ID, contactID, uid, davName, card); err != nil {
				return err
			}
			if contactID != tc.ID {
				if err := q.RepointMailVIPContact(ctx, sqlcgen.RepointMailVIPContactParams{
					NewContactID: sql.NullString{String: contactID, Valid: true},
					WorkspaceID:  workspace,
					OldContactID: sql.NullString{String: tc.ID, Valid: true},
				}); err != nil {
					return err
				}
			}
			restoredTrashContactIDs = append(restoredTrashContactIDs, tc.ID)
		}

		snapshottedGroups, err := parseTrashAddressBookGroupsStrict(trashedBook.GroupsJson)
		if err != nil {
			return err
		}
		restoredGroupCount := 0
		for _, sg := range snapshottedGroups {
			groupID := sg.ID
			if groupID == "" {
				groupID, err = id.New(id.PrefixContactGroup)
				if err != nil {
					return err
				}
			} else if _, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: workspace, ID: groupID}); err == nil {
				groupID, err = id.New(id.PrefixContactGroup)
				if err != nil {
					return err
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}

			card := sg.Card
			projected, parseErr := ParseGroupCard(card)
			if parseErr != nil {
				projected = GroupCard{
					UID:        sg.UID,
					Name:       sg.Name,
					MemberUIDs: append([]string(nil), sg.MemberUIDs...),
				}
				card = NewGroupCardStyle(projected.UID, projected.Name, GroupStyleApple)
			}
			if projected.UID == "" {
				projected.UID = sg.UID
			}
			if projected.Name == "" {
				projected.Name = sg.Name
			}

			memberSet := make(map[string]struct{}, len(projected.MemberUIDs)+len(sg.MemberUIDs))
			mergedMembers := make([]string, 0, len(projected.MemberUIDs)+len(sg.MemberUIDs))
			var groupAddRaw, groupRemoveNorm []string
			remappedInGroup := make(map[string]struct{})
			addMember := func(uid string) {
				if uid == "" {
					return
				}
				if mapped, ok := remappedUIDs[uid]; ok {
					if _, done := remappedInGroup[uid]; !done {
						remappedInGroup[uid] = struct{}{}
						groupRemoveNorm = append(groupRemoveNorm, uid)
						groupAddRaw = append(groupAddRaw, mapped)
					}
					uid = mapped
				}
				if _, seen := memberSet[uid]; seen {
					return
				}
				memberSet[uid] = struct{}{}
				mergedMembers = append(mergedMembers, uid)
			}
			for _, u := range projected.MemberUIDs {
				addMember(u)
			}
			for _, u := range sg.MemberUIDs {
				addMember(u)
			}
			projected.MemberUIDs = mergedMembers

			if len(groupRemoveNorm) > 0 {
				card = EditGroupCard(card, nil, groupAddRaw, groupRemoveNorm)
			}

			if _, err := s.InsertContactGroupTx(ctx, q, origin, workspace, restoredBook.ID, groupID, sg.DAVName, card, projected); err != nil {
				return err
			}
			restoredGroupCount++
		}

		// Reconnect any previously individually-trashed Contacts that came from
		// this book and are still waiting in Trash so restoring/undoing a book
		// delete restores their link (including former groups) while keeping
		// them independent in Trash.
		relinkedIDs, err := q.RelinkIndependentContactTrashOnBookRestore(ctx, sqlcgen.RelinkIndependentContactTrashOnBookRestoreParams{
			NewAddressBookID: sql.NullString{String: restoredBook.ID, Valid: true},
			AddressBookName:  restoredBook.Name,
			WorkspaceID:      workspace,
			OldAddressBookID: trashedBook.ID,
		})
		if err != nil {
			return err
		}
		for _, relinkedID := range relinkedIDs {
			if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
				WorkspaceID:  workspace,
				Pillar:       "contacts",
				ResourceType: "contact_trash",
				ResourceID:   relinkedID,
				Op:           wsync.OpUpsert,
			}); err != nil {
				return err
			}
		}

		// Delete the address_book_trash row AFTER inserting contacts into live
		// contacts so ON DELETE CASCADE on contact_trash cleans contact_trash_fts
		// while cleanup_mail_vips_on_contact_trash_delete preserves mail_vips.
		if _, err := q.DeleteAddressBookTrash(ctx, sqlcgen.DeleteAddressBookTrashParams{
			WorkspaceID: workspace,
			ID:          trashedBook.ID,
		}); err != nil {
			return err
		}
		for _, contactTrashID := range restoredTrashContactIDs {
			if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
				WorkspaceID:  workspace,
				Pillar:       "contacts",
				ResourceType: "contact_trash",
				ResourceID:   contactTrashID,
				Op:           wsync.OpDelete,
			}); err != nil {
				return err
			}
		}
		if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
			WorkspaceID:  workspace,
			Pillar:       "contacts",
			ResourceType: "address_book_trash",
			ResourceID:   trashedBook.ID,
			Op:           wsync.OpDelete,
		}); err != nil {
			return err
		}

		view, err := AddressBookViewTx(ctx, q, restoredBook)
		if err != nil {
			return err
		}
		out = RestoredAddressBookBundle{
			AddressBook:      view,
			RestoredContacts: len(restoredTrashContactIDs),
			RestoredGroups:   restoredGroupCount,
		}
		return nil
	})
	return out, err
}

// PermanentDeleteTrashAddressBook permanently deletes one trashed local Address
// Book bundle and all of its linked trashed Contacts (cleaning contact_trash_fts
// and mail_vips via triggers) while leaving independent trashed Contacts intact.
func (s *Service) PermanentDeleteTrashAddressBook(ctx context.Context, p *authctx.Principal, trashBookID string) error {
	if !id.IsValid(id.PrefixAddressBook, trashBookID) {
		return httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
	}
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		contactIDs, err := q.ListContactTrashIDsByAddressBookTrash(ctx, sqlcgen.ListContactTrashIDsByAddressBookTrashParams{
			WorkspaceID:        workspace,
			AddressBookTrashID: sql.NullString{String: trashBookID, Valid: true},
		})
		if err != nil {
			return err
		}
		deleted, err := q.DeleteAddressBookTrash(ctx, sqlcgen.DeleteAddressBookTrashParams{
			WorkspaceID: workspace,
			ID:          trashBookID,
		})
		if err != nil {
			return err
		}
		if deleted == 0 {
			return httpx.NewProblem(404, "not_found", "Trashed Address Book not found")
		}
		for _, contactID := range contactIDs {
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
		return s.RecordChangeTx(ctx, q, wsync.AppendInput{
			WorkspaceID:  workspace,
			Pillar:       "contacts",
			ResourceType: "address_book_trash",
			ResourceID:   trashBookID,
			Op:           wsync.OpDelete,
		})
	})
}

// EmptyTrash permanently deletes every trashed Contact and trashed Address Book
// bundle in the Workspace and returns the count of top-level Trash entries
// permanently deleted (independent Contacts + Address Book bundles).
func (s *Service) EmptyTrash(ctx context.Context, p *authctx.Principal) (int64, error) {
	var count int64
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		independentContacts, err := q.CountIndependentContactTrashInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		contactIDs, err := q.ListContactTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		bookIDs, err := q.ListAddressBookTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		deletedBooks, err := q.EmptyAddressBookTrash(ctx, workspace)
		if err != nil {
			return err
		}
		if _, err := q.EmptyContactTrash(ctx, workspace); err != nil {
			return err
		}
		for _, contactID := range contactIDs {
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
		for _, bookID := range bookIDs {
			if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
				WorkspaceID:  workspace,
				Pillar:       "contacts",
				ResourceType: "address_book_trash",
				ResourceID:   bookID,
				Op:           wsync.OpDelete,
			}); err != nil {
				return err
			}
		}
		count = independentContacts + deletedBooks
		return nil
	})
	return count, err
}
