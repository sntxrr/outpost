package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const contactsTrashPath = "/api/v1/contacts/trash"
const addressBookTrashPath = contactsTrashPath + "/address-books"

type ContactsTrashSummaryResource struct {
	ID                 string `json:"id"`
	AddressBookID      string `json:"address_book_id"`
	AddressBookName    string `json:"address_book_name"`
	AddressBookTrashID string `json:"address_book_trash_id,omitempty"`
	DisplayName        string `json:"display_name"`
	FirstName          string `json:"first_name,omitempty"`
	LastName           string `json:"last_name,omitempty"`
	Organization       string `json:"organization,omitempty"`
	HasPhoto           bool   `json:"has_photo,omitempty"`
	DeletedAt          string `json:"deleted_at"`
}

type ContactsTrashDetailResource struct {
	ContactsTrashSummaryResource
	Title     string                       `json:"title,omitempty"`
	Nickname  string                       `json:"nickname,omitempty"`
	Birthday  string                       `json:"birthday,omitempty"`
	Notes     string                       `json:"notes,omitempty"`
	Emails    []contacts.TrashLabeledValue `json:"emails" nullable:"false"`
	Phones    []contacts.TrashLabeledValue `json:"phones" nullable:"false"`
	Addresses []contacts.TrashAddressValue `json:"addresses" nullable:"false"`
	URLs      []contacts.TrashLabeledValue `json:"urls" nullable:"false"`
	Groups    []contacts.TrashGroupRef     `json:"groups" nullable:"false"`
}

type AddressBookTrashSummaryResource struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	Color        string `json:"color"`
	DAVExposed   bool   `json:"dav_exposed"`
	ContactCount int64  `json:"contact_count"`
	GroupCount   int64  `json:"group_count"`
	DeletedAt    string `json:"deleted_at"`
}

type AddressBookTrashDetailResource struct {
	AddressBookTrashSummaryResource
	Groups   []contacts.TrashAddressBookGroupSummary `json:"groups" nullable:"false"`
	Contacts []ContactsTrashSummaryResource          `json:"contacts" nullable:"false"`
}

type contactsTrashListBody struct {
	pagination.Page[ContactsTrashSummaryResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed contacts are kept before automatic permanent deletion."`
}

type contactsTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         contactsTrashListBody
}

type contactsTrashDetailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ContactsTrashDetailResource
}

type restoreContactsTrashInput struct {
	ContactIDInput
	AddressBookID string `query:"address_book_id" maxLength:"64" doc:"Optional writable destination Address Book ID when restoring a Contact whose original Address Book was deleted."`
}

type addressBookTrashListBody struct {
	pagination.Page[AddressBookTrashSummaryResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed Address Books are kept before automatic permanent deletion."`
}

type addressBookTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         addressBookTrashListBody
}

type addressBookTrashDetailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AddressBookTrashDetailResource
}

type addressBookTrashRestoreOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		AddressBook      addressBook `json:"address_book"`
		RestoredContacts int         `json:"restored_contacts"`
		RestoredGroups   int         `json:"restored_groups"`
	}
}

type contactsEmptyTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		DeletedCount int64 `json:"deleted_count"`
	}
}

func contactsTrashSummaryFromDomain(item contacts.TrashContactSummary) ContactsTrashSummaryResource {
	return ContactsTrashSummaryResource{
		ID:                 item.ID,
		AddressBookID:      item.AddressBookID,
		AddressBookName:    item.AddressBookName,
		AddressBookTrashID: item.AddressBookTrashID,
		DisplayName:        item.DisplayName,
		FirstName:          item.FirstName,
		LastName:           item.LastName,
		Organization:       item.Organization,
		HasPhoto:           item.HasPhoto,
		DeletedAt:          item.DeletedAt,
	}
}

func addressBookTrashSummaryFromDomain(item contacts.TrashAddressBookSummary) AddressBookTrashSummaryResource {
	return AddressBookTrashSummaryResource{
		ID:           item.ID,
		Name:         item.Name,
		Slug:         item.Slug,
		Color:        item.Color,
		DAVExposed:   item.DAVExposed,
		ContactCount: item.ContactCount,
		GroupCount:   item.GroupCount,
		DeletedAt:    item.DeletedAt,
	}
}

