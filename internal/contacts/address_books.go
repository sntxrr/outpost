package contacts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const googleSyncConnectionKind = "google"

// AddressBookView is the read projection of an Address Book including its
// write capabilities and live Contact count.
type AddressBookView struct {
	ID               string
	Name             string
	Slug             string
	Color            string
	Writable         bool
	SyncConnectionID string
	DAVExposed       bool
	PhotosWritable   bool
	ContactCount     int64
}

// AddressBookPatch updates an Address Book's name and/or display color. Name
// edits are refused on synced Address Books; color-only edits succeed on both
// local and synced Address Books.
type AddressBookPatch struct {
	Name  *string
	Color *string
}

// LocalAddressBookView builds an AddressBookView without counting Contacts
// (for newly created Address Books that hold zero Contacts).
func LocalAddressBookView(row sqlcgen.AddressBook, google bool) AddressBookView {
	writable := !row.ReadOnly
	return AddressBookView{
		ID:               row.ID,
		Name:             row.Name,
		Slug:             row.Slug,
		Color:            row.Color,
		Writable:         writable,
		SyncConnectionID: row.SyncConnectionID.String,
		DAVExposed:       row.DavExposed,
		PhotosWritable:   writable && !google,
	}
}

// AddressBookViewTx projects an Address Book row with its Contact count and
// Google Contacts photo capability inside an existing query context.
func AddressBookViewTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.AddressBook) (AddressBookView, error) {
	google, err := googleAddressBookTx(ctx, q, row)
	if err != nil {
		return AddressBookView{}, err
	}
	book := LocalAddressBookView(row, google)
	book.ContactCount, err = q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{
		WorkspaceID:   row.WorkspaceID,
		AddressBookID: row.ID,
	})
	return book, err
}

// ListAddressBooks returns a cursor-paginated page of Address Books in
// workspaceID.
func (s *Service) ListAddressBooks(ctx context.Context, workspaceID, rawCursor string, limit int) (pagination.Page[AddressBookView], error) {
	cursor, err := ReadCursor(rawCursor, "books", id.PrefixAddressBook)
	if err != nil {
		return pagination.Page[AddressBookView]{}, err
	}
	q := s.store.Queries()
	rows, err := q.ListAddressBooks(ctx, sqlcgen.ListAddressBooksParams{
		WorkspaceID: workspaceID,
		ID:          cursor.ID,
		Limit:       int64(limit + 1),
	})
	if err != nil && isMissingAddressBookColorColumn(err) {
		legacyRows, legacyErr := q.ListAddressBooksLegacy(ctx, sqlcgen.ListAddressBooksLegacyParams{
			WorkspaceID: workspaceID,
			ID:          cursor.ID,
			Limit:       int64(limit + 1),
		})
		if legacyErr != nil {
			return pagination.Page[AddressBookView]{}, legacyErr
		}
		rows = make([]sqlcgen.AddressBook, 0, len(legacyRows))
		for _, r := range legacyRows {
			rows = append(rows, sqlcgen.AddressBook{
				ID:               r.ID,
				WorkspaceID:      r.WorkspaceID,
				Name:             r.Name,
				Slug:             r.Slug,
				DavRevision:      r.DavRevision,
				ReadOnly:         r.ReadOnly,
				SyncConnectionID: r.SyncConnectionID,
				DavExposed:       r.DavExposed,
				Color:            AddressBookPalette[0],
			})
		}
		err = nil
	}
	if err != nil {
		return pagination.Page[AddressBookView]{}, err
	}
	items := make([]AddressBookView, 0, len(rows))
	for _, r := range rows {
		book, err := AddressBookViewTx(ctx, q, r)
		if err != nil {
			return pagination.Page[AddressBookView]{}, err
		}
		items = append(items, book)
	}
	return BuildPage(items, limit, func(r AddressBookView) (pagination.Cursor, error) {
		return pagination.Cursor{Timestamp: "books", ID: r.ID}, nil
	})
}

