package contacts

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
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
	Writable         bool
	SyncConnectionID string
	DAVExposed       bool
	PhotosWritable   bool
	ContactCount     int64
}

// LocalAddressBookView builds an AddressBookView without counting Contacts
// (for newly created Address Books that hold zero Contacts).
func LocalAddressBookView(row sqlcgen.AddressBook, google bool) AddressBookView {
	writable := !row.ReadOnly
	return AddressBookView{
		ID:               row.ID,
		Name:             row.Name,
		Slug:             row.Slug,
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

func createAddressBookRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, name string) (sqlcgen.AddressBook, error) {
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
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

// CreateAddressBookTx creates an Address Book inside the caller's write
// transaction and records the Workspace change. When bookID is empty, a fresh
// Address Book ID is generated.
func (s *Service) CreateAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, rawName string) (sqlcgen.AddressBook, error) {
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
	if bookID == "" {
		var err error
		bookID, err = id.New(id.PrefixAddressBook)
		if err != nil {
			return sqlcgen.AddressBook{}, err
		}
	}
	row, err := createAddressBookRowTx(ctx, q, workspaceID, bookID, name)
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}
	if err := s.RecordAddressBookChangeTx(ctx, q, workspaceID, row.ID, wsync.OpUpsert); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	return row, nil
}

// RenameAddressBook renames a local Address Book inside an authorized write
// transaction.
func (s *Service) RenameAddressBook(ctx context.Context, p *authctx.Principal, origin Origin, bookID, rawName string) (AddressBookView, error) {
	if err := origin.Validate(); err != nil {
		return AddressBookView{}, err
	}
	name := strings.TrimSpace(rawName)
	if name == "" {
		return AddressBookView{}, httpx.NewProblem(422, "invalid_address_book_name", "Enter an Address Book name")
	}
	var out AddressBookView
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := s.RenameAddressBookTx(ctx, q, origin, workspace, bookID, name)
		if err != nil {
			return err
		}
		out, err = AddressBookViewTx(ctx, q, row)
		return err
	})
	return out, err
}

// RenameAddressBookTx renames an Address Book inside the caller's write
// transaction. Non-mirror origins refuse synced Address Books.
func (s *Service) RenameAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, name string) (sqlcgen.AddressBook, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.AddressBook{}, err
	}
	var row sqlcgen.AddressBook
	var err error
	if origin.Kind() == OriginKindProviderMirror {
		row, err = GetAddressBookTx(ctx, q, workspaceID, bookID)
	} else {
		row, err = localAddressBookForEditTx(ctx, q, workspaceID, bookID)
	}
	if err != nil {
		return sqlcgen.AddressBook{}, err
	}
	if row.Name != name {
		// The slug, and so the CardDAV URL, stays the same.
		if err := q.SetSyncedAddressBookName(ctx, sqlcgen.SetSyncedAddressBookNameParams{
			WorkspaceID: workspaceID,
			ID:          row.ID,
			Name:        name,
		}); err != nil {
			return sqlcgen.AddressBook{}, err
		}
		if err := s.RecordAddressBookChangeTx(ctx, q, workspaceID, row.ID, wsync.OpUpsert); err != nil {
			return sqlcgen.AddressBook{}, err
		}
		row.Name = name
	}
	return row, nil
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
// native CardDAV clients and the Birthdays calendar see them go), then deletes
// the Address Book itself and records the Workspace change.
func (s *Service) DeleteAddressBookTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpForbidden("Address Book deletion is not allowed")
	}
	if origin.Kind() != OriginKindProviderMirror {
		if _, err := localAddressBookForEditTx(ctx, q, workspaceID, bookID); err != nil {
			return err
		}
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
	if err := q.DeleteAddressBook(ctx, sqlcgen.DeleteAddressBookParams{
		WorkspaceID: workspaceID,
		ID:          bookID,
	}); err != nil {
		return err
	}
	return s.RecordAddressBookChangeTx(ctx, q, workspaceID, bookID, wsync.OpDelete)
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
