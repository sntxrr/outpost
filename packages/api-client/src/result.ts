const messages: Record<string, string> = {
  already_initialized: 'Outpost has already been set up. Sign in to continue.',
  cannot_remove_last_admin: 'Outpost must have at least one active Admin. Make another active User an Admin first.',
  counter_already_handled: 'You already responded to this time proposal.',
  counter_outdated: 'This event has moved since this time was proposed, so this proposal can no longer be accepted or declined.',
  invalid_account_link: 'This link is invalid, expired, or already used. Ask an Admin for a new link.',
  invalid_credentials: 'The credentials you entered did not match.',
  invalid_mfa_challenge: 'This sign-in challenge has expired. Start again to get a new challenge.',
  invalid_mfa_code: 'That code did not match or has already been used.',
  managed_by_config: 'This setting is managed by config. Reload the page to see the current settings.',
  registration_closed: 'Account registration is closed.',
  step_up_required: 'Verify your identity to continue.',
  task_dependency_cycle: 'Adding this task blocker would create a dependency cycle.',
  user_suspended: 'This account is suspended.',
};

export interface ProblemFieldError {
  readonly location?: string;
  readonly message?: string;
  readonly code?: string;
}

export interface ProblemDetails {
  readonly type?: string;
  readonly title?: string;
  readonly status?: number;
  readonly detail?: string;
  readonly instance?: string;
  readonly request_id?: string;
  readonly code?: string;
  readonly retry_after_seconds?: number;
  readonly contact_id?: string;
  readonly current_etag?: string;
  readonly errors?: readonly ProblemFieldError[];
  readonly [key: string]: unknown;
}

export function parseProblemDetails(error: unknown): ProblemDetails | undefined {
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return undefined;
  }
  return error as ProblemDetails;
}

export class APIError extends Error {
  override readonly name = 'APIError';

  constructor(
    readonly status: number,
    readonly code: string,
    detail?: string,
    readonly contactID?: string,
    readonly problem?: ProblemDetails,
  ) {
    super(messages[code] ?? detail ?? 'The request failed. Try again.');
  }
}

export function isAPIError(err: unknown): err is APIError {
  return err instanceof APIError;
}

export type APIResult = { response: Response; error?: unknown };

export function checkResponse({ response, error }: APIResult) {
  if (response.ok) return;
  const problem = parseProblemDetails(error);
  if (response.status === 429) {
    const seconds = problem?.retry_after_seconds;
    throw new APIError(
      429,
      'rate_limited',
      seconds
        ? 'Too many attempts. Try again in ' + seconds + ' seconds.'
        : 'Too many attempts. Wait and try again.',
      undefined,
      problem,
    );
  }
  throw new APIError(
    response.status,
    problem?.code ?? '',
    problem?.detail ?? problem?.title,
    problem?.contact_id,
    problem,
  );
}

export function requireData<T>(result: APIResult & { data?: T }): T {
  checkResponse(result);
  if (result.data === undefined) throw new Error('Outpost returned an empty response.');
  return result.data;
}