// GetAddressBookTx loads an Address Book in workspaceID or returns 404.
func GetAddressBookTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) (sqlcgen.AddressBook, error) {
	if !id.IsValid(id.PrefixAddressBook, bookID) {
		return sqlcgen.AddressBook{}, httpx.NewProblem(404, "not_found", "Address Book not found")
	}
	row, err := q.GetAddressBook(ctx, sqlcgen.GetAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
	})
	if err != nil && isMissingAddressBookColorColumn(err) {
		legacy, legacyErr := q.GetAddressBookLegacy(ctx, sqlcgen.GetAddressBookLegacyParams{
			WorkspaceID: workspaceID,
			ID:          bookID,
		})
		if legacyErr != nil {
			err = legacyErr
		} else {
			row = sqlcgen.AddressBook{
				ID:               legacy.ID,
				WorkspaceID:      legacy.WorkspaceID,
				Name:             legacy.Name,
				Slug:             legacy.Slug,
				DavRevision:      legacy.DavRevision,
				ReadOnly:         legacy.ReadOnly,
				SyncConnectionID: legacy.SyncConnectionID,
				DavExposed:       legacy.DavExposed,
				Color:            AddressBookPalette[0],
			}
			err = nil
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		return row, httpx.NewProblem(404, "not_found", "Address Book not found")
	}
	return row, err
}

// CheckAddressBookTx verifies that bookID exists in workspaceID.
func CheckAddressBookTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) error {
	_, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
	return err
}

// WritableAddressBookTx checks that an Address Book exists and accepts local
// mutations.
func WritableAddressBookTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) error {
	row, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
	if err == nil && row.ReadOnly {
		err = ErrReadOnlyAddressBook()
	}
	return err
}

func localAddressBookForEditTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) (sqlcgen.AddressBook, error) {
	row, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
	if err == nil && row.SyncConnectionID.Valid {
		err = httpx.NewProblem(409, "synced_address_book", "This Address Book follows a provider account. Change it there, or disconnect the account in Settings.")
	}
	return row, err
}

func googleAddressBookTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.AddressBook) (bool, error) {
	if !row.SyncConnectionID.Valid {
		return false, nil
	}
	kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.SyncConnectionID.String,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return kind == googleSyncConnectionKind, err
}

// refuseGooglePhotoTx refuses a card for Google Contacts that adds or changes
// a photo. before is the card it replaces, or empty for a new one.
func refuseGooglePhotoTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, before, after string) error {
	if !AddsPhoto(before, after) {
		return nil
	}
	book, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
	if err != nil {
		return err
	}
	google, err := googleAddressBookTx(ctx, q, book)
	if err == nil && google {
		err = httpx.NewProblem(403, "contact_photo_read_only", "Outpost can't send photos to Google Contacts yet. Change the photo in Google Contacts.")
	}
	return err
}

func createAddressBookRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, name, color string) (sqlcgen.AddressBook, error) {
	if color == "" {
		next, err := NextAddressBookColorTx(ctx, q, workspaceID)
		if err != nil {
			return sqlcgen.AddressBook{}, err
		}
		color = next
	}
	base := strings.Join(strings.FieldsFunc(strings.ToLower(name), func(r rune) bool {
		return !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9')
	}), "-")
	if base == "" {
		base = "address-book"
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID:          bookID,
			WorkspaceID: workspaceID,
			Name:        name,
			Slug:        slug,
			Color:       color,
		})
		if err != nil && isMissingAddressBookColorColumn(err) {
			legacy, legacyErr := q.CreateAddressBookLegacy(ctx, sqlcgen.CreateAddressBookLegacyParams{
				ID:          bookID,
				WorkspaceID: workspaceID,
				Name:        name,
				Slug:        slug,
			})
			if legacyErr != nil {
				err = legacyErr
			} else {
				row = sqlcgen.AddressBook{
					ID:               legacy.ID,
					WorkspaceID:      legacy.WorkspaceID,
					Name:             legacy.Name,
					Slug:             legacy.Slug,
					DavRevision:      legacy.DavRevision,
					ReadOnly:         legacy.ReadOnly,
					SyncConnectionID: legacy.SyncConnectionID,
					DavExposed:       legacy.DavExposed,
					Color:            color,
				}
				err = nil
			}
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

// CreateAddressBookTx creates an Address Book inside the caller's write
// transaction with the next unused palette color and records the Workspace
// change. When bookID is empty, a fresh Address Book ID is generated.
func (s *Service) CreateAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, rawName string) (sqlcgen.AddressBook, error) {
	return s.CreateAddressBookWithColorTx(ctx, q, origin, workspaceID, bookID, rawName, "")
}

