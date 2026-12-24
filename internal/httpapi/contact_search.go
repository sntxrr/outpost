package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type contactSearchInput struct {
	ContactPageInput
	Query         string `query:"q" maxLength:"1024" doc:"Search names, contact details, groups and notes. Supports prefixes, quoted phrases and exclusions."`
	AddressBookID string `query:"address_book_id" maxLength:"64" doc:"Restrict results to this Address Book."`
	GroupID       string `query:"group_id" maxLength:"64" doc:"Restrict results to members of this Contact Group."`
	HasEmail      bool   `query:"has_email" doc:"Restrict results to Contacts with at least one EMAIL property, such as for attendee suggestions. A hit's emails list only usable addresses, so it can be empty when every stored address is invalid."`
}

type contactSearchHit struct {
	ID                 string               `json:"id"`
	AddressBookID      string               `json:"address_book_id"`
	AddressBook        string               `json:"address_book"`
	AddressBookTrashID string               `json:"address_book_trash_id,omitempty" doc:"Trashed Address Book bundle ID when this match belongs to a trashed local Address Book."`
	Organization       string               `json:"organization" doc:"The Contact's company, or empty, so a hit can show it as the Contact list does."`
	NameHighlight      fts.HighlightedText  `json:"name_highlight"`
	Snippet            *fts.HighlightedText `json:"snippet,omitempty"`
	Emails             []string             `json:"emails" nullable:"false" doc:"The Contact's usable email addresses in card order, without duplicates."`
	Trashed            bool                 `json:"trashed,omitempty" doc:"True when this match came from Contacts Trash (via in:trash)."`
	DeletedAt          string               `json:"deleted_at,omitempty" doc:"UTC timestamp when the Contact was moved to Trash."`
	PhotoURL           string               `json:"photo_url,omitempty" doc:"Same-origin URL of the Contact's embedded photo. Omitted when the Contact has no supported photo or the match came from Trash."`
}

type contactSearchResults struct {
	pagination.Page[contactSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching Contacts in the authenticated Workspace."`
}

type contactSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         contactSearchResults
}

func registerContactSearch(api huma.API, deps Dependencies) {
	op := contactsOperation("searchContacts", http.MethodGet, "/api/v1/contacts/search", "Search Contacts in the authenticated Workspace")
	huma.Register(api, op, func(ctx context.Context, in *contactSearchInput) (*contactSearchOutput, error) {
		svc, principal, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.Search(ctx, principal.WorkspaceID, contacts.SearchParams{
			Query:         in.Query,
			AddressBookID: in.AddressBookID,
			GroupID:       in.GroupID,
			HasEmail:      in.HasEmail,
			Cursor:        in.Cursor,
			Limit:         in.Limit,
		})
		return &contactSearchOutput{CacheControl: "private, no-store", Body: contactSearchResultsFromDomain(res)}, contactsError(ctx, deps, err)
	})
}

func contactSearchResultsFromDomain(res contacts.SearchResults) contactSearchResults {
	items := make([]contactSearchHit, 0, len(res.Items))
	for _, hit := range res.Items {
		items = append(items, contactSearchHit{
			ID:                 hit.ID,
			AddressBookID:      hit.AddressBookID,
			AddressBook:        hit.AddressBook,
			AddressBookTrashID: hit.AddressBookTrashID,
			Organization:       hit.Organization,
			NameHighlight:      hit.NameHighlight,
			Snippet:            hit.Snippet,
			Emails:             hit.Emails,
			Trashed:            hit.Trashed,
			DeletedAt:          hit.DeletedAt,
			PhotoURL:           hit.PhotoURL,
		})
	}
	return contactSearchResults{
		Page: pagination.Page[contactSearchHit]{
			Items:      items,
			NextCursor: res.NextCursor,
			HasMore:    res.HasMore,
		},
		TotalCount: res.TotalCount,
	}
}
