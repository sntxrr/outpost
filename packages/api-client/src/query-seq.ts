import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';

export const LATEST_SEQ_HEADER = 'X-Outpost-Latest-Seq';

export function parseLatestSeq(raw: string | null | undefined): bigint | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  return BigInt(trimmed);
}

export interface QuerySeqTarget {
  readonly client: QueryClient;
  readonly queryKey: QueryKey;
  readonly isNextPage?: boolean;
  readonly signal?: AbortSignal;
}

type QuerySeqListener = (queryKey: QueryKey, observedSeq: bigint) => void;

interface ClientQuerySeqState {
  readonly byQueryHash: Map<string, bigint>;
  readonly listeners: Set<QuerySeqListener>;
}

const clientStates = new WeakMap<QueryClient, ClientQuerySeqState>();

function getClientState(client: QueryClient): ClientQuerySeqState {
  let state = clientStates.get(client);
  if (state) return state;
  state = {
    byQueryHash: new Map(),
    listeners: new Set(),
  };
  clientStates.set(client, state);
  client.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      state!.byQueryHash.delete(event.query.queryHash);
    }
  });
  return state;
}

/**
 * Records the Workspace change sequence observed by a query response.
 * For paginated queries, page 1 establishes the baseline sequence and later
 * pages retain the minimum sequence across loaded pages so a stale page 1 is
 * never masked by a newer page 2.
 */
export function recordQuerySeqValue(
  client: QueryClient,
  queryKey: QueryKey,
  seq: bigint,
  options?: { isNextPage?: boolean; signal?: AbortSignal },
): void {
  if (options?.signal?.aborted) return;
  const state = getClientState(client);
  const hash = hashKey(queryKey);
  let effectiveSeq: bigint;
  if (options?.isNextPage) {
    const existing = state.byQueryHash.get(hash);
    if (existing === undefined || seq >= existing) return;
    effectiveSeq = seq;
    state.byQueryHash.set(hash, effectiveSeq);
  } else {
    effectiveSeq = seq;
    state.byQueryHash.set(hash, seq);
  }
  for (const listener of [...state.listeners]) {
    if (state.listeners.has(listener)) {
      listener(queryKey, effectiveSeq);
    }
  }
}

export function recordQuerySeq(
  response: Response,
  target: QuerySeqTarget,
): void {
  const seq = parseLatestSeq(response.headers.get(LATEST_SEQ_HEADER));
  if (seq === undefined) return;
  recordQuerySeqValue(target.client, target.queryKey, seq, {
    isNextPage: target.isNextPage,
    signal: target.signal,
  });
}

export function getQuerySeq(client: QueryClient, queryHash: string): bigint | undefined {
  return clientStates.get(client)?.byQueryHash.get(queryHash);
}

export function subscribeQuerySeq(
  client: QueryClient,
  listener: QuerySeqListener,
): () => void {
  const state = getClientState(client);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}