// CreateAddressBookWithColorTx creates an Address Book inside the caller's
// write transaction and records the Workspace change. When rawColor is empty,
// it chooses the next unused preset color in workspaceID.
func (s *Service) CreateAddressBookWithColorTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, rawName, rawColor string) (sqlcgen.AddressBook, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	name := rawName
	if origin.Kind() != OriginKindProviderMirror {
		name = strings.TrimSpace(rawName)
		if name == "" {
			return sqlcgen.AddressBook{}, httpx.NewProblem(422, "invalid_address_book_name", "Enter an Address Book name")
		}
	}
	color := ""
	if rawColor != "" {
		normalized, ok := NormalizeAddressBookColor(rawColor)
		if !ok {
			return sqlcgen.AddressBook{}, httpx.NewProblem(422, "invalid_address_book_color", "Color must be a #rrggbb hex value")
		}
		color = normalized
	}
	if bookID == "" {
		var err error
		bookID, err = id.New(id.PrefixAddressBook)
		if err != nil {
			return sqlcgen.AddressBook{}, err
		}
	}
	row, err := createAddressBookRowTx(ctx, q, workspaceID, bookID, name, color)
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}
	if err := s.RecordAddressBookChangeTx(ctx, q, workspaceID, row.ID, wsync.OpUpsert); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	return row, nil
}

// UpdateAddressBook updates an Address Book's name and/or display color inside
// an authorized write transaction. Name edits are refused on synced Address
// Books with 409 synced_address_book, while color-only updates succeed on both
// local and synced Address Books.
func (s *Service) UpdateAddressBook(ctx context.Context, p *authctx.Principal, origin Origin, bookID string, patch AddressBookPatch) (AddressBookView, error) {
	if err := origin.Validate(); err != nil {
		return AddressBookView{}, err
	}
	validated, err := validateAddressBookPatch(origin, patch)
	if err != nil {
		return AddressBookView{}, err
	}
	var out AddressBookView
	err = s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := s.UpdateAddressBookTx(ctx, q, origin, workspace, bookID, validated)
		if err != nil {
			return err
		}
		out, err = AddressBookViewTx(ctx, q, row)
		return err
	})
	return out, err
}

func validateAddressBookPatch(origin Origin, patch AddressBookPatch) (AddressBookPatch, error) {
	if patch.Name == nil && patch.Color == nil {
		return AddressBookPatch{}, httpx.NewProblem(422, "invalid_address_book_settings", "Supply an Address Book name or color")
	}
	out := patch
	if patch.Name != nil && origin.Kind() != OriginKindProviderMirror {
		trimmed := strings.TrimSpace(*patch.Name)
		if trimmed == "" || len(trimmed) > 128 {
			return AddressBookPatch{}, httpx.NewProblem(422, "invalid_address_book_name", "Enter an Address Book name")
		}
		out.Name = &trimmed
	}
	if patch.Color != nil {
		normalized, ok := NormalizeAddressBookColor(*patch.Color)
		if !ok {
			return AddressBookPatch{}, httpx.NewProblem(422, "invalid_address_book_color", "Color must be a #rrggbb hex value")
		}
		out.Color = &normalized
	}
	return out, nil
}

