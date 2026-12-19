package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const booksPath = "/api/v1/address-books"
const contactsBasePath = "/api/v1/contacts"
const cardsPath = "/api/v1/contacts/{id}"

type addressBook struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Slug             string `json:"slug"`
	Color            string `json:"color" doc:"Display color as #rrggbb."`
	Writable         bool   `json:"writable" doc:"Whether this Address Book accepts Contact mutations"`
	SyncConnectionID string `json:"sync_connection_id,omitempty" doc:"Sync Connection this Address Book mirrors. It is writable when writable is true."`
	DAVExposed       bool   `json:"dav_exposed" doc:"Whether native CardDAV clients see this Address Book. Mirrors of a Sync Connection start hidden."`
	PhotosWritable   bool   `json:"photos_writable" doc:"Whether its Contacts accept photo changes. False when writable is false, and for Google Contacts."`
	ContactCount     int64  `json:"contact_count" doc:"How many Contacts it holds."`
}
type bookOutput struct{ Body addressBook }
type bookInput struct {
	Key  string `header:"Idempotency-Key"`
	Body struct {
		Name  string  `json:"name" minLength:"1" maxLength:"128"`
		Color *string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Display color as #rrggbb. Omit to take the next unused preset color."`
	}
}
type ContactIDInput struct {
	ID string `path:"id"`
}
type ContactPageInput struct {
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
	Cursor string `query:"cursor" maxLength:"8192"`
}
type listAllContactsInput struct {
	ContactPageInput
	Sort      string `query:"sort" default:"first" enum:"first,last"`
	Direction string `query:"direction" default:"after" enum:"after,before" doc:"Pagination direction relative to cursor: after (default) or before."`
	GroupID   string `query:"group_id"`
}
type listContactsInput struct {
	ContactIDInput
	ContactPageInput
	Sort      string `query:"sort" default:"first" enum:"first,last"`
	Direction string `query:"direction" default:"after" enum:"after,before" doc:"Pagination direction relative to cursor: after (default) or before."`
	GroupID   string `query:"group_id"`
}
type allContactsIndexInput struct {
	Sort      string `query:"sort" default:"first" enum:"first,last"`
	GroupID   string `query:"group_id"`
	ContactID string `query:"contact_id" doc:"Optional Contact ID to locate across all Address Books and optional Contact Group."`
}
type contactsIndexInput struct {
	ContactIDInput
	Sort      string `query:"sort" default:"first" enum:"first,last"`
	GroupID   string `query:"group_id"`
	ContactID string `query:"contact_id" doc:"Optional Contact ID to locate within this Address Book and optional Contact Group."`
}
type contactsIndexOutput struct {
	Body contacts.ContactsIndex
}
type bookPageOutput struct{ Body pagination.Page[addressBook] }
type ContactSummary struct {
	ID            string `json:"id"`
	AddressBookID string `json:"address_book_id"`
	ETag          string `json:"etag"`
	PhotoURL      string `json:"photo_url,omitempty" doc:"Same-origin URL for a supported embedded Contact photo."`
	contacts.Fields
	Email string `json:"email,omitempty" doc:"The Contact's first email address, shown in lists."`
	Phone string `json:"phone,omitempty" doc:"The Contact's first phone number, shown in lists."`
}
type contactPageOutput struct {
	Body pagination.Page[ContactSummary]
}
type contactOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		ContactSummary
		Details            []contacts.Detail `json:"details"`
		HasPhoto           bool              `json:"has_photo,omitempty" doc:"Whether the canonical vCard has a PHOTO property, including photos unavailable for display."`
		FollowingTaskCount int64             `json:"following_task_count,omitempty" doc:"Number of active Tasks following this Contact's birthday."`
	}
}
type contactVCardOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		VCard string `json:"vcard"`
	}
}
type createContactInput struct {
	ContactIDInput
	Key  string `header:"Idempotency-Key"`
	Body contacts.Edit
}
type ChangeContactInput struct {
	ContactIDInput
	Match string `header:"If-Match"`
}
type deleteContactInput struct {
	ChangeContactInput
	FollowingTasksAction string `query:"following_tasks_action" required:"false" enum:"keep,delete" doc:"How to handle Tasks following this Contact's birthday on local delete: omit to detach and flag follow_event_deleted, keep to detach cleanly without flagging, or delete to move following Tasks to Trash."`
}
type editContactInput struct {
	ChangeContactInput
	Body contacts.Edit
}

