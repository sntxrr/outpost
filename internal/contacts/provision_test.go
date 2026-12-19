package contacts_test

import (
	"context"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestProvisionNewTxCreatesOneWritableLocalAddressBook(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	var rows []sqlcgen.AddressBook
	var returnedID string
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, workspace := range []string{"wsp_new", "wsp_other"} {
			const at = "2026-12-04T12:00:00Z"
			userID := "usr_" + workspace
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: userID, Email: workspace + "@example.test", Username: workspace, DisplayName: workspace,
				Status: "active", StorageSlug: workspace, CreatedAt: at, UpdatedAt: at,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspace, UserID: userID, CreatedAt: at}); err != nil {
				return err
			}
		}
		var err error
		if returnedID, err = contacts.ProvisionNewTx(ctx, q, "wsp_new"); err != nil {
			return err
		}
		rows, err = q.ListAddressBooks(ctx, sqlcgen.ListAddressBooksParams{WorkspaceID: "wsp_new", Limit: 10})
		if err != nil {
			return err
		}
		other, err := q.ListAddressBooks(ctx, sqlcgen.ListAddressBooksParams{WorkspaceID: "wsp_other", Limit: 10})
		if err == nil && len(other) != 0 {
			t.Errorf("another Workspace got %d Address Books", len(other))
		}
		return err
	})
	if err != nil {
		t.Fatalf("provision: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("got %d Address Books, want 1", len(rows))
	}
	got := rows[0]
	if returnedID != got.ID {
		t.Errorf("returned ID %q, want the stored Address Book %q", returnedID, got.ID)
	}
	if !id.IsValid(id.PrefixAddressBook, got.ID) {
		t.Errorf("Address Book ID %q is not an Address Book ID", got.ID)
	}
	if got.Name != "Contacts" || got.Slug != "contacts" {
		t.Errorf("got name %q and slug %q, want Contacts and contacts", got.Name, got.Slug)
	}
	if got.Color != contacts.AddressBookPalette[0] {
		t.Errorf("got color %q, want first preset %q", got.Color, contacts.AddressBookPalette[0])
	}
	if got.ReadOnly || got.SyncConnectionID.Valid {
		t.Errorf("default Address Book is not a writable local Address Book: read_only=%v sync_connection=%v", got.ReadOnly, got.SyncConnectionID)
	}
	if !got.DavExposed {
		t.Error("default Address Book must be offered to CardDAV")
	}
}
