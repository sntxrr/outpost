package contacts

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ProvisionNewTx gives a new Workspace its starting Address Book, a writable
// local one named "Contacts", inside the transaction that creates the
// account, and returns its ID. It runs once per Workspace and never again, so
// a User who renames or deletes that Address Book keeps their choice, and a
// Workspace that existed before this was added gets none.
//
// The caller records the Address Book in the Workspace change log, as it does
// for the starting Calendar.
func ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (bookID string, err error) {
	bookID, err = id.New(id.PrefixAddressBook)
	if err != nil {
		return "", err
	}
	color, err := NextAddressBookColorTx(ctx, q, workspaceID)
	if err != nil {
		return "", err
	}
	return bookID, q.ProvisionDefaultAddressBook(ctx, sqlcgen.ProvisionDefaultAddressBookParams{
		ID:          bookID,
		WorkspaceID: workspaceID,
		Color:       color,
	})
}
