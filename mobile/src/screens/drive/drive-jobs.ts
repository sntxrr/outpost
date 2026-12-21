import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

import { shareLinksQueryKeys } from '@/shares';

import { isDriveJobActive, type DriveS3Job } from './drive-logic';
import { driveErrorMessage, driveQueryKeys, fetchDriveJobs, retryDriveJob } from './drive-queries';

/** How often to re-read `GET /api/v1/drive/jobs` while one of our S3 jobs is running. */
export const DRIVE_JOB_POLL_INTERVAL_MS = 1500;

/**
 * `GET /api/v1/drive/jobs` lists only recent jobs. A tracked job missing from this many reads
 * in a row has aged out of the list, so we stop following it instead of polling forever.
 */
export const DRIVE_JOB_MAX_MISSED_POLLS = 20;

export interface TrackedDriveJob {
  readonly id: string;
  /** The server's row, once `GET /api/v1/drive/jobs` lists it. */
  readonly job: DriveS3Job | null;
}

export interface DriveJobTracker {
  readonly jobs: readonly TrackedDriveJob[];
  readonly track: (jobId: string) => void;
  readonly retry: (jobId: string) => Promise<void>;
  readonly dismiss: (jobId: string) => void;
  readonly retryError: string | null;
  readonly retryingId: string | null;
}

interface DriveJobsSnapshot {
  readonly jobs: readonly DriveS3Job[];
  /** Reads in a row each tracked job was missing from the list. */
  readonly missedPolls: Readonly<Record<string, number>>;
}

const EMPTY_SNAPSHOT: DriveJobsSnapshot = { jobs: [], missedPolls: {} };

/** Tracked jobs still worth showing: not succeeded, and not aged out of the server's list. */
function followedJobIds(trackedIds: readonly string[], snapshot: DriveJobsSnapshot): string[] {
  return trackedIds.filter((id) => {
    if (snapshot.jobs.some((job) => job.id === id && job.status === 'succeeded')) {
      return false;
    }
    return (snapshot.missedPolls[id] ?? 0) < DRIVE_JOB_MAX_MISSED_POLLS;
  });
}

/**
 * Follows the S3 jobs this screen started (`202 Accepted` on move, copy, rename, Trash,
 * restore, delete forever, Empty Trash): polls their progress, refreshes Drive when one
 * finishes, and keeps failed jobs on screen with **Retry** (`POST /api/v1/drive/jobs/{id}/retry`).
 */
export function useDriveJobTracker(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly pollIntervalMs?: number;
}): DriveJobTracker {
  const { apiClient } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DRIVE_JOB_POLL_INTERVAL_MS;
  const queryClient = useQueryClient();
  const [trackedIds, setTrackedIds] = useState<readonly string[]>([]);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const query = useQuery<DriveJobsSnapshot>({
    queryKey: driveQueryKeys.jobs,
    enabled: apiClient !== null && trackedIds.length > 0,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return EMPTY_SNAPSHOT;
      }
      const previous = queryClient.getQueryData<DriveJobsSnapshot>(driveQueryKeys.jobs) ?? EMPTY_SNAPSHOT;
      const next = await fetchDriveJobs(apiClient, signal);
      // A job that just finished changed Drive (and maybe revoked Share Links): refresh
      // everything except this list.
      const finished = next.some(
        (job) => job.status === 'succeeded' && previous.jobs.find((prior) => prior.id === job.id)?.status !== 'succeeded',
      );
      if (finished) {
        void queryClient.invalidateQueries({
          queryKey: driveQueryKeys.all,
          predicate: (entry) => entry.queryKey[1] !== 'jobs',
        });
        void queryClient.invalidateQueries({ queryKey: shareLinksQueryKeys.all });
      }
      const listed = new Set(next.map((job) => job.id));
      const missedPolls: Record<string, number> = {};
      for (const id of trackedIds) {
        missedPolls[id] = listed.has(id) ? 0 : (previous.missedPolls[id] ?? 0) + 1;
      }
      return { jobs: next, missedPolls };
    },
    refetchInterval: (state) => {
      const snapshot = state.state.data ?? EMPTY_SNAPSHOT;
      const waiting = followedJobIds(trackedIds, snapshot).some((id) => {
        const row = snapshot.jobs.find((job) => job.id === id);
        return !row || isDriveJobActive(row.status);
      });
      return waiting ? pollIntervalMs : false;
    },
  });

  const snapshot = query.data ?? EMPTY_SNAPSHOT;
  // Finished and aged-out jobs leave the banner; failed ones stay with Retry until dismissed.
  const jobs = useMemo<TrackedDriveJob[]>(
    () =>
      followedJobIds(trackedIds, snapshot).map((id) => ({
        id,
        job: snapshot.jobs.find((job) => job.id === id) ?? null,
      })),
    [snapshot, trackedIds],
  );

  const track = useCallback(
    (jobId: string) => {
      setTrackedIds((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
      void queryClient.invalidateQueries({ queryKey: driveQueryKeys.jobs });
    },
    [queryClient],
  );

  const dismiss = useCallback((jobId: string) => {
    setTrackedIds((prev) => prev.filter((id) => id !== jobId));
  }, []);

  const retry = useCallback(
    async (jobId: string) => {
      if (!apiClient) {
        return;
      }
      setRetryingId(jobId);
      setRetryError(null);
      try {
        const nextId = await retryDriveJob(apiClient, jobId);
        setTrackedIds((prev) => {
          const without = prev.filter((id) => id !== jobId && id !== nextId);
          return [...without, nextId];
        });
        await queryClient.invalidateQueries({ queryKey: driveQueryKeys.jobs });
      } catch (error) {
        setRetryError(driveErrorMessage(error, 'Could not retry this operation.'));
      } finally {
        setRetryingId(null);
      }
    },
    [apiClient, queryClient],
  );

  return { jobs, track, retry, dismiss, retryError, retryingId };
}
