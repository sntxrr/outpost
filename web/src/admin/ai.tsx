/*
 * Admin Settings -> AI (/admin/ai):
 * Structured by feature card with Semantic Search (Embeddings) first so future
 * MCP, Chat, and Background model cards slot below cleanly without changing routes.
 */
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  HardDrive,
  Info,
  Lock,
  RefreshCw,
  Server,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActionError, Field, SecretField, SelectField, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, checkResponse, requireData } from '../api/result';
import { showToast } from '../components/ui/toast';
import { useSettingsNativeSheet } from '../settings/native-sheet';
import {
  applyAIStatusEventToResource,
  BARE_METAL_INSTALL_DOCS_URL,
  buildEmbeddingsPatch,
  buildExternalTestRequest,
  buildModelDownloadRequest,
  createDraftFromSettings,
  defaultAutoThreads,
  effectiveModelForDraft,
  estimateBackfillDuration,
  formatBytes,
  formatModeLabel,
  formatReclaimableMB,
  hasDraftChanges,
  hasStoredVectors,
  helperStateLabel,
  isAPIKeyManaged,
  isBackfillInFlight,
  isDownloadInFlight,
  isFieldLocked,
  isModeOptionLocked,
  isModeSelectorManaged,
  isURLChangedWithSavedDBKey,
  LOCK_TEXT,
  needsModelSwitchConfirmation,
  needsTurnOffConfirmation,
  resolvePublicRemoteHost,
  runtimeStatePresentation,
  shouldRefetchAfterAIStatusEvent,
  type AIEmbeddingsDraft,
  type AIEmbeddingsMode,
  type AIEmbeddingsPatch,
  type AIEmbeddingsResource,
  type AIEmbeddingsSettingsView,
  type AIEmbeddingsTestResult,
  type CatalogModel,
  type InstalledModel,
  type StatusSnapshot,
} from './ai-helpers';
import { subscribeAdminAIStatus } from './events';
import { AdminAIMCPCard } from './ai-mcp';
import './ai.css';

const embeddingsPath = '/api/v1/admin/ai/embeddings' as const;
const embeddingsTestPath = '/api/v1/admin/ai/embeddings/test' as const;
const modelDownloadPath = '/api/v1/admin/ai/models/download' as const;
const modelDeletePath = '/api/v1/admin/ai/models/{filename}' as const;
const jobCancelPath = '/api/v1/admin/jobs/{id}/cancel' as const;
const searchReindexPath = '/api/v1/admin/jobs/search-reindex' as const;

const identifierInputProps = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
} as const;

function settingsSignature(settings: AIEmbeddingsSettingsView): string {
  return JSON.stringify([
    settings.mode,
    settings.url,
    settings.model_file,
    settings.model,
    settings.threads,
    settings.api_key_set,
    settings.managed_fields,
  ]);
}

function LockBadge({ label = LOCK_TEXT }: { label?: string }) {
  return (
    <span className="admin-ai-lock-badge" data-testid="config-lock-badge">
      <Lock size={12} aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Native `<dialog>` modal following modern-web-guidance:
 * - No `role="dialog"`, no `aria-modal`, no manual focus trap or Esc keydown listener.
 * - Sets the HTML `autofocus` attribute on `initialFocusRef` before calling `showModal()`
 *   so native modal focus lands on the intended safe or primary control instead of the X button.
 * - Confirmation dialogs close on confirm before invoking `useStepUp` so StepUpPrompt
 *   is never occluded or inert behind the top-layer `<dialog>`, and any mutation errors
 *   surface in the owning panel/form's ActionError.
 */
export function NativeModalDialog({
  title,
  testID,
  initialFocusRef,
  close,
  children,
  footer,
}: {
  title: string;
  testID: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  close: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const titleID = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(false);
  const sheet = useSettingsNativeSheet({
    open: true,
    dialogRef,
    onDismiss: close,
  });

  useEffect(() => {
    mountedRef.current = true;
    const el = dialogRef.current;
    if (el) {
      el.setAttribute('closedby', 'closerequest');
      if (initialFocusRef?.current) {
        initialFocusRef.current.setAttribute('autofocus', '');
      }
      if (!el.open && typeof el.showModal === 'function') {
        el.showModal();
      }
    }
    return () => {
      mountedRef.current = false;
      if (el && el.open && typeof el.close === 'function') {
        el.close();
      }
    };
  }, [initialFocusRef]);

  return (
    <dialog
      ref={sheet.ref}
      className={sheet.sheetClass ? `admin-ai-dialog ${sheet.sheetClass}` : 'admin-ai-dialog'}
      aria-labelledby={titleID}
      data-testid={testID}
      onPointerDown={sheet.onPointerDown}
      onPointerUp={sheet.onPointerUp}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (!mountedRef.current || event.currentTarget.open) return;
        close();
      }}
    >
      {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" data-testid={`${testID}-handle`} />}
      <div className="admin-ai-dialog-head">
        <h2 id={titleID}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close dialog"
          onClick={close}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="admin-ai-dialog-body">{children}</div>
      <div className="admin-ai-dialog-actions">{footer}</div>
    </dialog>
  );
}

export function GemmaLicenseDialog({
  model,
  onConfirm,
  close,
}: {
  model: CatalogModel;
  onConfirm: () => void;
  close: () => void;
}) {
  const [accepted, setAccepted] = useState(false);
  const checkboxID = useId();
  const checkboxRef = useRef<HTMLInputElement>(null);

  return (
    <NativeModalDialog
      title={`Accept ${model.license_name}`}
      testID="ai-license-dialog"
      initialFocusRef={checkboxRef}
      close={close}
      footer={
        <>
          <button type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!accepted}
            data-testid="ai-license-confirm"
            onClick={onConfirm}
          >
            Accept and download
          </button>
        </>
      }
    >
      <p>
        <strong>{model.display_name}</strong> ({formatBytes(model.size_bytes)}) is governed by the{' '}
        <strong>{model.license_name}</strong>, which is separate from Outpost&apos;s Apache-2.0 license.
        Review and accept both documents before downloading the weights onto this Instance.
      </p>
      <div className="admin-ai-dialog-links">
        <a href={model.license_url} target="_blank" rel="noopener noreferrer">
          Gemma Terms of Use <ExternalLink size={13} aria-hidden="true" />
        </a>
        {model.prohibited_use_url && (
          <a href={model.prohibited_use_url} target="_blank" rel="noopener noreferrer">
            Gemma Prohibited Use Policy <ExternalLink size={13} aria-hidden="true" />
          </a>
        )}
      </div>
      <label className="check-field" htmlFor={checkboxID}>
        <input
          ref={checkboxRef}
          id={checkboxID}
          type="checkbox"
          checked={accepted}
          data-testid="ai-license-checkbox"
          onChange={(event) => setAccepted(event.currentTarget.checked)}
        />
        <span>I have read and accept the Gemma Terms of Use and Prohibited Use Policy.</span>
      </label>
    </NativeModalDialog>
  );
}

export function RemoveModelConfirmDialog({
  model,
  onConfirm,
  close,
}: {
  model: InstalledModel;
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <NativeModalDialog
      title="Remove local model file?"
      testID="ai-remove-model-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-tone="danger"
            data-testid="ai-remove-model-confirm"
            onClick={onConfirm}
          >
            Remove file
          </button>
        </>
      }
    >
      <p>
        Delete <code>{model.filename}</code> ({formatBytes(model.size_bytes)}) from this Instance&apos;s{' '}
        <code>models/</code> directory? You can download or copy it again later.
      </p>
    </NativeModalDialog>
  );
}