// UpdateAddressBookTx updates an Address Book's name and/or color inside the
// caller's write transaction. Non-mirror origins refuse name edits on synced
// Address Books while allowing color-only updates.
func (s *Service) UpdateAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, patch AddressBookPatch) (sqlcgen.AddressBook, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	validated, err := validateAddressBookPatch(origin, patch)
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}
	row, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}
	if validated.Name != nil && origin.Kind() != OriginKindProviderMirror && row.SyncConnectionID.Valid {
		return sqlcgen.AddressBook{}, httpx.NewProblem(409, "synced_address_book", "This Address Book follows a provider account. Change it there, or disconnect the account in Settings.")
	}
	nextName := row.Name
	if validated.Name != nil {
		nextName = *validated.Name
	}
	nextColor := row.Color
	if validated.Color != nil {
		nextColor = *validated.Color
	}
	if nextName != row.Name || nextColor != row.Color {
		// The slug, and so the CardDAV URL, stays the same.
		row, err = q.UpdateAddressBook(ctx, sqlcgen.UpdateAddressBookParams{
			WorkspaceID: workspaceID,
			ID:          row.ID,
			Name:        nextName,
			Color:       nextColor,
		})
		if err != nil {
			return sqlcgen.AddressBook{}, err
		}
		if err := s.RecordAddressBookChangeTx(ctx, q, workspaceID, row.ID, wsync.OpUpsert); err != nil {
			return sqlcgen.AddressBook{}, err
		}
	}
	// Record an explicit user color choice even on a no-op PATCH so the first
	// sync does not overwrite the chosen color with a provider default.
	if validated.Color != nil && row.SyncConnectionID.Valid && origin.Kind() != OriginKindProviderMirror {
		if err := q.SetDAVAddressBookColorPreference(ctx, sqlcgen.SetDAVAddressBookColorPreferenceParams{
			WorkspaceID:   workspaceID,
			AddressBookID: sql.NullString{String: row.ID, Valid: true},
		}); err != nil {
			return sqlcgen.AddressBook{}, err
		}
	}
	return row, nil
}

// RenameAddressBook renames a local Address Book inside an authorized write
// transaction.
func (s *Service) RenameAddressBook(ctx context.Context, p *authctx.Principal, origin Origin, bookID, rawName string) (AddressBookView, error) {
	return s.UpdateAddressBook(ctx, p, origin, bookID, AddressBookPatch{Name: &rawName})
}

// RenameAddressBookTx renames an Address Book inside the caller's write
// transaction. Non-mirror origins refuse synced Address Books.
func (s *Service) RenameAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, name string) (sqlcgen.AddressBook, error) {
	return s.UpdateAddressBookTx(ctx, q, origin, workspaceID, bookID, AddressBookPatch{Name: &name})
}

// DeleteAddressBook deletes a local Address Book along with its Contacts and
// Contact Groups inside an authorized write transaction.
func (s *Service) DeleteAddressBook(ctx context.Context, p *authctx.Principal, origin Origin, bookID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Address Book deletion is not allowed")
	}
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		return s.DeleteAddressBookTx(ctx, q, origin, workspace, bookID)
	})
}

// DeleteAddressBookTx removes each Contact Group and Contact in bookID (so
// native CardDAV clients, live FTS5, and the Birthdays calendar see them go),
// then deletes the Address Book itself and records the Workspace change.
//
// For local Address Books deleted by a User (origin.TrashesOnDelete()), the
// book, its snapshotted Contact Groups and memberships, and its live Contacts
// move atomically into recoverable 30-day Trash (address_book_trash + linked
// contact_trash rows), preserving mail_vips and leaving previously individually-
// trashed Contacts unlinked and independent in Trash.
//
// For synced Address Book disconnects (OriginProviderMirror), all live Contacts,
// Contact Groups, and that book's contact_trash rows are explicitly purged so
// disconnecting a synced account leaves zero orphaned data.
func (s *Service) DeleteAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Address Book deletion is not allowed")
	}
	var book sqlcgen.AddressBook
	if origin.Kind() != OriginKindProviderMirror {
		var err error
		book, err = localAddressBookForEditTx(ctx, q, workspaceID, bookID)
		if err != nil {
			return err
		}
	} else {
		row, err := GetAddressBookTx(ctx, q, workspaceID, bookID)
		if err == nil {
			book = row
		} else {
			var prob *httpx.Problem
			if !errors.As(err, &prob) || prob.Status != 404 {
				return err
			}
		}
	}

	if origin.TrashesOnDelete() && !book.SyncConnectionID.Valid {
		return s.trashLocalAddressBookTx(ctx, q, workspaceID, book)
	}

	groups, err := q.ListAddressBookGroupIDs(ctx, sqlcgen.ListAddressBookGroupIDsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
	})
	if err != nil {
		return err
	}
	for _, groupID := range groups {
		if err := s.DeleteContactGroupByIDTx(ctx, q, OriginProviderMirror(), workspaceID, groupID); err != nil {
			return err
		}
	}
	people, err := q.ListAddressBookContactIDs(ctx, sqlcgen.ListAddressBookContactIDsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
	})
	if err != nil {
		return err
	}
	for _, contactID := range people {
		if err := s.DeleteContactByIDTx(ctx, q, OriginProviderMirror(), workspaceID, contactID); err != nil {
			return err
		}
	}

	// Explicitly purge this Address Book's contact_trash rows so disconnecting a
	// synced account ("Remove synced data") leaves zero orphaned Trash, FTS, or
	// mail_vips rows now that contact_trash.address_book_id is ON DELETE SET NULL.
	bookIDNull := sql.NullString{String: bookID, Valid: true}
	purgedTrashIDs, err := q.ListContactTrashIDsByAddressBook(ctx, sqlcgen.ListContactTrashIDsByAddressBookParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookIDNull,
	})
	if err != nil {
		return err
	}
	if len(purgedTrashIDs) > 0 {
		if _, err := q.DeleteContactTrashByAddressBook(ctx, sqlcgen.DeleteContactTrashByAddressBookParams{
			WorkspaceID:   workspaceID,
			AddressBookID: bookIDNull,
		}); err != nil {
			return err
		}
		for _, trashID := range purgedTrashIDs {
			if err := s.RecordChangeTx(ctx, q, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "contacts",
				ResourceType: "contact_trash",
				ResourceID:   trashID,
				Op:           wsync.OpDelete,
			}); err != nil {
				return err
			}
		}
	}

	if err := q.DeleteAddressBook(ctx, sqlcgen.DeleteAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
	}); err != nil {
		return err
	}
	return s.RecordAddressBookChangeTx(ctx, q, workspaceID, bookID, wsync.OpDelete)
}

