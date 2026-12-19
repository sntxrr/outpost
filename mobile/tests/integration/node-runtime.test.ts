import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  createOutpostClient,
  getQuerySeq,
  recordQuerySeqValue,
} from '@outpost/api-client';
import { QueryClient, hashKey } from '@tanstack/react-query';
import { createParser } from 'eventsource-parser';

describe('Stage B Node integration runtime resolution', () => {
  it('resolves sibling @outpost/api-client and its mobile peer dependencies under Node', async () => {
    const client = createOutpostClient({
      baseUrl: 'https://instance.example.test',
      auth: {
        mode: 'bearer',
        getAccessToken: async () => 'test-access-token',
      },
      fetch: async () =>
        new Response(JSON.stringify({ version: '1.0.0', mobile_protocol_revision: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    const result = await client.GET('/api/v1/meta');
    assert.equal(result.response.status, 200);

    // Proves @outpost/api-client and mobile/ share the same @tanstack/react-query runtime.
    const queryClient = new QueryClient();
    const queryKey = ['me', 'devices'];
    recordQuerySeqValue(queryClient, queryKey, 1n);
    assert.equal(getQuerySeq(queryClient, hashKey(queryKey)), 1n);

    // Proves SSE parser and built-in node:sqlite initialize cleanly for #1044–#1046.
    assert.equal(typeof createParser, 'function');
    const db = new DatabaseSync(':memory:');
    db.close();
  });
});
