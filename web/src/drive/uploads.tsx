import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Upload } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { useCapabilities } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatLinkUpdates } from '../notes/link-updates';
import { useUnloadBlocker } from '../shell/unload-guard';
import { sendTusUpload, terminateTusUpload } from './tus-upload';
import { resolveUploadFolder, type UploadSelectionEntry, type UploadSource } from './upload-folders';
import { sendUpload, uploadAttempt, type Collision, type CollisionChoice, type UploadAttempt, type UploadOutcome, type UploadProgress } from './upload-request';
import './uploads.css';

type UploadFinished = (upload?: {
  item: Extract<UploadOutcome, { kind: 'success' }>['result'];
  reportDetail: (detail: string) => void;
}) => void;

const MiB = 1024 * 1024;
const defaultTusChunkBytes = 16 * MiB;

type UploadBatch = { parent?: string; folders: Map<string, string> };

type UploadJob = {
  id: string;
  batch: UploadBatch;
  name: string;
  source?: UploadSource;
  isFolder: boolean;
  status: 'queued' | 'paused' | 'collision' | 'complete' | 'failed' | 'skipped' | 'canceled';
  resumable: boolean;
  attempt: UploadAttempt;
  runSeq: number;
  tusURL?: string;
  offset: number;
  preferred?: CollisionChoice;
  conflict?: Collision;
  detail?: string;
  onFinished?: UploadFinished;
};

const Uploads = createContext<{
  limit?: number;
  loading: boolean;
  readOnly: boolean;
  canWrite: boolean;
  canDelete: boolean;
  backend?: 'local' | 's3';
  enqueue: (sources: UploadSelectionEntry[], parent?: string, onFinished?: UploadFinished) => void;
  /** Whether there is an Activity panel to open (Drive can be written, or there is past activity). */
  hasActivity: boolean;
  /** Opens the Activity panel. Focus goes back to `returnFocus` when it closes with nothing running. */
  openActivity: (returnFocus?: HTMLElement | null) => void;
} | null>(null);

// How long the pill stays after the last upload or job finishes, so its result can be read.
const lingerMs = 6000;

export function useDriveUploads() {
  const uploads = useContext(Uploads);
  if (!uploads) throw new Error('Drive uploads require the Workspace upload provider');
  return uploads;
}

