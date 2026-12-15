package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailFolderSuggestionsPath = mailFoldersPath + "/suggestions"

type suggestMailFoldersInput struct {
	Body struct {
		AccountID      string   `json:"account_id" minLength:"1" maxLength:"128" doc:"Mail Account identifier (mac_...)."`
		SourceFolderID string   `json:"source_folder_id,omitempty" maxLength:"128" doc:"Optional current folder identifier (mfl_...) to exclude from suggestions and recents."`
		MessageIDs     []string `json:"message_ids,omitempty" maxItems:"500" doc:"Selected message identifiers (msg_...). Only the first 50 rows across message_ids and thread_ids are scored."`
		ThreadIDs      []string `json:"thread_ids,omitempty" maxItems:"500" doc:"Selected conversation identifiers (thr_...). Only the first 50 rows across message_ids and thread_ids are scored."`
	}
}

type suggestMailFoldersOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailFolderSuggestionsResponse
}

func registerMoveSuggestionRoutes(deps RouteDeps) {
	op := mailOperation(
		"suggestMailFolders",
		http.MethodPost,
		mailFolderSuggestionsPath,
		"Rank Move picker destination folders and cross-device Recent folders for selected mail",
	)
	op.Description = "Returns up to 3 Suggested custom folders (with reason tags: same_subject, mailing_list, sender, domain) " +
		"excluding system folder roles and the source folder, plus up to 4 cross-device Recent folders from manual move history."
	huma.Register(deps.AuthedAPI, op, func(ctx context.Context, in *suggestMailFoldersInput) (*suggestMailFoldersOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.SuggestMoveFolders(ctx, principal.WorkspaceID, MailFolderSuggestionsParams{
			AccountID:      in.Body.AccountID,
			SourceFolderID: in.Body.SourceFolderID,
			MessageIDs:     in.Body.MessageIDs,
			ThreadIDs:      in.Body.ThreadIDs,
		})
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &suggestMailFoldersOutput{CacheControl: privateNoStore, Body: res}, nil
	})
}