func registerContactsTrash(api huma.API, deps Dependencies) {
	huma.Register(api, contactsOperation("listContactsTrash", http.MethodGet, contactsTrashPath, "List trashed Contacts"), func(ctx context.Context, in *ContactPageInput) (*contactsTrashListOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTrash(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]ContactsTrashSummaryResource, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, contactsTrashSummaryFromDomain(item))
		}
		return &contactsTrashListOutput{
			CacheControl: "private, no-store",
			Body: contactsTrashListBody{
				Page: pagination.Page[ContactsTrashSummaryResource]{
					Items:      items,
					NextCursor: res.NextCursor,
					HasMore:    res.HasMore,
				},
				RetentionDays: res.RetentionDays,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("getContactsTrashItem", http.MethodGet, contactsTrashPath+"/{id}", "Get a trashed Contact's read-only details"), func(ctx context.Context, in *ContactIDInput) (*contactsTrashDetailOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetTrashContact(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &contactsTrashDetailOutput{
			CacheControl: "private, no-store",
			Body: ContactsTrashDetailResource{
				ContactsTrashSummaryResource: contactsTrashSummaryFromDomain(detail.TrashContactSummary),
				Title:                        detail.Title,
				Nickname:                     detail.Nickname,
				Birthday:                     detail.Birthday,
				Notes:                        detail.Notes,
				Emails:                       detail.Emails,
				Phones:                       detail.Phones,
				Addresses:                    detail.Addresses,
				URLs:                         detail.URLs,
				Groups:                       detail.Groups,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("restoreContactsTrashItem", http.MethodPost, contactsTrashPath+"/{id}/restore", "Restore a trashed Contact"), func(ctx context.Context, in *restoreContactsTrashInput) (*contactOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		restored, err := svc.RestoreTrashContactToBook(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.AddressBookID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return contactResponse(restored), nil
	})

	delOp := contactsOperation("deleteContactsTrashItem", http.MethodDelete, contactsTrashPath+"/{id}", "Permanently delete a trashed Contact")
	delOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delOp, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashContact(ctx, p, in.ID); err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, contactsOperation("listAddressBookTrash", http.MethodGet, addressBookTrashPath, "List trashed local Address Book bundles"), func(ctx context.Context, in *ContactPageInput) (*addressBookTrashListOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTrashAddressBooks(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]AddressBookTrashSummaryResource, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, addressBookTrashSummaryFromDomain(item))
		}
		return &addressBookTrashListOutput{
			CacheControl: "private, no-store",
			Body: addressBookTrashListBody{
				Page: pagination.Page[AddressBookTrashSummaryResource]{
					Items:      items,
					NextCursor: res.NextCursor,
					HasMore:    res.HasMore,
				},
				RetentionDays: res.RetentionDays,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("getAddressBookTrashItem", http.MethodGet, addressBookTrashPath+"/{id}", "Get a trashed local Address Book bundle's read-only details"), func(ctx context.Context, in *ContactIDInput) (*addressBookTrashDetailOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetTrashAddressBook(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		contactItems := make([]ContactsTrashSummaryResource, 0, len(detail.Contacts))
		for _, item := range detail.Contacts {
			contactItems = append(contactItems, contactsTrashSummaryFromDomain(item))
		}
		return &addressBookTrashDetailOutput{
			CacheControl: "private, no-store",
			Body: AddressBookTrashDetailResource{
				AddressBookTrashSummaryResource: addressBookTrashSummaryFromDomain(detail.TrashAddressBookSummary),
				Groups:                          detail.Groups,
				Contacts:                        contactItems,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("restoreAddressBookTrashItem", http.MethodPost, addressBookTrashPath+"/{id}/restore", "Atomically restore a trashed local Address Book bundle"), func(ctx context.Context, in *ContactIDInput) (*addressBookTrashRestoreOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		restored, err := svc.RestoreTrashAddressBook(ctx, p, contacts.OriginUser(p.UserID), in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &addressBookTrashRestoreOutput{CacheControl: "private, no-store"}
		out.Body.AddressBook = addressBookFromView(restored.AddressBook)
		out.Body.RestoredContacts = restored.RestoredContacts
		out.Body.RestoredGroups = restored.RestoredGroups
		return out, nil
	})

	delBookOp := contactsOperation("deleteAddressBookTrashItem", http.MethodDelete, addressBookTrashPath+"/{id}", "Permanently delete a trashed local Address Book bundle")
	delBookOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delBookOp, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashAddressBook(ctx, p, in.ID); err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, contactsOperation("emptyContactsTrash", http.MethodPost, contactsTrashPath+"/empty", "Permanently delete all trashed Contacts and Address Books"), func(ctx context.Context, _ *struct{}) (*contactsEmptyTrashOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		count, err := svc.EmptyTrash(ctx, p)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &contactsEmptyTrashOutput{CacheControl: "private, no-store"}
		out.Body.DeletedCount = count
		return out, nil
	})
}