export function ModelSwitchConfirmDialog({
  currentModel,
  targetModel,
  targetMode,
  eligibleItems,
  onConfirm,
  close,
}: {
  currentModel: string;
  targetModel: string;
  targetMode: AIEmbeddingsMode;
  eligibleItems: StatusSnapshot['eligible_items'];
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const estimate = estimateBackfillDuration(eligibleItems.total, targetMode);
  return (
    <NativeModalDialog
      title="Switch embedding model?"
      testID="ai-model-switch-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-testid="ai-model-switch-confirm"
            onClick={onConfirm}
          >
            Switch model and re-index
          </button>
        </>
      }
    >
      <p>
        Switching from <strong>{currentModel}</strong> to <strong>{targetModel}</strong> builds a new semantic
        search index in the background. Keyword search (FTS5) continues working without interruption while the new
        index builds.
      </p>
      <div className="admin-ai-dialog-stats" data-testid="ai-model-switch-estimate">
        <span>
          <strong>Items to re-embed:</strong> {eligibleItems.total.toLocaleString()} total ({eligibleItems.notes.toLocaleString()} Notes ·{' '}
          {eligibleItems.drive.toLocaleString()} Drive · {eligibleItems.mail.toLocaleString()} Mail)
        </span>
        <span>
          <strong>Rough estimate:</strong> {estimate}
        </span>
      </div>
    </NativeModalDialog>
  );
}

export function TurnOffConfirmDialog({
  totalVectorBytes,
  totalChunkCount,
  alreadyOff = false,
  onConfirm,
  close,
}: {
  totalVectorBytes: number;
  totalChunkCount: number;
  alreadyOff?: boolean;
  onConfirm: (clearVectors: boolean) => void;
  close: () => void;
}) {
  const [clearVectors, setClearVectors] = useState(false);
  const checkboxID = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const reclaimLabel = formatReclaimableMB(totalVectorBytes);

  return (
    <NativeModalDialog
      title={alreadyOff ? 'Delete stored semantic search vectors?' : 'Turn off semantic search?'}
      testID="ai-turn-off-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-tone={clearVectors || alreadyOff ? 'danger' : undefined}
            disabled={alreadyOff && !clearVectors}
            data-testid="ai-turn-off-confirm"
            onClick={() => onConfirm(alreadyOff ? true : clearVectors)}
          >
            {alreadyOff ? 'Delete vectors' : 'Turn off'}
          </button>
        </>
      }
    >
      <p>
        {alreadyOff
          ? `This Instance currently holds ${totalChunkCount.toLocaleString()} indexed semantic search chunks (${reclaimLabel}). Keyword search (FTS5) is unaffected.`
          : 'Outpost will stop generating embeddings and fall back to keyword search (FTS5). Your existing vectors can stay in place if you plan to turn semantic search back on.'}
      </p>
      <label className="check-field" htmlFor={checkboxID}>
        <input
          id={checkboxID}
          type="checkbox"
          checked={clearVectors}
          data-testid="ai-clear-vectors-checkbox"
          onChange={(event) => setClearVectors(event.currentTarget.checked)}
        />
        <span>
          {alreadyOff
            ? `Confirm deleting stored semantic search vectors (reclaims ${reclaimLabel} from database and backups)`
            : `Also delete stored semantic search vectors (reclaims ${reclaimLabel} from database and backups)`}
        </span>
      </label>
    </NativeModalDialog>
  );
}

export function PublicHostPrivacyNotice({ host }: { host: string }) {
  return (
    <div className="admin-ai-notice" role="note" data-testid="ai-public-host-notice">
      <Info size={16} aria-hidden="true" />
      <div className="admin-ai-notice-body">
        <p>
          Note, Drive, and Email text will be sent to <strong>{host}</strong> for embedding.
        </p>
      </div>
    </div>
  );
}