func contactsOperation(operation, method, path, summary string) huma.Operation {
	op := accountOperation(operation, method, path, summary, "Contacts")
	op.Errors = []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable}
	return op
}

func contactsService(ctx context.Context, deps Dependencies) (*contacts.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	svc, err := requireContactsService(deps)
	if err != nil {
		return nil, nil, err
	}
	return svc, p, nil
}

func requireContactsService(deps Dependencies) (*contacts.Service, error) {
	if deps.Contacts != nil {
		if svc := deps.Contacts(); svc != nil {
			return svc, nil
		}
	}
	return nil, NewProblem(503, "service_unavailable", "Storage unavailable")
}

func contactsError(ctx context.Context, deps Dependencies, err error) error {
	if err == nil {
		return nil
	}
	var problem *Problem
	if errors.As(err, &problem) {
		return problem
	}
	if errors.Is(err, authctx.ErrUnauthenticated) || errors.Is(err, auth.ErrAdminRequired) || errors.Is(err, auth.ErrStepUpRequired) {
		return mapAuthError(ctx, deps.Logger, err)
	}
	if deps.Logger != nil {
		logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "contacts handler internal error", "error", err)
	}
	p := NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred")
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}

func addressBookFromView(v contacts.AddressBookView) addressBook {
	return addressBook{
		ID:               v.ID,
		Name:             v.Name,
		Slug:             v.Slug,
		Color:            v.Color,
		Writable:         v.Writable,
		SyncConnectionID: v.SyncConnectionID,
		DAVExposed:       v.DAVExposed,
		PhotosWritable:   v.PhotosWritable,
		ContactCount:     v.ContactCount,
	}
}

func contactSummaryFromDomain(s contacts.ContactSummary) ContactSummary {
	return ContactSummary{
		ID:            s.ID,
		AddressBookID: s.AddressBookID,
		ETag:          s.ETag,
		PhotoURL:      s.PhotoURL,
		Fields:        s.Fields,
		Email:         s.Email,
		Phone:         s.Phone,
	}
}

func contactResponse(row sqlcgen.Contact) *contactOutput {
	out := &contactOutput{ETag: contacts.ContactETag(row.ID, row.Version)}
	out.Body.ID = row.ID
	out.Body.ETag = out.ETag
	out.Body.AddressBookID = row.AddressBookID
	out.Body.Fields, out.Body.Details = contacts.Project(row.Card)
	out.Body.HasPhoto = contacts.HasPhoto(row.Card)
	if photo, _ := contacts.EmbeddedPhoto(row.Card); photo != nil {
		out.Body.PhotoURL = contacts.PhotoURL(row.ID, row.Version)
	}
	return out
}

