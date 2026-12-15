package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailMessageActionsPath = mailMessagesPath + "/actions"

// MailMessageActionRequest names an action and the messages or
// conversations it applies to.
type MailMessageActionRequest struct {
	Action          string   `json:"action" enum:"archive,trash,delete,spam,not_spam,move_to_inbox,move,mark_read,mark_unread,flag,unflag,pin,unpin" doc:"What to do. delete removes the messages for good and is allowed only in Trash and Spam. move needs destination_folder_id. move_to_inbox moves mail from Trash, Archive, or a custom folder back to its account's Inbox. pin and unpin are Workspace-local and never reach IMAP."`
	MessageIDs      []string `json:"message_ids,omitempty" maxItems:"500" doc:"Messages to act on (msg_...)."`
	ConversationIDs []string `json:"conversation_ids,omitempty" maxItems:"500" doc:"Conversations to act on (thr_...). Moves and deletes take only the conversation's messages in folder_id or view; mark and flag take every copy; pin pins the newest message in scope and unpin clears every message."`
	FolderID        string   `json:"folder_id,omitempty" maxLength:"64" doc:"The folder the User is looking at (mfl_...), which scopes conversation_ids."`
	View                 string   `json:"view,omitempty" enum:"all_inboxes,flagged,drafts,sent,all_mail,snoozed" doc:"The unified view the User is looking at when folder_id is empty, which scopes conversation_ids."`
	DestinationID        string   `json:"destination_folder_id,omitempty" maxLength:"64" doc:"Target folder for move (mfl_...), in the same Mail Account as each message."`
	IsUndo               bool     `json:"is_undo,omitempty" doc:"True when undoing a previous move; skips recording manual move history and removes the undone history entries."`
	RevertMoveHistoryIDs []int64  `json:"revert_move_history_ids,omitempty" maxItems:"500" doc:"Move history entry IDs returned by the original move to delete when is_undo is true."`
}

type mailMessageActionInput struct {
	Body MailMessageActionRequest
}

type mailMessageActionOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailMessageActionResult
}

// registerTriageRoutes mounts the one endpoint that archives, trashes,
// deletes, moves, marks and flags messages.
func registerTriageRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"actOnMailMessages",
		http.MethodPost,
		mailMessageActionsPath,
		"Archive, trash, delete, move, mark or flag mail messages; the change is local at once and reaches the server in the background",
	), func(ctx context.Context, in *mailMessageActionInput) (*mailMessageActionOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ActOnMessages(ctx, principal.WorkspaceID, principal.UserID, MessageActionParams{
			Action:               in.Body.Action,
			MessageIDs:           in.Body.MessageIDs,
			ConversationIDs:      in.Body.ConversationIDs,
			FolderID:             in.Body.FolderID,
			View:                 in.Body.View,
			DestinationFolderID:  in.Body.DestinationID,
			IsUndo:               in.Body.IsUndo,
			RevertMoveHistoryIDs: in.Body.RevertMoveHistoryIDs,
		})
		if err != nil {
			return nil, mapTriageError(ctx, deps, err)
		}
		return &mailMessageActionOutput{CacheControl: privateNoStore, Body: res}, nil
	})
}

func mapTriageError(ctx context.Context, deps RouteDeps, err error) error {
	var missing *FolderRoleMissingError
	switch {
	case errors.As(err, &missing):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_folder_role_missing", missing.Error())
	case errors.Is(err, ErrActionNotAllowed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_action_not_allowed", err.Error())
	case errors.Is(err, ErrMessageMoving):
		return newProblem(ctx, http.StatusConflict, "mail_message_moving", err.Error())
	case errors.Is(err, ErrConversationNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	default:
		return mapMessageError(ctx, deps, err)
	}
}