export function ExternalTestResultBanner({ result }: { result: AIEmbeddingsTestResult }) {
  if (result.ok) {
    return (
      <div className="admin-ai-notice" data-tone="ok" role="status" data-testid="ai-test-result">
        <CheckCircle2 size={16} aria-hidden="true" />
        <div className="admin-ai-notice-body">
          <p>
            Connection succeeded in <strong>{result.latency_ms} ms</strong>
            {result.dimensions ? (
              <>
                {' '}· Detected <strong>{result.dimensions}</strong> dimensions
              </>
            ) : null}
            {result.model ? <> ({result.model})</> : null}.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-ai-notice" data-tone="err" role="alert" data-testid="ai-test-result">
      <XCircle size={16} aria-hidden="true" />
      <div className="admin-ai-notice-body">
        <p>{result.error || 'Connection test failed.'}</p>
        {result.private_origin_blocked && (
          <p data-testid="ai-private-origin-guidance">
            {result.private_origin ? (
              <>
                Approve <code>{result.private_origin}</code> in{' '}
              </>
            ) : (
              <>Approve this private or Docker origin in </>
            )}
            <Link to="/admin/connected-accounts">Connected accounts</Link> → Servers on your own network.
          </p>
        )}
      </div>
    </div>
  );
}

export function BareMetalMissingNotice({ prlimitMissing = false }: { prlimitMissing?: boolean }) {
  return (
    <div className="admin-ai-notice" data-tone="warn" role="note" data-testid="ai-bare-metal-notice">
      <AlertTriangle size={16} aria-hidden="true" />
      <div className="admin-ai-notice-body">
        <p>
          <strong>Built-in AI helper (<code>llama-server</code>) was not found on <code>PATH</code>.</strong>{' '}
          Official Outpost Docker images include it automatically; bare-metal installs need{' '}
          <code>llama-server</code> installed before built-in embeddings can start.
        </p>
        {prlimitMissing && (
          <p>
            Linux also requires <code>prlimit</code> (from <code>util-linux</code>) on <code>PATH</code> to enforce
            helper memory limits.
          </p>
        )}
        <p>
          <a href={BARE_METAL_INSTALL_DOCS_URL} target="_blank" rel="noopener noreferrer">
            Bare-metal llama-server install guide <ExternalLink size={13} aria-hidden="true" />
          </a>
        </p>
      </div>
    </div>
  );
}

export function AISemanticSearchStatus({
  status,
  settings,
  showBareMetalNotice = true,
  reindexing,
  reindexError,
  reindexMessage,
  onRebuildIndex,
  onDeleteStoredVectors,
}: {
  status: StatusSnapshot;
  settings: AIEmbeddingsSettingsView;
  showBareMetalNotice?: boolean;
  reindexing: boolean;
  reindexError: Error | null;
  reindexMessage: string;
  onRebuildIndex: () => void;
  onDeleteStoredVectors?: () => void;
}) {
  const presentation = runtimeStatePresentation(status);
  const activeIndex = status.active_index;
  const buildingIndex = status.building_index;
  const backfill = status.backfill;
  const backfillActive = isBackfillInFlight(backfill);
  const missingBinary =
    status.state === 'missing_binary' || (status.mode === 'built_in' && !status.helper.llama_server_found);
  const runtimeError = status.error || (status.mode === 'built_in' ? status.helper.last_error : '');

  const activeModelDisplay = activeIndex
    ? `${activeIndex.model} · ${activeIndex.dimensions} dims`
    : status.model || settings.effective_model || 'None';

  const chunkCount = activeIndex ? activeIndex.chunk_count : status.total_chunk_count;
  const vectorBytes = activeIndex ? activeIndex.approx_vector_bytes : status.total_vector_bytes;

  const backfillTotal = backfill?.total_eligible || status.eligible_items.total;
  const backfillPercent =
    backfill && backfillTotal > 0 ? Math.min(100, Math.round((backfill.processed / backfillTotal) * 100)) : undefined;

  return (
    <div className="admin-ai-status" data-testid="admin-ai-status">
      <div className="admin-ai-status-top">
        <div className="admin-ai-status-badges">
          <span className="admin-ai-badge" data-testid="ai-status-mode">
            Mode: {formatModeLabel(status.mode)}
          </span>
          <span className="admin-ai-badge" data-tone={presentation.tone} data-testid="ai-status-state">
            {presentation.tone === 'ok' && <CheckCircle2 size={13} aria-hidden="true" />}
            {presentation.tone === 'warn' && <AlertTriangle size={13} aria-hidden="true" />}
            {presentation.tone === 'err' && <XCircle size={13} aria-hidden="true" />}
            {presentation.label}
          </span>
          {status.mode === 'built_in' && (
            <span className="admin-ai-badge" data-testid="ai-helper-state">
              <Cpu size={13} aria-hidden="true" /> Helper: {helperStateLabel(status)}
            </span>
          )}
        </div>
        <div className="admin-ai-status-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={reindexing}
            aria-busy={reindexing || undefined}
            data-testid="ai-rebuild-index-btn"
            onClick={onRebuildIndex}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {reindexing ? 'Queuing…' : 'Rebuild index'}
          </button>
          {status.mode === 'disabled' && hasStoredVectors(status) && onDeleteStoredVectors && (
            <button
              type="button"
              className="admin-quiet-button"
              data-testid="ai-delete-vectors-btn"
              onClick={onDeleteStoredVectors}
            >
              Delete stored vectors
            </button>
          )}
        </div>
      </div>

      <dl className="admin-ai-metrics">
        <div className="admin-ai-metric">
          <dt>Active model &amp; dimensions</dt>
          <dd data-testid="ai-active-model">
            {activeModelDisplay}
            {buildingIndex && (
              <small>
                Building index for {buildingIndex.model} ({buildingIndex.dimensions} dims)…
              </small>
            )}
          </dd>
        </div>
        <div className="admin-ai-metric">
          <dt>Indexed chunks</dt>
          <dd data-testid="ai-chunk-count">
            {chunkCount.toLocaleString()}
            <small>
              {vectorBytes > 0 ? `${formatBytes(vectorBytes)} stored` : 'No vectors stored'}
              {status.pending_dirty_count > 0 ? ` · ${status.pending_dirty_count.toLocaleString()} pending` : ''}
            </small>
          </dd>
        </div>
        <div className="admin-ai-metric">
          <dt>Eligible workspace items</dt>
          <dd>
            {status.eligible_items.total.toLocaleString()}
            <small>
              {status.eligible_items.notes.toLocaleString()} Notes · {status.eligible_items.drive.toLocaleString()} Drive ·{' '}
              {status.eligible_items.mail.toLocaleString()} Mail
            </small>
          </dd>
        </div>
      </dl>

      {missingBinary && showBareMetalNotice && (
        <BareMetalMissingNotice
          prlimitMissing={status.helper.prlimit_required && !status.helper.prlimit_found}
        />
      )}

      {!missingBinary && runtimeError && (
        <div className="admin-ai-notice" data-tone="err" role="alert" data-testid="ai-status-error">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="admin-ai-notice-body">
            <p>{runtimeError}</p>
          </div>
        </div>
      )}

      {backfill && (backfillActive || backfill.status === 'completed' || backfill.status === 'cancelled') && (
        <div className="admin-ai-progress-block" data-testid="ai-backfill-progress">
          <div className="admin-ai-progress-header">
            <strong role="status">
              {backfill.status === 'completed'
                ? 'Backfill completed'
                : backfill.status === 'cancelled'
                  ? 'Backfill cancelled'
                  : backfill.status === 'queued'
                    ? 'Backfill queued…'
                    : backfill.current_kind
                      ? `Indexing ${backfill.current_kind} items…`
                      : 'Indexing semantic search…'}
            </strong>
            <span className="admin-ai-progress-meta">
              {backfillTotal > 0
                ? `${backfill.processed.toLocaleString()} / ${backfillTotal.toLocaleString()} items${backfillPercent !== undefined ? ` (${backfillPercent}%)` : ''}`
                : `${backfill.processed.toLocaleString()} items processed`}
              {' '}· {backfill.embedded.toLocaleString()} embedded
              {backfill.failed > 0 ? ` · ${backfill.failed.toLocaleString()} retrying` : ''}
            </span>
          </div>
          {backfillActive && (
            <progress
              className="admin-ai-progress"
              aria-label="Semantic search backfill progress"
              value={backfillTotal > 0 ? Math.min(backfill.processed, backfillTotal) : undefined}
              max={backfillTotal > 0 ? backfillTotal : undefined}
            />
          )}
        </div>
      )}

      <ActionError error={reindexError} />
      <p role="status" className={reindexMessage ? 'muted' : 'sr-only'}>
        {reindexMessage}
      </p>
    </div>
  );
}

export function AIBuiltInPanel({
  settings,
  status,
  catalog,
  installedModels,
  draft,
  downloadPendingModelID,
  cancellingJobID,
  downloadError,
  removeError,
  onSelectModelFile,
  onThreadsChange,
  onDownloadModel,
  onCancelDownload,
  onRequestRemoveModel,
}: {
  settings: AIEmbeddingsSettingsView;
  status: StatusSnapshot;
  catalog: CatalogModel[];
  installedModels: InstalledModel[];
  draft: AIEmbeddingsDraft;
  downloadPendingModelID: string | null;
  cancellingJobID: string | null;
  downloadError: Error | null;
  removeError?: Error | null;
  onSelectModelFile: (filename: string) => void;
  onThreadsChange: (threads: number) => void;
  onDownloadModel: (model: CatalogModel) => void;
  onCancelDownload: (jobID: string) => void;
  onRequestRemoveModel: (model: InstalledModel) => void;
}) {
  const modelFileLocked = isFieldLocked(settings, 'model_file');
  const threadsLocked = isFieldLocked(settings, 'threads');
  const download = status.download;
  const activeDownload = isDownloadInFlight(download) ? download : null;
  const hostCores = Math.max(1, status.helper.host_cores || 1);
  const autoThreads = defaultAutoThreads(hostCores);
  const threadOptions = Array.from({ length: hostCores }, (_, index) => index + 1);
  if (draft.threads > hostCores) {
    threadOptions.push(draft.threads);
  }

  const installedByFilename = new Map(installedModels.map((item) => [item.filename, item]));
  const installedByCatalogID = new Map(
    installedModels.filter((item) => item.catalog_model_id).map((item) => [item.catalog_model_id!, item]),
  );

  // Check if the configured/selected model_file isn't in `installed_models` (for example a config-managed absolute path).
  const customOrMissingSelected =
    draft.modelFile.trim() !== '' && !installedByFilename.has(draft.modelFile.trim());

  return (
    <div className="admin-ai-panel" data-testid="ai-builtin-panel">
      {!status.helper.llama_server_found && (
        <BareMetalMissingNotice
          prlimitMissing={status.helper.prlimit_required && !status.helper.prlimit_found}
        />
      )}

      <div className="admin-ai-subhead">
        <h3>Curated embedding models</h3>
        <p>
          Commit-pinned, SHA-256-verified GGUF weights downloaded into <code>&lt;data.dir&gt;/models/</code>.
        </p>
      </div>

      <ActionError error={downloadError} />

      <ul className="admin-ai-catalog" data-testid="ai-model-catalog">
        {catalog.map((model) => {
          const installed = installedByCatalogID.get(model.id) ?? installedByFilename.get(model.filename);
          const isThisDownloading = activeDownload?.model_id === model.id;
          const isFailedForThis = !activeDownload && download?.model_id === model.id && download.stage === 'failed';
          const isActive = Boolean(installed?.active);
          const isSelected = draft.modelFile === model.filename;
          const totalBytes = isThisDownloading && activeDownload.total_bytes > 0 ? activeDownload.total_bytes : model.size_bytes;
          const downloadedBytes = isThisDownloading ? activeDownload.bytes_downloaded : 0;
          const pct = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;

          return (
            <li key={model.id} className="admin-ai-catalog-item" data-testid={`ai-catalog-${model.id}`}>
              <div className="admin-ai-catalog-row">
                <div className="admin-ai-catalog-info">
                  <div className="admin-ai-catalog-title">
                    <strong>{model.display_name}</strong>
                    <span className="admin-ai-badge" data-tone={model.tier === 'recommended' ? 'accent' : undefined}>
                      {model.tier_label}
                    </span>
                    {isActive && (
                      <span className="admin-ai-badge" data-tone="ok" data-testid={`ai-catalog-active-${model.id}`}>
                        Active
                      </span>
                    )}
                    {!isActive && installed && (
                      <span className="admin-ai-badge" data-testid={`ai-catalog-downloaded-${model.id}`}>
                        Downloaded
                      </span>
                    )}
                  </div>
                  <div className="admin-ai-catalog-meta">
                    <span>{formatBytes(model.size_bytes)}</span>
                    <span>{model.dimensions} dimensions</span>
                    <span>{model.quantization}</span>
                    <a href={model.license_url} target="_blank" rel="noopener noreferrer">
                      {model.license_name} <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  </div>
                </div>

                <div className="admin-ai-catalog-actions">
                  {isThisDownloading ? (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!activeDownload.job_id || cancellingJobID === activeDownload.job_id}
                      data-testid={`ai-cancel-download-${model.id}`}
                      onClick={() => {
                        if (activeDownload.job_id) onCancelDownload(activeDownload.job_id);
                      }}
                    >
                      {cancellingJobID === activeDownload.job_id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  ) : installed ? (
                    !isSelected && !modelFileLocked ? (
                      <button
                        type="button"
                        className="secondary-button"
                        data-testid={`ai-select-catalog-${model.id}`}
                        onClick={() => onSelectModelFile(model.filename)}
                      >
                        Select
                      </button>
                    ) : null
                  ) : (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={Boolean(activeDownload) || downloadPendingModelID !== null}
                      aria-busy={downloadPendingModelID === model.id || undefined}
                      data-testid={`ai-download-${model.id}`}
                      onClick={() => onDownloadModel(model)}
                    >
                      <Download size={14} aria-hidden="true" />
                      {downloadPendingModelID === model.id ? 'Starting…' : 'Download'}
                    </button>
                  )}
                </div>
              </div>

              {isThisDownloading && (
                <div className="admin-ai-progress-block" data-testid={`ai-download-progress-${model.id}`}>
                  <div className="admin-ai-progress-header">
                    <strong role="status">
                      {activeDownload.stage === 'queued'
                        ? 'Download queued…'
                        : activeDownload.stage === 'verifying'
                          ? 'Verifying SHA-256 checksum…'
                          : 'Downloading'}
                    </strong>
                    <span className="admin-ai-progress-meta">
                      {activeDownload.stage === 'downloading' ? `${pct}% · ` : ''}
                      {formatBytes(downloadedBytes)} / {formatBytes(totalBytes)}
                    </span>
                  </div>
                  <progress
                    className="admin-ai-progress"
                    aria-label={`Downloading ${model.display_name}`}
                    value={activeDownload.stage === 'downloading' && totalBytes > 0 ? downloadedBytes : undefined}
                    max={activeDownload.stage === 'downloading' && totalBytes > 0 ? totalBytes : undefined}
                  />
                </div>
              )}

              {isFailedForThis && download.error && (
                <p className="inline-error" role="alert" data-testid={`ai-download-error-${model.id}`}>
                  Download failed: {download.error}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <fieldset className="admin-ai-fieldset" data-testid="ai-installed-models">
        <legend>
          Local GGUF model files {modelFileLocked && <LockBadge />}
        </legend>
        <div className="admin-ai-subhead">
          <p>
            Choose a downloaded model or copy any custom <code>.gguf</code> embedding model into{' '}
            <code>&lt;data.dir&gt;/models/</code> on the server and reload this page.
          </p>
        </div>

        <ActionError error={removeError ?? null} />

        {customOrMissingSelected && (
          <div className="admin-ai-notice" data-tone="warn" role="note" data-testid="ai-custom-model-file-note">
            <HardDrive size={16} aria-hidden="true" />
            <div className="admin-ai-notice-body">
              <p>
                Configured path: <code>{draft.modelFile}</code>
                {modelFileLocked ? ' (set by configuration).' : ' (not currently listed in <data.dir>/models/).'}
              </p>
            </div>
          </div>
        )}

        {installedModels.length === 0 ? (
          <div className="admin-ai-empty-models" data-testid="ai-no-installed-models">
            No <code>.gguf</code> model files found in <code>&lt;data.dir&gt;/models/</code> yet. Download one from
            the catalog above or drop a custom GGUF file into that folder.
          </div>
        ) : (
          <ul className="admin-ai-installed">
            {installedModels.map((item) => {
              const catalogMatch = catalog.find((c) => c.id === item.catalog_model_id || c.filename === item.filename);
              const isDownloadingThis = Boolean(
                activeDownload && catalogMatch && activeDownload.model_id === catalogMatch.id,
              );
              const removeDisabled = item.active || isDownloadingThis;
              const radioID = `ai-local-model-${item.filename}`;

              return (
                <li key={item.filename} className="admin-ai-installed-item" data-testid={`ai-installed-${item.filename}`}>
                  <label className="admin-ai-installed-choice" htmlFor={radioID}>
                    <input
                      id={radioID}
                      type="radio"
                      name="ai_model_file"
                      value={item.filename}
                      checked={draft.modelFile === item.filename}
                      disabled={modelFileLocked}
                      onChange={() => onSelectModelFile(item.filename)}
                    />
                    <span className="admin-ai-installed-meta">
                      <span className="admin-ai-installed-name">
                        <span>{item.filename}</span>
                        {item.active && (
                          <span className="admin-ai-badge" data-tone="ok">
                            Active
                          </span>
                        )}
                      </span>
                      <span className="admin-ai-installed-size">{formatBytes(item.size_bytes)}</span>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={removeDisabled}
                    aria-label={`Remove ${item.filename}`}
                    data-testid={`ai-remove-${item.filename}`}
                    onClick={() => onRequestRemoveModel(item)}
                  >
                    <Trash2 size={14} aria-hidden="true" /> Remove
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      <div>
        <div className="admin-ai-field-header">
          {threadsLocked && <LockBadge />}
        </div>
        <SelectField
          label="CPU threads"
          name="ai_threads"
          value={String(draft.threads)}
          disabled={threadsLocked}
          hint={
            threadsLocked
              ? `${LOCK_TEXT}. Lower values keep small servers responsive while backfilling.`
              : 'Lower values keep small servers responsive during background indexing.'
          }
          onChange={(event) => onThreadsChange(Number.parseInt(event.currentTarget.value, 10) || 0)}
        >
          <option value="0">
            Auto ({autoThreads} of {hostCores} {hostCores === 1 ? 'core' : 'cores'})
          </option>
          {threadOptions.map((count) => (
            <option key={count} value={String(count)}>
              {count} {count === 1 ? 'thread' : 'threads'}
            </option>
          ))}
        </SelectField>
      </div>
    </div>
  );
}

export function AIExternalPanel({
  settings,
  draft,
  testResult,
  testPending,
  testError,
  onChange,
  onTestConnection,
}: {
  settings: AIEmbeddingsSettingsView;
  draft: AIEmbeddingsDraft;
  testResult: AIEmbeddingsTestResult | null;
  testPending: boolean;
  testError: Error | null;
  onChange: (patch: Partial<AIEmbeddingsDraft>) => void;
  onTestConnection: () => void;
}) {
  const urlLocked = isFieldLocked(settings, 'url');
  const modelLocked = isFieldLocked(settings, 'model');
  const apiKeyFieldLocked = isFieldLocked(settings, 'api_key');
  const apiKeyLocked = isAPIKeyManaged(settings);
  const clearKeyID = useId();

  const publicRemoteHost = resolvePublicRemoteHost(draft.url, testResult);

  const urlChangedWithKey = isURLChangedWithSavedDBKey(settings, draft);

  return (
    <div className="admin-ai-panel" data-testid="ai-external-panel">
      <div className="admin-ai-subhead">
        <h3>External OpenAI-compatible endpoint</h3>
        <p>
          Connect to Ollama, LM Studio, vLLM, or a hosted OpenAI-compatible <code>/v1/embeddings</code> API.
        </p>
      </div>

      <div className="admin-ai-external-fields">
        <div>
          {urlLocked && <LockBadge />}
          <Field
            label="Base URL"
            name="ai_url"
            type="url"
            value={draft.url}
            required={!urlLocked}
            disabled={urlLocked}
            maxLength={2048}
            placeholder="http://127.0.0.1:11434/v1"
            hint={urlLocked ? LOCK_TEXT : 'Endpoint base URL (Outpost calls /v1/embeddings).'}
            {...identifierInputProps}
            onChange={(event) => onChange({ url: event.currentTarget.value })}
          />
        </div>

        <div>
          {modelLocked && <LockBadge />}
          <Field
            label="Model name"
            name="ai_model"
            value={draft.model}
            required={!modelLocked}
            disabled={modelLocked}
            maxLength={256}
            placeholder="nomic-embed-text"
            hint={modelLocked ? LOCK_TEXT : 'Exact model identifier sent to /v1/embeddings.'}
            {...identifierInputProps}
            onChange={(event) => onChange({ model: event.currentTarget.value })}
          />
        </div>

        <div className="admin-ai-key-group">
          {apiKeyLocked && <LockBadge />}
          <SecretField
            label="API key (optional)"
            name="ai_api_key"
            reveal="API key"
            value={draft.apiKey}
            disabled={apiKeyLocked || draft.clearApiKey}
            maxLength={4096}
            autoComplete="off"
            placeholder={settings.api_key_set && !draft.clearApiKey ? 'Saved' : 'Optional Bearer token'}
            hint={
              apiKeyFieldLocked
                ? LOCK_TEXT
                : apiKeyLocked
                  ? 'Managed by config — set OUTPOST_AI_EMBEDDINGS_API_KEY when the Base URL is set by config.'
                  : urlChangedWithKey
                    ? 'You changed the Base URL while a key is saved. Enter a new key or check Clear key before saving.'
                    : settings.api_key_set
                      ? 'A key is saved and encrypted. Leave blank to keep it, type a new one to replace it, or check Clear key.'
                      : 'Leave blank for local endpoints that do not require authentication.'
            }
            onChange={(event) => onChange({ apiKey: event.currentTarget.value, clearApiKey: false })}
          />
          {settings.api_key_set && !apiKeyLocked && (
            <label className="check-field" htmlFor={clearKeyID}>
              <input
                id={clearKeyID}
                type="checkbox"
                checked={draft.clearApiKey}
                data-testid="ai-clear-api-key"
                onChange={(event) =>
                  onChange({
                    clearApiKey: event.currentTarget.checked,
                    ...(event.currentTarget.checked ? { apiKey: '' } : {}),
                  })
                }
              />
              <span>Clear key</span>
            </label>
          )}
        </div>
      </div>

      {publicRemoteHost && <PublicHostPrivacyNotice host={publicRemoteHost} />}

      <div className="admin-ai-status-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={testPending || !draft.url.trim() || !draft.model.trim()}
          aria-busy={testPending || undefined}
          data-testid="ai-test-connection-btn"
          onClick={onTestConnection}
        >
          <Server size={14} aria-hidden="true" />
          {testPending ? 'Testing…' : 'Test connection'}
        </button>
      </div>

      <ActionError error={testError} />
      {testResult && <ExternalTestResultBanner result={testResult} />}
    </div>
  );
}

export function AdminAI({ userID }: { userID: string }) {
  const queryKey = useMemo(() => ['admin', 'ai', 'embeddings', userID] as const, [userID]);
  const queryClient = useQueryClient();
  const stepUp = useStepUp();

  const { data: resource } = useSuspenseQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(embeddingsPath, { signal })),
  });

  const catalog = resource.catalog ?? [];
  const installedModels = resource.installed_models ?? [];
  const sig = settingsSignature(resource.settings);
  const lastSyncedSigRef = useRef(sig);

  const [draft, setDraft] = useState<AIEmbeddingsDraft>(() =>
    createDraftFromSettings(resource.settings, installedModels),
  );

  // Sync draft when server settings change (without resetting during unrelated SSE progress ticks).
  useEffect(() => {
    if (sig !== lastSyncedSigRef.current) {
      lastSyncedSigRef.current = sig;
      setDraft(createDraftFromSettings(resource.settings, installedModels));
    }
  }, [sig, resource.settings, installedModels]);

  // If the admin downloaded their first model in built-in mode and no modelFile is picked yet, select it.
  useEffect(() => {
    if (draft.mode === 'built_in' && !draft.modelFile && installedModels.length > 0 && !isFieldLocked(resource.settings, 'model_file')) {
      setDraft((prev) => (prev.modelFile ? prev : { ...prev, modelFile: installedModels[0]!.filename }));
    }
  }, [draft.mode, draft.modelFile, installedModels, resource.settings]);

  // Live `ai.status` Admin SSE updates for helper state, backfill progress, and model download progress.
  useEffect(() => {
    return subscribeAdminAIStatus({
      onReconnected() {
        void queryClient.invalidateQueries({ queryKey });
      },
      onStatus(event) {
        queryClient.setQueryData<AIEmbeddingsResource>(queryKey, (current) =>
          current ? applyAIStatusEventToResource(current, event) : current,
        );
        if (shouldRefetchAfterAIStatusEvent(event)) {
          void queryClient.invalidateQueries({ queryKey });
        }
      },
    });
  }, [queryClient, queryKey]);

  const saveAction = useAction();
  const testAction = useAction();
  const downloadAction = useAction();
  const removeAction = useAction();

  const [testResult, setTestResult] = useState<AIEmbeddingsTestResult | null>(null);
  const [licenseDialogModel, setLicenseDialogModel] = useState<CatalogModel | null>(null);
  const [removeDialogModel, setRemoveDialogModel] = useState<InstalledModel | null>(null);
  const [confirmModelSwitch, setConfirmModelSwitch] = useState(false);
  const [turnOffModal, setTurnOffModal] = useState<{ alreadyOff: boolean } | null>(null);
  const [downloadPendingModelID, setDownloadPendingModelID] = useState<string | null>(null);
  const [cancellingJobID, setCancellingJobID] = useState<string | null>(null);

  const [reindexing, setReindexing] = useState(false);
  const [reindexError, setReindexError] = useState<Error | null>(null);
  const [reindexMessage, setReindexMessage] = useState('');
  const reindexKeyRef = useRef<string | null>(null);

  const modeManaged = isModeSelectorManaged(resource.settings);
  const dirty = hasDraftChanges(resource.settings, draft);
  const urlChangedWithKey = isURLChangedWithSavedDBKey(resource.settings, draft);

  async function commitPatch(patch: AIEmbeddingsPatch, successToast: string) {
    let saved: AIEmbeddingsResource | undefined;
    await stepUp(async () => {
      saved = requireData(await apiClient.PATCH(embeddingsPath, { body: patch }));
    });
    if (!saved) return; // User dismissed step-up prompt.
    lastSyncedSigRef.current = settingsSignature(saved.settings);
    queryClient.setQueryData(queryKey, saved);
    setDraft(createDraftFromSettings(saved.settings, saved.installed_models ?? []));
    setTestResult(null);
    setConfirmModelSwitch(false);
    setTurnOffModal(null);
    showToast({ message: successToast });
  }

  function handleFormSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    saveAction.clearError();

    if (draft.mode === 'built_in' && !isFieldLocked(resource.settings, 'model_file') && !draft.modelFile.trim()) {
      void saveAction.run(async () => {
        throw new Error('Download or choose a local GGUF model file before saving built-in mode.');
      });
      return;
    }
    if (draft.mode === 'external') {
      if (!isFieldLocked(resource.settings, 'url') && !draft.url.trim()) {
        void saveAction.run(async () => {
          throw new Error('Enter an external embeddings base URL before saving.');
        });
        return;
      }
      if (!isFieldLocked(resource.settings, 'model') && !draft.model.trim()) {
        void saveAction.run(async () => {
          throw new Error('Enter a model name before saving.');
        });
        return;
      }
      if (urlChangedWithKey) {
        void saveAction.run(async () => {
          throw new Error('Enter a new API key or check Clear key when changing the Base URL.');
        });
        return;
      }
    }

    if (needsTurnOffConfirmation(resource, draft)) {
      setTurnOffModal({ alreadyOff: false });
      return;
    }
    if (needsModelSwitchConfirmation(resource, draft)) {
      setConfirmModelSwitch(true);
      return;
    }

    const patch = buildEmbeddingsPatch(resource, draft);
    void saveAction.run(async () => {
      try {
        await commitPatch(patch, 'Semantic search settings saved');
      } catch (error) {
        if (error instanceof APIError && error.status === 409 && error.code === 'model_switch_confirmation_required') {
          setConfirmModelSwitch(true);
          return;
        }
        throw error;
      }
    });
  }

  function handleTestConnection() {
    setTestResult(null);
    testAction.clearError();
    const requestBody = buildExternalTestRequest(draft);
    void testAction.run(async () => {
      let result: AIEmbeddingsTestResult | undefined;
      await stepUp(async () => {
        result = requireData(await apiClient.POST(embeddingsTestPath, { body: requestBody }));
      });
      if (result) {
        setTestResult(result);
      }
    });
  }

  async function startModelDownload(model: CatalogModel, acceptLicense: boolean) {
    setDownloadPendingModelID(model.id);
    downloadAction.clearError();
    try {
      await downloadAction.run(async () => {
        let accepted = false;
        await stepUp(async () => {
          requireData(
            await apiClient.POST(modelDownloadPath, {
              body: buildModelDownloadRequest(model.id, acceptLicense),
            }),
          );
          accepted = true;
        });
        if (!accepted) return;
        setLicenseDialogModel(null);
        showToast({ message: `Started downloading ${model.display_name}` });
        void queryClient.invalidateQueries({ queryKey });
      });
    } finally {
      setDownloadPendingModelID(null);
    }
  }

  function handleDownloadClick(model: CatalogModel) {
    downloadAction.clearError();
    if (model.requires_license_acceptance) {
      setLicenseDialogModel(model);
      return;
    }
    void startModelDownload(model, false);
  }

  async function handleCancelDownload(jobID: string) {
    if (cancellingJobID) return;
    setCancellingJobID(jobID);
    downloadAction.clearError();
    try {
      await downloadAction.run(async () => {
        requireData(await apiClient.POST(jobCancelPath, { params: { path: { id: jobID } } }));
        showToast({ message: 'Cancelling model download…' });
        void queryClient.invalidateQueries({ queryKey });
      });
    } finally {
      setCancellingJobID(null);
    }
  }

  function handleRemoveModelConfirm() {
    if (!removeDialogModel) return;
    const target = removeDialogModel;
    // Close the native top-layer <dialog> before step-up so StepUpPrompt is never occluded/inert.
    setRemoveDialogModel(null);
    removeAction.clearError();
    void removeAction.run(async () => {
      let deleted = false;
      await stepUp(async () => {
        checkResponse(await apiClient.DELETE(modelDeletePath, { params: { path: { filename: target.filename } } }));
        deleted = true;
      });
      if (!deleted) return;
      if (draft.modelFile === target.filename) {
        setDraft((prev) => ({ ...prev, modelFile: '' }));
      }
      showToast({ message: `Removed ${target.filename}` });
      await queryClient.invalidateQueries({ queryKey });
    });
  }

  async function handleRebuildIndex() {
    if (reindexing) return;
    setReindexing(true);
    setReindexError(null);
    const idempotencyKey = (reindexKeyRef.current ??= newIdempotencyKey());
    try {
      requireData(
        await apiClient.POST(searchReindexPath, {
          params: { header: { 'Idempotency-Key': idempotencyKey } },
          body: { pillar: 'all' },
        }),
      );
      reindexKeyRef.current = null;
      setReindexMessage('Queued a full search index rebuild across Notes, Drive, and Mail.');
      showToast({ message: 'Search index rebuild queued' });
      void queryClient.invalidateQueries({ queryKey });
    } catch (error) {
      if (error instanceof APIError && error.status >= 400 && error.status < 500) {
        reindexKeyRef.current = null;
      }
      setReindexError(error instanceof Error ? error : new Error('Could not queue the index rebuild.'));
    } finally {
      setReindexing(false);
    }
  }

  const modeChoices: { value: AIEmbeddingsMode; title: string; description: string }[] = [
    {
      value: 'disabled',
      title: 'Off',
      description: 'Use fast keyword search (FTS5) only.',
    },
    {
      value: 'built_in',
      title: 'Built-in helper',
      description: 'Run a local GGUF embedding model via llama-server.',
    },
    {
      value: 'external',
      title: 'External endpoint',
      description: 'Send embeddings to an OpenAI-compatible API.',
    },
  ];

  return (
    <div className="admin-ai" data-testid="admin-ai">
      <section className="admin-ai-card" aria-labelledby="ai-embeddings-title" data-testid="admin-ai-embeddings">
        <header className="admin-ai-card-header">
          <div className="admin-ai-card-heading">
            <h2 id="ai-embeddings-title">Semantic Search (Embeddings)</h2>
            <p>
              Improve search across Notes, Drive, and Email with semantic embeddings alongside keyword search.
            </p>
          </div>
        </header>

        <AISemanticSearchStatus
          status={resource.status}
          settings={resource.settings}
          showBareMetalNotice={draft.mode !== 'built_in'}
          reindexing={reindexing}
          reindexError={reindexError}
          reindexMessage={reindexMessage}
          onRebuildIndex={() => void handleRebuildIndex()}
          onDeleteStoredVectors={() => {
            saveAction.clearError();
            setTurnOffModal({ alreadyOff: true });
          }}
        />

        <form
          className="admin-ai-form"
          aria-labelledby="ai-embeddings-title"
          onSubmit={handleFormSubmit}
          data-testid="ai-embeddings-form"
        >
          <fieldset className="admin-ai-fieldset" data-testid="ai-mode-selector">
            <legend>
              Embeddings mode {modeManaged && <LockBadge />}
            </legend>
            <div className="admin-ai-mode-grid">
              {modeChoices.map((choice) => {
                const disabled = isModeOptionLocked(resource.settings, choice.value);
                const id = `ai-mode-${choice.value}`;
                return (
                  <label key={choice.value} className="admin-ai-mode-option" htmlFor={id}>
                    <input
                      id={id}
                      type="radio"
                      name="ai_mode"
                      value={choice.value}
                      checked={draft.mode === choice.value}
                      disabled={disabled}
                      onChange={() => {
                        saveAction.clearError();
                        setTestResult(null);
                        setDraft((prev) => ({ ...prev, mode: choice.value }));
                      }}
                    />
                    <span className="admin-ai-mode-copy">
                      <strong>{choice.title}</strong>
                      <small>{choice.description}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {draft.mode === 'built_in' && (
            <AIBuiltInPanel
              settings={resource.settings}
              status={resource.status}
              catalog={catalog}
              installedModels={installedModels}
              draft={draft}
              downloadPendingModelID={downloadPendingModelID}
              cancellingJobID={cancellingJobID}
              downloadError={downloadAction.error}
              removeError={removeAction.error}
              onSelectModelFile={(filename) => setDraft((prev) => ({ ...prev, modelFile: filename }))}
              onThreadsChange={(threads) => setDraft((prev) => ({ ...prev, threads }))}
              onDownloadModel={handleDownloadClick}
              onCancelDownload={(jobID) => void handleCancelDownload(jobID)}
              onRequestRemoveModel={(item) => {
                removeAction.clearError();
                setRemoveDialogModel(item);
              }}
            />
          )}

          {draft.mode === 'external' && (
            <AIExternalPanel
              settings={resource.settings}
              draft={draft}
              testResult={testResult}
              testPending={testAction.pending}
              testError={testAction.error}
              onChange={(patch) => {
                if (patch.url !== undefined || patch.model !== undefined || patch.apiKey !== undefined || patch.clearApiKey !== undefined) {
                  setTestResult(null);
                }
                setDraft((prev) => ({ ...prev, ...patch }));
              }}
              onTestConnection={handleTestConnection}
            />
          )}

          <ActionError error={saveAction.error} />

          <div className="admin-ai-form-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={saveAction.pending || !dirty}
              aria-busy={saveAction.pending || undefined}
              data-testid="ai-save-btn"
            >
              {saveAction.pending ? 'Saving…' : 'Save changes'}
            </button>
            {dirty && (
              <button
                type="button"
                className="secondary-button"
                disabled={saveAction.pending}
                onClick={() => {
                  saveAction.clearError();
                  setTestResult(null);
                  setDraft(createDraftFromSettings(resource.settings, installedModels));
                }}
              >
                Reset
              </button>
            )}
          </div>
        </form>
      </section>

      <AdminAIMCPCard userID={userID} />

      {licenseDialogModel && (
        <GemmaLicenseDialog
          model={licenseDialogModel}
          onConfirm={() => {
            const target = licenseDialogModel;
            setLicenseDialogModel(null);
            void startModelDownload(target, true);
          }}
          close={() => {
            downloadAction.clearError();
            setLicenseDialogModel(null);
          }}
        />
      )}

      {removeDialogModel && (
        <RemoveModelConfirmDialog
          model={removeDialogModel}
          onConfirm={handleRemoveModelConfirm}
          close={() => {
            removeAction.clearError();
            setRemoveDialogModel(null);
          }}
        />
      )}

      {confirmModelSwitch && (
        <ModelSwitchConfirmDialog
          currentModel={resource.status.active_index?.model || resource.settings.effective_model}
          targetModel={effectiveModelForDraft(draft, resource.settings)}
          targetMode={draft.mode}
          eligibleItems={resource.status.eligible_items}
          onConfirm={() => {
            const patch = buildEmbeddingsPatch(resource, draft, { confirmModelSwitch: true });
            setConfirmModelSwitch(false);
            void saveAction.run(() => commitPatch(patch, 'Switched embedding model; re-indexing in the background'));
          }}
          close={() => {
            saveAction.clearError();
            setConfirmModelSwitch(false);
          }}
        />
      )}

      {turnOffModal && (
        <TurnOffConfirmDialog
          totalVectorBytes={resource.status.total_vector_bytes}
          totalChunkCount={resource.status.total_chunk_count}
          alreadyOff={turnOffModal.alreadyOff}
          onConfirm={(clearVectors) => {
            const patch = buildEmbeddingsPatch(resource, { ...draft, mode: 'disabled' }, { clearVectors });
            setTurnOffModal(null);
            void saveAction.run(() =>
              commitPatch(
                patch,
                clearVectors
                  ? 'Semantic search turned off and stored vectors deleted'
                  : 'Semantic search turned off',
              ),
            );
          }}
          close={() => {
            saveAction.clearError();
            setTurnOffModal(null);
          }}
        />
      )}
    </div>
  );
}
