import createClient, { type Client, type ClientOptions } from 'openapi-fetch';
import type { paths } from './schema';

export type AccessTokenProvider = () => string | null | undefined | Promise<string | null | undefined>;

export type OutpostClientAuth =
  | { readonly mode: 'cookie' }
  | {
      readonly mode: 'bearer';
      readonly getAccessToken: AccessTokenProvider;
    };

export interface CreateOutpostClientOptions extends Omit<ClientOptions, 'baseUrl'> {
  /** Instance origin or base URL. Omit for same-origin web requests. */
  readonly baseUrl?: string;
  /**
   * Authentication mode.
   * Defaults to `{ mode: 'cookie' }` (same-origin cookies) for web.
   * Mobile passes `{ mode: 'bearer', getAccessToken }` with an Instance `baseUrl`.
   */
  readonly auth?: OutpostClientAuth;
}

export type OutpostApiClient = Client<paths>;

function normalizeBaseUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined;
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : undefined;
}

export function createOutpostClient(options: CreateOutpostClientOptions = {}): OutpostApiClient {
  const { auth = { mode: 'cookie' }, baseUrl, credentials, ...rest } = options;
  const resolvedCredentials = credentials ?? (auth.mode === 'bearer' ? 'omit' : 'same-origin');
  const client = createClient<paths>({
    ...rest,
    baseUrl: normalizeBaseUrl(baseUrl),
    credentials: resolvedCredentials,
  });

  if (auth.mode === 'bearer') {
    client.use({
      async onRequest({ request }) {
        if (request.headers.has('Authorization')) {
          return request;
        }
        const rawToken = await auth.getAccessToken();
        const token = rawToken?.trim();
        if (token) {
          request.headers.set('Authorization', `Bearer ${token}`);
        }
        return request;
      },
    });
  }

  return client;
}