export function DriveUploads({ userID, children }: { userID: string; children: ReactNode }) {
  const client = useQueryClient();
  const { data: capabilities, isPending: loading } = useCapabilities(userID);
  const backend = capabilities?.drive.backend;
  const readOnly = Boolean(capabilities && (capabilities.drive.read_only || !capabilities.features.drive_write));
  const canWrite = Boolean(capabilities?.features.drive_write && !capabilities?.drive.read_only);
  const canDelete = canWrite && Boolean(capabilities?.drive.can_delete);
  const limit = canWrite && capabilities?.features.uploads ? capabilities.limits.max_simple_upload_bytes : undefined;
  const chunkBytes = capabilities?.limits.tus_chunk_bytes ?? defaultTusChunkBytes;
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [progress, setProgress] = useState<{ jobID: string; runKey: string; value: UploadProgress }>();
  const panelID = useId();
  const trayToggle = useRef<HTMLButtonElement>(null);
  const storage = useQuery({
    queryKey: ['jobs', userID, 'drive-storage'],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/jobs', { signal })),
    enabled: backend === 's3',
    refetchInterval: (query) => query.state.data?.jobs?.some((job) =>
      job.status === 'queued' || job.status === 'running') ? 5000 : false,
  });
  const storageJobs = storage.data?.jobs ?? [];
  const storageActive = storageJobs.some((job) => job.status === 'queued' || job.status === 'running');
  const next = jobs.find((job) => job.status === 'queued' || job.status === 'collision');
  const active = next?.status === 'queued' ? next : undefined;
  const activeRunKey = active ? active.id + ':' + active.attempt.key + ':' + active.runSeq : undefined;
  const activeRef = useRef<UploadJob | undefined>(active);
  activeRef.current = active;
  const jobsRef = useRef<UploadJob[]>(jobs);
  jobsRef.current = jobs;
  const storageJobsRef = useRef(storageJobs);
  storageJobsRef.current = storageJobs;
  const storageErrorRef = useRef(storage.isError);
  storageErrorRef.current = storage.isError;
  const batchUploadIDs = useRef<Set<string>>(new Set());
  const batchStorageIDs = useRef<Set<string>>(new Set());
  for (const job of storageJobs) {
    if (job.status === 'queued' || job.status === 'running') {
      batchStorageIDs.current.add(job.id);
    }
  }

  const enqueue = useCallback((sources: UploadSelectionEntry[], parent?: string, onFinished?: UploadFinished) => {
    if (!limit || sources.length === 0) return;
    const batch: UploadBatch = { parent, folders: new Map() };
    const newJobs = sources.map((source): UploadJob => {
      const attempt = uploadAttempt();
      const common = { id: attempt.key, batch, attempt, runSeq: 0, offset: 0 };
      if ('status' in source) return { ...common, ...source, isFolder: false, resumable: false };
      const { file, folders } = source;
      return {
        ...common,
        name: (file ? [...folders, file.name] : folders).join('/'),
        source,
        isFolder: !file,
        status: 'queued',
        onFinished: file ? onFinished : undefined,
        resumable: Boolean(file && file.size > limit),
      };
    });
    for (const job of newJobs) batchUploadIDs.current.add(job.id);
    setJobs((current) => [...current, ...newJobs]);
    setOpen(true);
  }, [limit]);
  const hasActivity = !readOnly || jobs.length > 0 || storageJobs.length > 0;
  const returnFocus = useRef<HTMLElement | null>(null);
  const openActivity = useCallback((focusAfter?: HTMLElement | null) => {
    returnFocus.current = focusAfter ?? null;
    setOpen(true);
    requestAnimationFrame(() => trayToggle.current?.focus());
  }, []);
  const controls = useMemo(
    () => ({ limit, loading, readOnly, canWrite, canDelete, backend, enqueue, hasActivity, openActivity }),
    [limit, loading, readOnly, canWrite, canDelete, backend, enqueue, hasActivity, openActivity],
  );

  const updateByID = useCallback((id: string, patch: Partial<UploadJob> | ((entry: UploadJob) => Partial<UploadJob>)) => {
    setJobs((current) => current.map((entry) => {
      if (entry.id !== id) return entry;
      const changes = typeof patch === 'function' ? patch(entry) : patch;
      return { ...entry, ...changes };
    }));
  }, []);

  useEffect(() => {
    const job = activeRef.current;
    if (!activeRunKey || !job?.source) return;
    const { file, folders } = job.source;
    const { batch } = job;
    const jobID = job.id;
    const jobName = job.name;
    const runKey = activeRunKey;

    const handleProgress = (value: UploadProgress) => {
      setProgress({ jobID, runKey, value });
    };

    const finish = (name: string) => {
      updateByID(jobID, {
        name,
        status: 'complete',
        source: undefined,
        tusURL: undefined,
        offset: file?.size ?? 0,
        detail: undefined,
        onFinished: undefined,
      });
      setAnnouncement(file ? 'Uploaded ' + name + '.' : name + ' is ready.');
      void client.invalidateQueries({ queryKey: ['drive', userID] });
    };

    const handleOutcome = (outcome: UploadOutcome) => {
      setProgress(undefined);
      switch (outcome.kind) {
        case 'success': {
          const name = [...folders, outcome.result.name].join('/');
          finish(name);
          job.onFinished?.({
            item: outcome.result,
            reportDetail(detail) {
              updateByID(jobID, { detail });
              setOpen(true);
              setAnnouncement('Uploaded ' + name + '. ' + detail);
            },
          });
          break;
        }
        case 'error': {
          const missingFolder = folders.length > 0 && outcome.httpStatus === 404;
          if (folders.length > 0 && (missingFolder || outcome.resetSession)) batch.folders.clear();
          const reset = outcome.resetSession || missingFolder;
          const retryable = outcome.retryable || missingFolder;
          updateByID(jobID, (entry) => ({
            status: 'failed',
            detail: outcome.detail,
            source: retryable ? entry.source : undefined,
            onFinished: retryable ? entry.onFinished : undefined,
            tusURL: reset ? undefined : entry.tusURL,
            offset: reset ? 0 : entry.offset,
            attempt: reset ? uploadAttempt(entry.attempt.policy, entry.attempt.etag) : entry.attempt,
          }));
          if (!retryable) job.onFinished?.();
          setAnnouncement('Upload failed for ' + jobName + '.');
          break;
        }
        case 'collision': {
          const current = jobsRef.current.find((entry) => entry.id === jobID);
          const autoResolve = !outcome.conflict.stale && current?.preferred &&
            (current.preferred !== 'replace' || outcome.conflict.etag);
          if (autoResolve && current?.tusURL) {
            terminateTusUpload(current.tusURL);
          }
          if (autoResolve && current.preferred === 'skip') job.onFinished?.();
          updateByID(jobID, (entry) => {
            if (!outcome.conflict.stale && entry.preferred && (entry.preferred !== 'replace' || outcome.conflict.etag)) {
              return resolveCollision(entry.preferred, outcome.conflict);
            }
            return { status: 'collision', conflict: outcome.conflict };
          });
          setAnnouncement('Choose how to upload ' + jobName + '.');
          break;
        }
      }
    };

    const startUpload = (parentID?: string) => {
      if (!file) {
        finish(jobName);
        return;
      }
      handleProgress({ bytes: job.offset, bytesPerSecond: 0 });
      if (!job.resumable) return sendUpload(file, parentID, job.attempt, handleProgress, handleOutcome);
      return sendTusUpload({
        file,
        parentID,
        attempt: job.attempt,
        chunkBytes,
        initialURL: job.tusURL,
        initialOffset: job.offset,
        onSession: (url, offset) => {
          updateByID(jobID, { tusURL: url, offset });
        },
        onProgress: handleProgress,
        onOutcome: handleOutcome,
      });
    };

    if (folders.length === 0) return startUpload(batch.parent);
    const controller = new AbortController();
    let stopUpload: (() => void) | undefined;
    void resolveUploadFolder(batch.parent, folders, batch.folders, controller.signal).then((parent) => {
      if (!controller.signal.aborted) stopUpload = startUpload(parent);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      handleOutcome({
        kind: 'error',
        detail: error instanceof APIError ? error.message : 'Could not prepare the destination folder. Try again.',
        httpStatus: error instanceof APIError ? error.status : undefined,
        retryable: !(error instanceof APIError) || (error.code !== 'drive_partial_mutation' &&
          (error.status >= 500 || error.status === 429 || error.code === 'already_exists')),
      });
    });
    return () => {
      controller.abort();
      stopUpload?.();
    };
  }, [activeRunKey, chunkBytes, client, updateByID, userID]);

  const hasPaused = jobs.some((job) => job.status === 'paused');
  const hasPending = next !== undefined || hasPaused;
  useUnloadBlocker(() => hasPending);

  function resolve(job: UploadJob, choice: CollisionChoice, apply: boolean) {
    if (job.tusURL) terminateTusUpload(job.tusURL);
    const resolution = resolveCollision(choice, job.conflict!);
    if (choice === 'skip') job.onFinished?.();
    setJobs((current) => current.map((entry) => {
      if (entry.id === job.id) return { ...entry, ...resolution };
      if (apply && entry.batch === job.batch && canUseBatchChoice(entry)) return { ...entry, preferred: choice };
      return entry;
    }));
  }

  function pause(job: UploadJob) {
    if (!job.resumable || job.status !== 'queued') return;
    setProgress((current) => current?.jobID === job.id ? undefined : current);
    updateByID(job.id, { status: 'paused', detail: undefined });
    setAnnouncement('Paused ' + job.name + '.');
  }

  function resume(job: UploadJob) {
    if (!job.resumable || job.status !== 'paused' || !job.source) return;
    updateByID(job.id, (entry) => ({ status: 'queued', detail: undefined, runSeq: entry.runSeq + 1 }));
    setAnnouncement('Resumed ' + job.name + '.');
  }

  function retry(job: UploadJob) {
    if (job.status !== 'failed' || !job.source) return;
    batchUploadIDs.current.add(job.id);
    setJobs((current) => [
      ...current.filter((entry) => entry.id !== job.id),
      { ...job, status: 'queued', detail: undefined, runSeq: job.runSeq + 1 },
    ]);
    setAnnouncement('Retrying ' + job.name + '.');
  }

  function cancel(job: UploadJob) {
    if (job.tusURL) terminateTusUpload(job.tusURL);
    setProgress((current) => current?.jobID === job.id ? undefined : current);
    updateByID(job.id, { status: 'canceled', source: undefined, tusURL: undefined, detail: undefined, onFinished: undefined });
    job.onFinished?.();
    setAnnouncement('Canceled ' + job.name + '.');
  }

  function clearFinished() {
    const finished = jobs.filter(canClearUpload);
    const finishedIDs = new Set(finished.map((job) => job.id));
    for (const job of finished) {
      if (job.tusURL) terminateTusUpload(job.tusURL);
      job.onFinished?.();
      batchUploadIDs.current.delete(job.id);
    }
    setJobs((current) => current.filter((job) => !finishedIDs.has(job.id)));
    const remaining = jobs.filter((job) => !finishedIDs.has(job.id));
    const stillBusy = storageActive || remaining.some((job) => ['queued', 'collision', 'paused', 'failed'].includes(job.status));
    if (remaining.length === 0 && storageJobs.length === 0 && !stillBusy) {
      setOpen(false);
      setLingering(false);
      const target = returnFocus.current?.isConnected ? returnFocus.current : document.getElementById('workspace-main');
      requestAnimationFrame(() => target?.focus());
    } else {
      if (finished.length === jobs.length && storageJobs.length === 0) setOpen(false);
      trayToggle.current?.focus();
    }
  }

  // The pill shows only while something runs or needs a choice, for a few
  // seconds after it finishes, or while the panel is open. Otherwise the
  // profile menu's Activity entry opens it.
  const storageByID = new Map(storageJobs.map((job) => [job.id, job]));
  const storageBatchFailed = [...batchStorageIDs.current].some((id) => storageByID.get(id)?.status === 'failed');
  const failed = jobs.some((job) => job.status === 'failed') || storageBatchFailed;
  const running = next !== undefined || hasPaused || storageActive;
  const busy = running || failed;
  const [lingering, setLingering] = useState(false);
  const wasRunning = useRef(running);
  const wasBusy = useRef(busy);
  const storageCount = useRef(storageJobs.length);
  storageCount.current = storageJobs.length;
  useEffect(() => {
    const stoppedRunning = wasRunning.current && !running;
    wasRunning.current = running;
    if (!stoppedRunning) return;
    const uploadIDs = [...batchUploadIDs.current];
    const storageIDs = [...batchStorageIDs.current];
    if (uploadIDs.length === 0 && storageIDs.length === 0) return;

    const currentJobs = jobsRef.current;
    const currentStorage = storageJobsRef.current;
    const uploadsOK = !currentJobs.some((job) => job.status === 'failed' || job.status === 'canceled' || Boolean(job.detail))
      && uploadIDs.every((id) => {
        const job = currentJobs.find((entry) => entry.id === id);
        return job?.status === 'complete' && !job.detail;
      });
    const storageOK = (!storageErrorRef.current || storageIDs.length === 0)
      && storageIDs.every((id) => currentStorage.find((job) => job.id === id)?.status === 'succeeded');

    if (uploadsOK && storageOK) {
      batchUploadIDs.current.clear();
      batchStorageIDs.current.clear();
      setOpen((currentlyOpen) => {
        if (currentlyOpen) {
          const panel = document.getElementById(panelID);
          if (panel && document.activeElement instanceof Node && panel.contains(document.activeElement)) {
            const target = returnFocus.current?.isConnected ? returnFocus.current : document.getElementById('workspace-main');
            requestAnimationFrame(() => target?.focus());
          }
        }
        return false;
      });
    } else if (!failed) {
      // Nothing failed (e.g. a skipped or canceled item kept the panel open):
      // reset the batch so a later clean run can still auto-close.
      batchUploadIDs.current.clear();
      batchStorageIDs.current.clear();
    }
  }, [running, failed, panelID]);

  useEffect(() => {
    const finished = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!finished) {
      if (busy) setLingering(false);
      return;
    }
    // Linger only when there is a result left to read.
    if (jobsRef.current.length === 0 && storageCount.current === 0) return;
    setLingering(true);
    const timer = window.setTimeout(() => setLingering(false), lingerMs);
    return () => window.clearTimeout(timer);
  }, [busy]);
  const showTray = hasActivity && (busy || lingering || open);
  const finishedCount = jobs.filter((job) => job.status === 'complete').length;

  function toggle() {
    if (open && !busy && !lingering) {
      // The pill goes away with the panel; put focus somewhere that stays.
      const target = returnFocus.current?.isConnected ? returnFocus.current : document.getElementById('workspace-main');
      requestAnimationFrame(() => target?.focus());
    }
    setOpen(!open);
  }

  return (
    <Uploads.Provider value={controls}>
      {children}
      <span className="sr-only" role="status">{announcement}</span>
      {showTray && <aside className="upload-tray" aria-label="Activity and uploads"
        onKeyDown={(event) => { if (event.key === 'Escape' && open) { event.stopPropagation(); toggle(); } }}>
        <button ref={trayToggle} className="upload-tray-toggle" type="button" onClick={toggle}
          aria-label="Activity & Uploads" aria-expanded={open} aria-controls={panelID}>
          <Upload size={16} aria-hidden="true" />
          Activity &amp; Uploads
          {next?.status === 'collision' && <span className="upload-attention">Needs a choice</span>}
          {active && <span className="upload-attention">Uploading</span>}
          {storageActive && <span className="upload-attention">Storage job active</span>}
          {!active && next?.status !== 'collision' && hasPaused && <span className="upload-attention">Paused</span>}
          {!next && !hasPaused && failed && <span className="upload-attention" data-tone="error">Failed</span>}
          {lingering && !busy && <span className="upload-attention">{finishedCount === 1 ? '1 upload done' : finishedCount > 1 ? finishedCount + ' uploads done' : 'Done'}</span>}
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
        </button>
        <div id={panelID} className="upload-tray-panel" hidden={!open}>
          {storageJobs.length > 0 && (
            <ul aria-label="Storage jobs">
              {storageJobs.map((job) => <StorageJobRow key={job.id} job={job}
                canRetry={canWrite && !storageActive}
                canDismiss={canWrite}
                refresh={async () => {
                  batchStorageIDs.current.add(job.id);
                  await storage.refetch();
                }}
                onDismissed={async () => {
                  batchStorageIDs.current.delete(job.id);
                  await storage.refetch();
                }} />)}
            </ul>
          )}
          {backend === 's3' && storage.isError && <p role="status">Could not load storage jobs.</p>}
          {jobs.length === 0 && storageJobs.length === 0 && <p>{backend === 's3' ? 'No activity yet.' : 'No upload activity.'}</p>}
          {jobs.length > 0 && (
            <ul aria-label="Uploads">
              {jobs.map((job) => <UploadRow key={job.id} job={job}
                active={job.id === active?.id}
                progress={progress?.jobID === job.id && progress.runKey === activeRunKey ? progress.value : undefined}
                canApply={job.status === 'collision' && jobs.some((entry) => entry.batch === job.batch && canUseBatchChoice(entry))}
                pause={() => pause(job)}
                resume={() => resume(job)}
                cancel={() => cancel(job)}
                retry={() => retry(job)}
                resolve={(choice, apply) => resolve(job, choice, apply)} />)}
            </ul>
          )}
          {jobs.some(canClearUpload) && (
            <button type="button" className="text-button" onClick={clearFinished}>Clear finished</button>
          )}
        </div>
      </aside>}
    </Uploads.Provider>
  );
}

