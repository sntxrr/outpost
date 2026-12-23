package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

// A User updates or deletes their Address Books here. An Address Book mirrored
// from a provider takes its name from the provider and leaves through
// Disconnect in Settings, so name edits and deletes refuse it with 409
// synced_address_book; color-only edits succeed on both local and synced
// Address Books.

type renameAddressBookInput struct {
	ContactIDInput
	Body struct {
		Name  *string `json:"name,omitempty" minLength:"1" maxLength:"128" doc:"New name for a local Address Book."`
		Color *string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Display color as #rrggbb. Allowed on both local and synced Address Books."`
	}
}

func registerAddressBookEdits(api huma.API, deps Dependencies) {
	rename := contactsOperation("renameAddressBook", http.MethodPatch, booksPath+"/{id}", "Update an Address Book's name or color")
	rename.Errors = append(rename.Errors, http.StatusConflict, http.StatusUnprocessableEntity)
	huma.Register(api, rename, func(ctx context.Context, in *renameAddressBookInput) (*bookOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		book, err := svc.UpdateAddressBook(ctx, p, contacts.OriginUser(p.UserID), in.ID, contacts.AddressBookPatch{
			Name:  in.Body.Name,
			Color: in.Body.Color,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &bookOutput{Body: addressBookFromView(book)}, nil
	})

	remove := contactsOperation("deleteAddressBook", http.MethodDelete, booksPath+"/{id}", "Move a local Address Book with its Contacts and Contact Groups to Trash")
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = append(remove.Errors, http.StatusConflict)
	huma.Register(api, remove, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		return nil, contactsError(ctx, deps, svc.DeleteAddressBook(ctx, p, contacts.OriginUser(p.UserID), in.ID))
	})
}
