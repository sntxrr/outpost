package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

type syncConflictsResolved struct {
	Body struct {
		Resolved int64 `json:"resolved" doc:"How many conflicts were resolved."`
	}
}

// registerConflictResolutions adds the actions that settle Sync Conflicts
// beyond keeping one provider copy: overwriting the provider with the local
// edit, keeping the edit as a separate event or Contact, keeping every
// provider copy, and the per-connection policy for later collisions.
func registerConflictResolutions(api huma.API, deps Dependencies) {
	registerCardConflictResolutions(api, deps)
	overwrite := syncOperation("overwriteRemoteSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/overwrite", "Send the local edit to the provider in place of its copy")
	overwrite.Description = "Makes the local edit live again and sends it to the provider against the provider copy the conflict shows. " +
		"If-Match must carry the conflict's ETag. The request is refused when Outpost may no longer change the provider Calendar or Address Book, " +
		"when a later sync brought a newer provider copy, or when another change to the item is still waiting to be sent. " +
		"If the provider changes the item again before the upload lands, a new Sync Conflict keeps the edit."
	overwrite.DefaultStatus = http.StatusNoContent
	huma.Register(api, overwrite, func(ctx context.Context, in *CalendarConditional) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.OverwriteRemoteConflict(ctx, p, in.ID, in.IfMatch)
		return nil, calendarError(ctx, deps, err)
	})

	duplicate := syncOperation("duplicateSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/duplicate", "Keep the local edit as a separate event")
	duplicate.Description = "Creates a new event with a new UID from the local edit and resolves the conflict. The provider copy stays as it is. " +
		"For a Contact conflict, use duplicateContactSyncConflict. " +
		"The new event goes to the conflict's own Calendar unless target_id names another writable Calendar; on a provider Calendar it is uploaded like any new event."
	duplicate.DefaultStatus = http.StatusCreated
	duplicate.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, duplicate, func(ctx context.Context, in *struct {
		CalendarPath
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           *struct {
			TargetID string `json:"target_id,omitempty" doc:"The writable Calendar to hold the copy. Defaults to the conflict's own Calendar."`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		target := ""
		if in.Body != nil {
			target = in.Body.TargetID
		}
		created, err := svc.DuplicateEventConflictTx(ctx, q, p, in.ID, target)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if deps.Calendar != nil {
			if calSvc := deps.Calendar(); calSvc != nil {
				detail, err := calSvc.HydrateEventDetailTx(ctx, q, created, "")
				if err != nil {
					return nil, calendarError(ctx, deps, err)
				}
				return calendarEventResponseOutput(detail), nil
			}
		}
		out := eventJSON(created)
		out.Body.AttendeeStatuses = calendar.AttendeeStatusesForOccurrence(created.Ical, "")
		return out, nil
	})

	keepAll := syncOperation("keepRemoteSyncConflicts", http.MethodPost, syncConnectionsPath+"/{id}/conflicts/keep-remote", "Keep the provider's copy for every conflict the User saw")
	keepAll.Description = "Discards the saved local edit of every conflict of the account up to and including through_id. " +
		"Conflicts recorded after it, which the User has not seen yet, stay."
	huma.Register(api, keepAll, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ThroughID string `json:"through_id" minLength:"1" maxLength:"64" doc:"The newest conflict the User saw, usually the last one listed."`
		}
	}) (*syncConflictsResolved, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		resolved, err := svc.KeepRemoteConflictsThrough(ctx, p, in.ID, in.Body.ThroughID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &syncConflictsResolved{}
		out.Body.Resolved = resolved
		return out, nil
	})

	policy := syncOperation("setSyncConflictPolicy", http.MethodPost, syncConnectionsPath+"/{id}/conflict-policy", "Choose how a provider account settles version collisions")
	policy.Description = "Applies to collisions found from now on. Existing Sync Conflicts stay until the User resolves them."
	policy.DefaultStatus = http.StatusNoContent
	huma.Register(api, policy, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ConflictPolicy string `json:"conflict_policy" enum:"review,remote_wins,local_wins"`
		}
	}) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetConflictPolicy(ctx, p, in.ID, in.Body.ConflictPolicy)
		return nil, calendarError(ctx, deps, err)
	})
}
