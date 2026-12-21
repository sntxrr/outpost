import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  ACTIVE_UPLOAD_JOB_STATUSES,
  createDurableUploadJobsStore,
  openDurableDatabase,
  type DurableStore,
} from './index';
import { createNodeSqliteDriver } from './node-sqlite-adapter';

describe('Durable upload_jobs store (v5)', () => {
  let dir: string;
  let durable: DurableStore;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'outpost-upload-jobs-'));
    durable = await openDurableDatabase({
      dbPath: path.join(dir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
  });

  afterEach(async () => {
    await durable.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('enqueues, reads, updates, filters, and removes simple and tus upload jobs', async () => {
    let tick = 0;
    const store = createDurableUploadJobsStore({
      durableStore: durable,
      now: () => `2026-12-20T10:00:0${tick++}.000Z`,
    });

    const simple = await store.enqueueUploadJob({
      id: 'upl_simple_1',
      localRelPath: 'tus-staging/upl_simple_1',
      targetParentId: 'fld_docs',
      filename: 'Budget.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      byteSize: 2_000_000,
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      tier: 'simple',
      collisionPolicy: 'create_only',
      interactive: true,
    });

    expect(simple).toMatchObject({
      id: 'upl_simple_1',
      localRelPath: 'tus-staging/upl_simple_1',
      targetParentId: 'fld_docs',
      filename: 'Budget.xlsx',
      byteSize: 2_000_000,
      bytesUploaded: 0,
      status: 'queued',
      tier: 'simple',
      collisionPolicy: 'create_only',
      ifMatch: null,
      interactive: true,
      targetItemId: null,
      attemptCount: 0,
      lastError: null,
    });

    const tusJob = await store.enqueueUploadJob({
      id: 'upl_tus_1',
      localRelPath: 'tus-staging/upl_tus_1',
      targetParentId: null,
      filename: 'Video.mov',
      byteSize: 150 * 1024 * 1024,
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
      tier: 'tus',
      status: 'waiting_wifi',
      collisionPolicy: 'keep_both',
      interactive: false,
    });

    expect(tusJob.status).toBe('waiting_wifi');
    expect(tusJob.interactive).toBe(false);

    const updated = await store.updateUploadJob('upl_simple_1', {
      status: 'collision',
      ifMatch: '"etag-existing-1"',
      lastError: 'A file named Budget.xlsx already exists.',
    });
    expect(updated).toMatchObject({
      status: 'collision',
      ifMatch: '"etag-existing-1"',
      lastError: 'A file named Budget.xlsx already exists.',
    });

    const resolved = await store.updateUploadJob('upl_simple_1', {
      status: 'uploading',
      collisionPolicy: 'replace',
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
      bytesUploaded: 1_000_000,
      attemptCount: 1,
      lastError: null,
    });
    expect(resolved).toMatchObject({
      status: 'uploading',
      collisionPolicy: 'replace',
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
      bytesUploaded: 1_000_000,
      attemptCount: 1,
      lastError: null,
    });

    const active = await store.listUploadJobs({ status: ACTIVE_UPLOAD_JOB_STATUSES });
    expect(active.map((j) => j.id)).toEqual(['upl_simple_1', 'upl_tus_1']);

    await store.updateUploadJob('upl_simple_1', {
      status: 'completed',
      bytesUploaded: 2_000_000,
      targetItemId: 'itm_budget_1',
      tusUploadUrl: null,
    });
    const activeAfter = await store.listUploadJobs({ status: ACTIVE_UPLOAD_JOB_STATUSES });
    expect(activeAfter.map((j) => j.id)).toEqual(['upl_tus_1']);

    expect(await store.removeUploadJob('upl_tus_1')).toBe(true);
    expect(await store.getUploadJob('upl_tus_1')).toBeNull();
  });
});