func (s *Service) trashLocalAddressBookTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, book sqlcgen.AddressBook) error {
	// 1. Snapshot all Contact Groups and their memberships BEFORE removing groups.
	groups, err := q.ListAddressBookGroupsForTrash(ctx, sqlcgen.ListAddressBookGroupsForTrashParams{
		WorkspaceID:   workspaceID,
		AddressBookID: book.ID,
	})
	if err != nil {
		return err
	}
	memberRows, err := q.ListAddressBookGroupMembersForTrash(ctx, sqlcgen.ListAddressBookGroupMembersForTrashParams{
		WorkspaceID:   workspaceID,
		AddressBookID: book.ID,
	})
	if err != nil {
		return err
	}
	membersByGroup := make(map[string][]string, len(groups))
	groupsByUID := make(map[string][]TrashGroupRef)
	for _, m := range memberRows {
		membersByGroup[m.GroupID] = append(membersByGroup[m.GroupID], m.MemberUid)
		groupsByUID[m.MemberUid] = append(groupsByUID[m.MemberUid], TrashGroupRef{
			ID:   m.GroupID,
			Name: m.GroupName,
		})
	}
	groupSnapshots := make([]TrashAddressBookGroup, 0, len(groups))
	for _, g := range groups {
		memberUIDs := membersByGroup[g.ID]
		if memberUIDs == nil {
			memberUIDs = []string{}
		}
		groupSnapshots = append(groupSnapshots, TrashAddressBookGroup{
			ID:         g.ID,
			UID:        g.Uid,
			Name:       g.Name,
			Card:       g.Card,
			DAVName:    g.DavName.String,
			MemberUIDs: memberUIDs,
		})
	}
	groupsJSON, err := json.Marshal(groupSnapshots)
	if err != nil {
		return err
	}

	// 2. Insert the Address Book snapshot into address_book_trash.
	deletedAt := db.FormatTime(s.clock.Now())
	if _, err := q.InsertAddressBookTrash(ctx, sqlcgen.InsertAddressBookTrashParams{
		ID:          book.ID,
		WorkspaceID: workspaceID,
		Name:        book.Name,
		Slug:        book.Slug,
		Color:       book.Color,
		DavExposed:  book.DavExposed,
		GroupsJson:  string(groupsJSON),
		DeletedAt:   deletedAt,
	}); err != nil {
		return err
	}

	// 3. Keep any previously individually-trashed Contacts unlinked and
	// independent, refreshing their snapshotted address_book_name before
	// deleting address_books sets address_book_id to NULL.
	if err := q.SyncContactTrashAddressBookName(ctx, sqlcgen.SyncContactTrashAddressBookNameParams{
		AddressBookName: book.Name,
		WorkspaceID:     workspaceID,
		AddressBookID:   sql.NullString{String: book.ID, Valid: true},
	}); err != nil {
		return err
	}

	// 4. Remove live Contact Groups (CardDAV + workspace changes + FTS).
	for _, g := range groups {
		if err := s.DeleteContactGroupTx(ctx, q, OriginProviderMirror(), g); err != nil {
			return err
		}
	}

	// 5. Snapshot every live Contact into contact_trash linked to
	// address_book_trash_id BEFORE deleting from contacts so mail_vips
	// triggers preserve VIP links and in:trash FTS5 indexes them.
	people, err := q.ListAddressBookContactsForTrash(ctx, sqlcgen.ListAddressBookContactsForTrashParams{
		WorkspaceID:   workspaceID,
		AddressBookID: book.ID,
	})
	if err != nil {
		return err
	}
	bookTrashID := sql.NullString{String: book.ID, Valid: true}
	for _, person := range people {
		if err := s.insertContactTrashRowTx(
			ctx,
			q,
			person,
			sql.NullString{},
			"",
			book.Name,
			bookTrashID,
			groupsByUID[person.Uid],
			deletedAt,
		); err != nil {
			return err
		}
		if err := s.deleteContactRowTx(ctx, q, OriginProviderMirror(), person, ContactFollowActionDefault, false, nil); err != nil {
			return err
		}
	}

	// 6. Delete the live Address Book row (frees slug uniqueness and sets
	// address_book_id = NULL on pre-existing independent contact_trash rows).
	if err := q.DeleteAddressBook(ctx, sqlcgen.DeleteAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          book.ID,
	}); err != nil {
		return err
	}
	if err := s.RecordAddressBookChangeTx(ctx, q, workspaceID, book.ID, wsync.OpDelete); err != nil {
		return err
	}
	return s.RecordChangeTx(ctx, q, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "contacts",
		ResourceType: "address_book_trash",
		ResourceID:   book.ID,
		Op:           wsync.OpUpsert,
	})
}

