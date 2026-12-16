package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailRulesPath = "/api/v1/mail/rules"

type createMailRuleBody struct {
	MailAccountID  string              `json:"mail_account_id,omitempty" maxLength:"64" doc:"Target Mail Account identifier (mac_...), or empty string for all accounts. Required when using move_to_folder."`
	Name           string              `json:"name" minLength:"1" maxLength:"256" doc:"User-chosen name for the rule (up to 100 characters after trimming)."`
	Enabled        *bool               `json:"enabled,omitempty" doc:"Whether the rule runs automatically on incoming mail (defaults to true)."`
	MatchMode      string              `json:"match_mode" enum:"all,any" doc:"Whether all conditions or any single condition must match."`
	Conditions     []MailRuleCondition `json:"conditions" minItems:"1" maxItems:"20" doc:"Between 1 and 20 matching conditions."`
	Actions        []MailRuleAction    `json:"actions,omitempty" maxItems:"6" doc:"0 to 6 actions to perform when the rule matches (at least 1 required unless show_as_view is true)."`
	StopProcessing bool                `json:"stop_processing,omitempty" doc:"Stop evaluating lower-priority rules when this rule matches."`
	ShowAsView     bool                `json:"show_as_view,omitempty" doc:"When true, matching active mail is shown as a Rule-backed Mail View in Views."`
	ViewName       string              `json:"view_name,omitempty" maxLength:"256" doc:"Optional display name for the Rule-backed Mail View (defaults to rule name when blank; up to 100 characters after trimming)."`
}

type createMailRuleInput struct {
	Body createMailRuleBody
}

type updateMailRuleBody struct {
	MailAccountID  *string              `json:"mail_account_id,omitempty" maxLength:"64" doc:"Updated Mail Account scope (mac_... or empty string for all accounts)."`
	Name           *string              `json:"name,omitempty" maxLength:"256" doc:"Updated rule name (up to 100 characters after trimming)."`
	Enabled        *bool                `json:"enabled,omitempty" doc:"Updated enabled state."`
	MatchMode      *string              `json:"match_mode,omitempty" enum:"all,any" doc:"Updated match mode."`
	Conditions     *[]MailRuleCondition `json:"conditions,omitempty" minItems:"1" maxItems:"20" doc:"Replacement condition list (1 to 20 items)."`
	Actions        *[]MailRuleAction    `json:"actions,omitempty" maxItems:"6" doc:"Replacement action list (0 to 6 items; at least 1 required unless show_as_view is true)."`
	StopProcessing *bool                `json:"stop_processing,omitempty" doc:"Updated stop_processing flag."`
	ShowAsView     *bool                `json:"show_as_view,omitempty" doc:"Updated show_as_view flag."`
	ViewName       *string              `json:"view_name,omitempty" maxLength:"256" doc:"Updated optional display name for the Rule-backed Mail View."`
}

type updateMailRuleInput struct {
	ID      string `path:"id" doc:"Mail Rule identifier (mrl_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"The rule's current ETag. Required: a change without it is refused with 428."`
	Body    updateMailRuleBody
}

type deleteMailRuleInput struct {
	ID      string `path:"id" doc:"Mail Rule identifier (mrl_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the rule is only removed if it still matches."`
}

type reorderMailRulesInput struct {
	Body struct {
		RuleIDs []string `json:"rule_ids" minItems:"1" maxItems:"500" doc:"Complete ordered list of Mail Rule IDs in the Workspace."`
	}
}

type runMailRuleInput struct {
	ID   string `path:"id" doc:"Mail Rule identifier (mrl_...)."`
	Body struct {
		DryRun bool `json:"dry_run,omitempty" doc:"When true, counts matching Inbox messages without modifying messages or rule statistics."`
	}
}

type runMailRuleOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         RunMailRuleResult
}

type mailRuleOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailRuleResource
}

type mailRuleCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailRuleResource
}

type mailRuleListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailRuleResource `json:"items" nullable:"false"`
	}
}

type mailRuleRunListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailRuleRunResource `json:"items" nullable:"false"`
	}
}

func registerRuleRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailRules", http.MethodGet, mailRulesPath,
		"List every Mail Rule in the Workspace in priority order",
	), func(ctx context.Context, _ *struct{}) (*mailRuleListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListRules(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		out := &mailRuleListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	createOp := mailOperation(
		"createMailRule", http.MethodPost, mailRulesPath,
		"Create a Mail Rule in the Workspace",
	)
	createOp.DefaultStatus = http.StatusCreated
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailRuleInput) (*mailRuleCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rule, err := svc.CreateRule(ctx, principal.WorkspaceID, principal.UserID, CreateMailRuleParams{
			MailAccountID:  in.Body.MailAccountID,
			Name:           in.Body.Name,
			Enabled:        in.Body.Enabled,
			MatchMode:      in.Body.MatchMode,
			Conditions:     in.Body.Conditions,
			Actions:        in.Body.Actions,
			StopProcessing: in.Body.StopProcessing,
			ShowAsView:     in.Body.ShowAsView,
			ViewName:       in.Body.ViewName,
		})
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		return &mailRuleCreateOutput{
			Location:     mailRulesPath + "/" + rule.ID,
			ETag:         rule.ETag,
			CacheControl: privateNoStore,
			Body:         rule,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"reorderMailRules", http.MethodPut, mailRulesPath+"/order",
		"Set the evaluation priority order of every Mail Rule in the Workspace",
	), func(ctx context.Context, in *reorderMailRulesInput) (*mailRuleListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ReorderRules(ctx, principal.WorkspaceID, principal.UserID, in.Body.RuleIDs)
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		out := &mailRuleListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	updateOp := mailOperation(
		"updateMailRule", http.MethodPatch, mailRulesPath+"/{id}",
		"Update a Mail Rule. If-Match is required",
	)
	updateOp.Errors = append(updateOp.Errors, http.StatusPreconditionRequired)
	huma.Register(deps.AuthedAPI, updateOp, func(ctx context.Context, in *updateMailRuleInput) (*mailRuleOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rule, err := svc.UpdateRule(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, UpdateMailRulePatch{
			MailAccountID:  in.Body.MailAccountID,
			Name:           in.Body.Name,
			Enabled:        in.Body.Enabled,
			MatchMode:      in.Body.MatchMode,
			Conditions:     in.Body.Conditions,
			Actions:        in.Body.Actions,
			StopProcessing: in.Body.StopProcessing,
			ShowAsView:     in.Body.ShowAsView,
			ViewName:       in.Body.ViewName,
		})
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		return &mailRuleOutput{
			ETag:         rule.ETag,
			CacheControl: privateNoStore,
			Body:         rule,
		}, nil
	})

	deleteOp := mailOperation(
		"deleteMailRule", http.MethodDelete, mailRulesPath+"/{id}",
		"Delete a Mail Rule from the Workspace",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailRuleInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteRule(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch); err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		return nil, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailRuleRuns", http.MethodGet, mailRulesPath+"/runs",
		"List recent completed or failed background Mail Rule runs in the Workspace",
	), func(ctx context.Context, _ *struct{}) (*mailRuleRunListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListRuleRuns(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		out := &mailRuleRunListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"runMailRule", http.MethodPost, mailRulesPath+"/{id}/run",
		"Preview or apply a single Mail Rule against current Inbox messages (running in background when over 2,000)",
	), func(ctx context.Context, in *runMailRuleInput) (*runMailRuleOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.RunRule(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.Body.DryRun)
		if err != nil {
			return nil, mapRuleError(ctx, deps, err)
		}
		return &runMailRuleOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})
}

func mapRuleError(ctx context.Context, deps RouteDeps, err error) error {
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		return newProblem(ctx, http.StatusPreconditionFailed, "version_conflict", "This mail rule was changed by another save. Reload it and try again.").
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, ErrRuleNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrFolderNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidRule):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrIfMatchRequired):
		return newProblem(ctx, http.StatusPreconditionRequired, "if_match_required", "Send the rule's ETag in If-Match so a newer save is never overwritten.")
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
