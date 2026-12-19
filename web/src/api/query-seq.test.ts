import { hashKey, QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import {
  getQuerySeq,
  LATEST_SEQ_HEADER,
  recordQuerySeq,
  recordQuerySeqValue,
  subscribeQuerySeq,
} from '@outpost/api-client';

describe('query-seq tracking', () => {
  it('records X-Outpost-Latest-Seq from responses and notifies subscribers until unsubscribed', () => {
    const client = new QueryClient();
    const key = ['mail', 'threads'] as const;
    const listener = vi.fn();
    const unsubscribe = subscribeQuerySeq(client, listener);

    const response = new Response('{}', {
      status: 200,
      headers: { [LATEST_SEQ_HEADER]: '101' },
    });
    recordQuerySeq(response, { client, queryKey: key });

    expect(getQuerySeq(client, hashKey(key))).toBe(101n);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(key, 101n);

    unsubscribe();
    recordQuerySeqValue(client, key, 105n);
    expect(getQuerySeq(client, hashKey(key))).toBe(105n);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('retains the minimum sequence across paginated queries and ignores aborted requests', () => {
    const client = new QueryClient();
    const key = ['drive', 'items'] as const;
    const listener = vi.fn();
    subscribeQuerySeq(client, listener);

    // Next page with no baseline is ignored.
    recordQuerySeqValue(client, key, 50n, { isNextPage: true });
    expect(getQuerySeq(client, hashKey(key))).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();

    // Page 1 sets baseline 50.
    recordQuerySeqValue(client, key, 50n);
    expect(getQuerySeq(client, hashKey(key))).toBe(50n);

    // Newer page 2 does not raise the baseline.
    recordQuerySeqValue(client, key, 60n, { isNextPage: true });
    expect(getQuerySeq(client, hashKey(key))).toBe(50n);

    // Older page 2 lowers the baseline.
    recordQuerySeqValue(client, key, 45n, { isNextPage: true });
    expect(getQuerySeq(client, hashKey(key))).toBe(45n);

    // Aborted signal is ignored.
    const ac = new AbortController();
    ac.abort();
    recordQuerySeqValue(client, key, 99n, { signal: ac.signal });
    expect(getQuerySeq(client, hashKey(key))).toBe(45n);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('clears recorded sequence when the query is removed from QueryClient cache', () => {
    const client = new QueryClient();
    const key = ['notes', 'list'] as const;
    client.setQueryData(key, []);
    recordQuerySeqValue(client, key, 77n);
    expect(getQuerySeq(client, hashKey(key))).toBe(77n);

    client.removeQueries({ queryKey: key });
    expect(getQuerySeq(client, hashKey(key))).toBeUndefined();
  });
});