// SetAddressBookDAVExposedTx toggles native CardDAV exposure for bookID and
// records the Workspace change when the value actually changed.
func (s *Service) SetAddressBookDAVExposedTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, exposed bool) (sqlcgen.AddressBook, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	if origin.Kind() != OriginKindProviderMirror {
		if _, err := GetAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return sqlcgen.AddressBook{}, err
		}
	}
	book, err := q.SetAddressBookDAVExposed(ctx, sqlcgen.SetAddressBookDAVExposedParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
		DavExposed:  exposed,
	})
	if err == nil {
		if err := s.RecordAddressBookChangeTx(ctx, q, book.WorkspaceID, book.ID, wsync.OpUpsert); err != nil {
			return sqlcgen.AddressBook{}, err
		}
		return book, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.AddressBook{}, err
	}
	return q.GetAddressBook(ctx, sqlcgen.GetAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
	})
}

// SetAddressBookReadOnlyTx updates a synced Address Book's read-only flag from
// a provider mirror origin and records the Workspace change when it changed.
func (s *Service) SetAddressBookReadOnlyTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, readOnly bool) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() != OriginKindProviderMirror {
		return ErrInvalidOrigin
	}
	book, err := q.SetAddressBookReadOnly(ctx, sqlcgen.SetAddressBookReadOnlyParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
		ReadOnly:    readOnly,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Unchanged.
	}
	if err != nil {
		return err
	}
	return s.RecordAddressBookChangeTx(ctx, q, book.WorkspaceID, book.ID, wsync.OpUpsert)
}

// DetachSyncedAddressBookTx turns a mirrored Address Book into a local writable
// Address Book and records the Workspace change.
func (s *Service) DetachSyncedAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() != OriginKindProviderMirror {
		return ErrInvalidOrigin
	}
	if err := q.DetachSyncedAddressBook(ctx, sqlcgen.DetachSyncedAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
	}); err != nil {
		return err
	}
	if err := s.syncAddressBookBirthdaysDAVTx(ctx, q, workspaceID, bookID); err != nil {
		return err
	}
	return s.RecordAddressBookChangeTx(ctx, q, workspaceID, bookID, wsync.OpUpsert)
}