func registerContacts(api huma.API, deps Dependencies) {
	registerBulkContacts(api, deps)
	registerAddressBookEdits(api, deps)
	registerContactsTrash(api, deps)
	book := contactsOperation("createAddressBook", "POST", booksPath, "Create an Address Book")
	book.DefaultStatus = 201
	book.Errors = append(book.Errors, http.StatusUnprocessableEntity)
	book.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, book, func(ctx context.Context, in *bookInput) (*bookOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		color := ""
		if in.Body.Color != nil {
			color = *in.Body.Color
		}
		row, err := svc.CreateAddressBookWithColorTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, "", in.Body.Name, color)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &bookOutput{Body: addressBookFromView(contacts.LocalAddressBookView(row, false))}, nil
	})
	huma.Register(api, contactsOperation("listAddressBooks", "GET", booksPath, "List Address Books"), func(ctx context.Context, in *ContactPageInput) (*bookPageOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListAddressBooks(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]addressBook, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, addressBookFromView(item))
		}
		return &bookPageOutput{Body: pagination.Page[addressBook]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}}, nil
	})
	huma.Register(api, contactsOperation("listAllContacts", "GET", contactsBasePath, "List Contacts across all Address Books"), func(ctx context.Context, in *listAllContactsInput) (*contactPageOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListContacts(ctx, p.WorkspaceID, contacts.ListContactsParams{
			GroupID:   in.GroupID,
			Sort:      in.Sort,
			Direction: in.Direction,
			Cursor:    in.Cursor,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]ContactSummary, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, contactSummaryFromDomain(item))
		}
		return &contactPageOutput{Body: pagination.Page[ContactSummary]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}}, nil
	})
	huma.Register(api, contactsOperation("getAllContactsIndex", "GET", contactsBasePath+"/index", "Get letter sections and jump cursors for Contacts across all Address Books"), func(ctx context.Context, in *allContactsIndexInput) (*contactsIndexOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		index, err := svc.GetContactsIndex(ctx, p.WorkspaceID, contacts.ContactsIndexParams{
			GroupID:   in.GroupID,
			Sort:      in.Sort,
			ContactID: in.ContactID,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &contactsIndexOutput{Body: index}, nil
	})
	path := booksPath + "/{id}/contacts"
	huma.Register(api, contactsOperation("listContacts", "GET", path, "List Contacts in an Address Book"), func(ctx context.Context, in *listContactsInput) (*contactPageOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListContacts(ctx, p.WorkspaceID, contacts.ListContactsParams{
			AddressBookID: in.ID,
			GroupID:       in.GroupID,
			Sort:          in.Sort,
			Direction:     in.Direction,
			Cursor:        in.Cursor,
			Limit:         in.Limit,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]ContactSummary, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, contactSummaryFromDomain(item))
		}
		return &contactPageOutput{Body: pagination.Page[ContactSummary]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}}, nil
	})
	huma.Register(api, contactsOperation("getContactsIndex", "GET", path+"/index", "Get letter sections and jump cursors for Contacts in an Address Book"), func(ctx context.Context, in *contactsIndexInput) (*contactsIndexOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		index, err := svc.GetContactsIndex(ctx, p.WorkspaceID, contacts.ContactsIndexParams{
			AddressBookID: in.ID,
			GroupID:       in.GroupID,
			Sort:          in.Sort,
			ContactID:     in.ContactID,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &contactsIndexOutput{Body: index}, nil
	})
	create := contactsOperation("createContact", "POST", path, "Create a Contact")
	create.DefaultStatus = 201
	create.Errors = append(create.Errors, 409, 422)
	create.MaxBodyBytes = 5 << 20
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createContactInput) (*contactOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := svc.CreateContactTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, in.ID, in.Body)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return contactResponse(row), nil
	})
	huma.Register(api, contactsOperation("getContact", "GET", cardsPath, "Get a Contact"), func(ctx context.Context, in *ContactIDInput) (*contactOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetContactDetail(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := contactResponse(detail.Row)
		out.Body.FollowingTaskCount = detail.FollowingTaskCount
		return out, nil
	})
	huma.Register(api, contactsOperation("getContactVCard", "GET", cardsPath+"/vcard", "Inspect a Contact's canonical vCard"), func(ctx context.Context, in *ContactIDInput) (*contactVCardOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.GetContact(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &contactVCardOutput{ETag: contacts.ContactETag(row.ID, row.Version), CacheControl: "no-store"}
		// The JSON representation preserves UTF-8. Raw ingest paths must
		// validate card encoding before storing canonical source.
		out.Body.VCard = row.Card
		return out, nil
	})
	registerContactPhoto(api, deps)
	edit := contactsOperation("editContact", "PATCH", cardsPath, "Edit a Contact")
	edit.Errors = append(edit.Errors, 412, 422, 428)
	edit.MaxBodyBytes = 5 << 20
	huma.Register(api, edit, func(ctx context.Context, in *editContactInput) (*contactOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.EditContact(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.Match, in.Body)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return contactResponse(row), nil
	})
	remove := contactsOperation("deleteContact", "DELETE", cardsPath, "Delete a Contact")
	remove.DefaultStatus = 204
	remove.Errors = append(remove.Errors, 412, 422, 428)
	huma.Register(api, remove, func(ctx context.Context, in *deleteContactInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		return nil, contactsError(ctx, deps, svc.DeleteContactWithAction(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.Match, contacts.ContactFollowAction(in.FollowingTasksAction)))
	})
}