const operationLabel = {
  move: 'Move items',
  copy: 'Copy items',
  rename: 'Rename item',
  trash: 'Move to Trash',
  restore: 'Restore from Trash',
  purge: 'Delete permanently',
  empty: 'Empty Trash',
};

function StorageJobRow({ job, canRetry, canDismiss, refresh, onDismissed }: {
  job: components['schemas']['S3JobActivity'];
  canRetry: boolean;
  canDismiss: boolean;
  refresh: () => Promise<void>;
  onDismissed: () => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState('');
  const label = operationLabel[job.operation];
  const progressLabel = job.name ? label + ' progress for ' + job.name : label + ' progress';
  const status = {
    queued: job.attempts > 0 ? 'Waiting to retry' : 'Queued',
    running: 'In progress',
    succeeded: 'Complete',
    failed: 'Failed',
    cancelled: 'Canceled',
  }[job.status];

  async function retry() {
    setRetrying(true);
    setError('');
    try {
      checkResponse(await apiClient.POST('/api/v1/drive/jobs/{id}/retry', { params: { path: { id: job.id } } }));
      await refresh();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not retry the storage job.');
    } finally {
      setRetrying(false);
    }
  }

  async function dismiss() {
    setDismissing(true);
    setError('');
    try {
      checkResponse(await apiClient.POST('/api/v1/drive/jobs/{id}/dismiss', { params: { path: { id: job.id } } }));
      await onDismissed();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not dismiss the storage job.');
    } finally {
      setDismissing(false);
    }
  }

  return (
    <li className="upload-entry">
      <div className="upload-entry-heading"><span>{label}</span><span>{status}</span></div>
      {job.name && <bdi>{job.name}</bdi>}
      {job.status === 'running' && (
        <progress aria-label={progressLabel} max={Math.max(job.progress?.total ?? 0, 1)}
          value={job.progress?.total ? job.progress.completed : undefined} />
      )}
      {job.status === 'succeeded' && Boolean(job.progress?.skipped) && (
        <small>Ignored entries skipped: {job.progress?.skipped}</small>
      )}
      {(job.status === 'succeeded' || job.status === 'failed') && job.progress?.link_updates && (
        <small>{formatLinkUpdates(job.progress.link_updates)}</small>
      )}
      {(error || job.error) && <p className="upload-error" role={error ? 'alert' : undefined}>{error || job.error}</p>}
      {job.status === 'failed' && (
        <div className="upload-entry-actions">
          <button className="text-button" type="button" disabled={!canRetry || retrying || dismissing} onClick={() => void retry()}>
            Retry
          </button>
          {canDismiss && (
            <button className="text-button" type="button" disabled={retrying || dismissing} onClick={() => void dismiss()}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function formatUploadLimit(bytes: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / MiB) + ' MiB';
}

function resolveCollision(choice: CollisionChoice, conflict: Collision): Partial<UploadJob> {
  if (choice === 'skip') return { status: 'skipped', source: undefined, conflict: undefined, tusURL: undefined, offset: 0, onFinished: undefined };
  return {
    status: 'queued',
    conflict: undefined,
    tusURL: undefined,
    offset: 0,
    attempt: uploadAttempt(choice, choice === 'replace' ? conflict.etag : undefined),
  };
}

function canClearUpload(job: UploadJob) {
  return job.status === 'complete' || job.status === 'skipped' || job.status === 'canceled'
    || (job.status === 'failed' && !job.source);
}

function canUseBatchChoice(job: UploadJob) {
  return job.source?.file && (job.status === 'queued' || job.status === 'paused' || job.status === 'failed');
}

function UploadRow({ job, active, progress, canApply, pause, resume, cancel, retry, resolve }: {
  job: UploadJob;
  active: boolean;
  progress?: UploadProgress;
  canApply: boolean;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  retry: () => void;
  resolve: (choice: CollisionChoice, apply: boolean) => void;
}) {
  const labels = {
    queued: 'Queued',
    paused: 'Paused',
    collision: 'Name conflict',
    complete: job.isFolder ? 'Folder ready' : 'Uploaded',
    failed: 'Failed',
    skipped: 'Skipped',
    canceled: 'Canceled',
  };
  const size = job.source?.file?.size ?? 0;
  const sent = progress !== undefined && progress.bytes >= size;
  const rate = progress?.bytesPerSecond ?? 0;
  const showPausedProgress = job.status === 'paused' && size > 0;
  const activeProgress = progress ?? (showPausedProgress ? { bytes: job.offset, bytesPerSecond: 0 } : undefined);
  return (
    <li className="upload-entry">
      <div className="upload-entry-heading">
        <bdi>{job.name}</bdi>
        <span>{progress ? (sent ? 'Saving…' : 'Uploading…') : active ? 'Preparing…' : labels[job.status]}</span>
      </div>
      {activeProgress && (
        <>
          <progress aria-label={'Upload progress for ' + job.name} max={Math.max(1, size)}
            value={progress && sent ? undefined : activeProgress.bytes} />
          {progress && !sent && rate > 0 && (
            <small>{formatUploadLimit(rate)}/s · {Math.max(1, Math.ceil((size - progress.bytes) / rate))} sec left</small>
          )}
        </>
      )}
      {job.status === 'collision' && job.conflict && <UploadCollision conflict={job.conflict} canApply={canApply} resolve={resolve} />}
      {job.detail && <p className="upload-error">{job.detail}</p>}
      <div className="upload-entry-actions">
        {job.status === 'queued' && job.resumable && !sent && (
          <button type="button" className="secondary-button" aria-label={'Pause ' + job.name} onClick={pause}>Pause</button>
        )}
        {job.status === 'paused' && job.source && (
          <button type="button" className="primary-button" aria-label={'Resume ' + job.name} onClick={resume}>Resume</button>
        )}
        {(job.status === 'queued' && !sent || job.status === 'paused' || (job.status === 'failed' && (job.source || job.tusURL))) && (
          <button type="button" className="secondary-button" aria-label={'Cancel ' + job.name} onClick={cancel}>Cancel</button>
        )}
        {job.status === 'failed' && job.source && (
          <button type="button" className="secondary-button" aria-label={'Retry ' + job.name} onClick={retry}>Retry</button>
        )}
      </div>
    </li>
  );
}

function UploadCollision({ conflict, canApply, resolve }: {
  conflict: Collision; canApply: boolean; resolve: (choice: CollisionChoice, apply: boolean) => void;
}) {
  const [apply, setApply] = useState(false);
  return (
    <div className="upload-collision">
      <p>{conflict.stale ? 'The destination changed. Choose again.' : (
        conflict.existing_name ? <><bdi>{conflict.existing_name}</bdi> already exists.</> : 'This name was taken during upload.'
      )}</p>
      {canApply && <label><input type="checkbox" checked={apply} onChange={(event) => setApply(event.currentTarget.checked)} /> Apply to all remaining conflicts in this batch</label>}
      <div className="upload-collision-actions">
        <button type="button" className="primary-button" onClick={() => resolve('keep_both', apply)}>Keep both</button>
        {conflict.etag && <button type="button" className="secondary-button" onClick={() => resolve('replace', apply)}>Replace</button>}
        <button type="button" className="secondary-button" onClick={() => resolve('skip', apply)}>Skip</button>
      </div>
    </div>
  );
}
