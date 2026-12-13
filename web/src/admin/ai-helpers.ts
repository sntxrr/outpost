import type { components } from '../api/schema';
import type { AdminAIStatusEvent } from './events';

export type AIEmbeddingsResource = components['schemas']['AIEmbeddingsResource'];
export type AIEmbeddingsSettingsView = components['schemas']['AIEmbeddingsSettingsView'];
export type AIEmbeddingsPatch = components['schemas']['AIEmbeddingsPatch'];
export type AIEmbeddingsTestRequest = components['schemas']['AIEmbeddingsTestRequest'];
export type AIEmbeddingsTestResult = components['schemas']['AIEmbeddingsTestResult'];
export type AIEmbeddingsMode = AIEmbeddingsSettingsView['mode'];
export type AIEmbeddingsFieldName = keyof AIEmbeddingsSettingsView['sources'];
export type CatalogModel = components['schemas']['CatalogModel'];
export type InstalledModel = components['schemas']['InstalledModel'];
export type StatusSnapshot = components['schemas']['StatusSnapshot'];
export type DownloadStatus = components['schemas']['DownloadStatus'];
export type BackfillStatus = components['schemas']['BackfillStatus'];
export type IndexStats = components['schemas']['IndexStats'];

export const BARE_METAL_INSTALL_DOCS_URL =
  'https://github.com/tumbleweedlabs/outpost/blob/main/docs/install.md#local-ai-helper-llama-server-on-bare-metal';

export const LOCK_TEXT = 'Managed by config';

export interface AIEmbeddingsDraft {
  mode: AIEmbeddingsMode;
  modelFile: string;
  threads: number;
  url: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
}

export function createDraftFromSettings(
  settings: AIEmbeddingsSettingsView,
  installedModels: InstalledModel[],
): AIEmbeddingsDraft {
  const defaultModelFile = settings.model_file || installedModels[0]?.filename || '';
  return {
    mode: settings.mode,
    modelFile: defaultModelFile,
    threads: settings.threads,
    url: settings.url,
    model: settings.mode === 'external' || isFieldLocked(settings, 'model') ? settings.model : '',
    apiKey: '',
    clearApiKey: false,
  };
}

export function isFieldLocked(settings: AIEmbeddingsSettingsView, field: AIEmbeddingsFieldName): boolean {
  return Boolean(settings.sources[field]?.locked || settings.managed_fields?.includes(field));
}

/**
 * Reports whether the API key input cannot be saved from the Admin UI — either
 * because `api_key` itself is set by env/`outpost.toml`, or because `url` is
 * set by env/`outpost.toml` (the backend refuses storing a DB API key against
 * a config-managed URL).
 */
export function isAPIKeyManaged(settings: AIEmbeddingsSettingsView): boolean {
  return isFieldLocked(settings, 'api_key') || (isFieldLocked(settings, 'url') && settings.url !== '');
}

/**
 * Reports whether switching to `targetMode` is blocked by an environment variable
 * or `outpost.toml` override on `url` or `model_file`.
 */
export function isModeOptionLocked(settings: AIEmbeddingsSettingsView, targetMode: AIEmbeddingsMode): boolean {
  const urlLocked = isFieldLocked(settings, 'url');
  const modelFileLocked = isFieldLocked(settings, 'model_file');

  switch (targetMode) {
    case 'disabled':
      return (urlLocked && settings.url !== '') || (modelFileLocked && settings.model_file !== '');
    case 'built_in':
      return (urlLocked && settings.url !== '') || (modelFileLocked && settings.model_file === '');
    case 'external':
      return (modelFileLocked && settings.model_file !== '') || (urlLocked && settings.url === '');
  }
}

export function isModeSelectorManaged(settings: AIEmbeddingsSettingsView): boolean {
  return (
    isModeOptionLocked(settings, 'disabled') ||
    isModeOptionLocked(settings, 'built_in') ||
    isModeOptionLocked(settings, 'external')
  );
}

/** Matches `internal/aihelper.DefaultThreads`: roughly half of host CPU cores, minimum 1. */
export function defaultAutoThreads(hostCores: number): number {
  if (!Number.isFinite(hostCores) || hostCores < 2) return 1;
  return Math.floor(hostCores / 2);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const precision = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${units[idx]}`;
}

export function formatReclaimableMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return '<0.1 MB';
  if (mb < 10) return `~${mb.toFixed(1)} MB`;
  return `~${Math.round(mb)} MB`;
}

export function estimateBackfillDuration(totalItems: number, mode: AIEmbeddingsMode): string {
  if (!Number.isFinite(totalItems) || totalItems <= 0) {
    return 'a few seconds';
  }
  // Conservative throughput estimates: ~6 items/sec on local CPU helper, ~35 items/sec on external API.
  const ratePerSec = mode === 'external' ? 35 : 6;
  const seconds = Math.ceil(totalItems / ratePerSec);
  if (seconds < 45) return 'under a minute';
  const minutes = Math.ceil(seconds / 60);
  if (minutes === 1) return 'about 1 minute';
  if (minutes < 60) return `about ${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (remMin < 10) return hours === 1 ? 'about 1 hour' : `about ${hours} hours`;
  return `about ${hours}h ${remMin}m`;
}

function isPrivateOrLocalIPv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

function isPrivateOrLocalIPv6(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true;
  }
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    return isPrivateOrLocalIPv4(mapped);
  }
  return false;
}

/**
 * Returns the hostname when `rawURL` targets a public remote host (outside
 * loopback, RFC 1918/ULA/link-local IPs, `.local`/`.internal`, and single-label
 * Docker/LAN hostnames), or `null` otherwise.
 */
export function detectPublicRemoteHost(rawURL: string): string | null {
  const trimmed = rawURL.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!rawHost) return null;

  if (
    rawHost === 'localhost' ||
    rawHost.endsWith('.localhost') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.internal') ||
    rawHost.endsWith('.lan') ||
    rawHost.endsWith('.home.arpa') ||
    rawHost.endsWith('.localdomain')
  ) {
    return null;
  }
  if (rawHost.includes(':')) {
    return isPrivateOrLocalIPv6(rawHost) ? null : rawHost;
  }
  if (isPrivateOrLocalIPv4(rawHost)) {
    return null;
  }
  // Single-label hostnames (such as Docker Compose services `ollama` or `llama-server`) stay local.
  if (!rawHost.includes('.')) {
    return null;
  }
  return rawHost;
}

/**
 * Resolves which public remote hostname (if any) to display in the privacy
 * notice. Once the server has probed the current URL, its authoritative
 * `remote_public_host` classification overrides the client-side hostname guess
 * (for example, split-horizon LAN hostnames that resolve to private IPs).
 */
export function resolvePublicRemoteHost(
  rawURL: string,
  testResult: AIEmbeddingsTestResult | null,
): string | null {
  if (testResult) {
    if (!testResult.remote_public_host) return null;
    return testResult.host || detectPublicRemoteHost(rawURL);
  }
  return detectPublicRemoteHost(rawURL);
}

export function modelStem(modelFile: string): string {
  const normalized = modelFile.trim().replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  if (base.toLowerCase().endsWith('.gguf')) {
    return base.slice(0, -'.gguf'.length);
  }
  return base;
}

export function effectiveModelForDraft(draft: AIEmbeddingsDraft, settings: AIEmbeddingsSettingsView): string {
  if (draft.mode === 'disabled') return '';
  if (draft.mode === 'external') {
    return isFieldLocked(settings, 'model') ? settings.model.trim() : draft.model.trim();
  }
  // Matches backend EffectiveModel() + buildAIEmbeddingsChanges: built-in mode
  // preserves settings.model when staying in built_in or when locked; switching
  // external -> built_in clears unlocked model so it derives from model_file.
  if ((settings.mode === 'built_in' || isFieldLocked(settings, 'model')) && settings.model.trim()) {
    return settings.model.trim();
  }
  return modelStem(draft.modelFile);
}

export function hasStoredVectors(status: StatusSnapshot): boolean {
  return (
    status.total_chunk_count > 0 ||
    status.total_vector_bytes > 0 ||
    Boolean(status.active_index) ||
    Boolean(status.building_index)
  );
}

export function needsModelSwitchConfirmation(resource: AIEmbeddingsResource, draft: AIEmbeddingsDraft): boolean {
  const active = resource.status.active_index;
  if (!active) return false;
  if (draft.mode === 'disabled') return false;
  // Matches backend RequiresModelSwitchConfirmation: re-enabling from disabled
  // with the same model reuses the existing active index without re-embedding.
  if (resource.settings.mode !== 'disabled' && draft.mode !== resource.settings.mode) return true;
  const targetModel = effectiveModelForDraft(draft, resource.settings);
  return Boolean(targetModel && targetModel !== active.model);
}

export function needsTurnOffConfirmation(resource: AIEmbeddingsResource, draft: AIEmbeddingsDraft): boolean {
  return draft.mode === 'disabled' && resource.settings.mode !== 'disabled' && hasStoredVectors(resource.status);
}

export function isURLChangedWithSavedDBKey(settings: AIEmbeddingsSettingsView, draft: AIEmbeddingsDraft): boolean {
  if (draft.mode !== 'external') return false;
  if (!settings.api_key_set || settings.sources.api_key.source !== 'db') return false;
  const nextURL = draft.url.trim().replace(/\/+$/, '');
  const savedURL = settings.url.trim().replace(/\/+$/, '');
  if (!nextURL || nextURL === savedURL) return false;
  return draft.apiKey === '' && !draft.clearApiKey;
}

export function hasDraftChanges(settings: AIEmbeddingsSettingsView, draft: AIEmbeddingsDraft): boolean {
  if (draft.mode !== settings.mode) return true;
  if (draft.mode === 'built_in') {
    if (!isFieldLocked(settings, 'model_file') && draft.modelFile.trim() !== settings.model_file) return true;
    if (!isFieldLocked(settings, 'threads') && draft.threads !== settings.threads) return true;
    return false;
  }
  if (draft.mode === 'external') {
    if (!isFieldLocked(settings, 'url') && draft.url.trim() !== settings.url) return true;
    if (!isFieldLocked(settings, 'model') && draft.model.trim() !== settings.model) return true;
    if (!isAPIKeyManaged(settings) && (draft.apiKey !== '' || draft.clearApiKey)) return true;
    return false;
  }
  return false;
}

export function buildEmbeddingsPatch(
  resource: AIEmbeddingsResource,
  draft: AIEmbeddingsDraft,
  options: { confirmModelSwitch?: boolean; clearVectors?: boolean } = {},
): AIEmbeddingsPatch {
  const { settings } = resource;
  if (draft.mode === 'disabled') {
    return {
      mode: 'disabled',
      ...(options.clearVectors ? { clear_vectors: true } : {}),
    };
  }

  if (draft.mode === 'built_in') {
    const patch: AIEmbeddingsPatch = { mode: 'built_in' };
    if (!isFieldLocked(settings, 'model_file')) {
      patch.model_file = draft.modelFile.trim();
    }
    if (!isFieldLocked(settings, 'threads') && draft.threads !== settings.threads) {
      patch.threads = draft.threads;
    }
    if (options.confirmModelSwitch) {
      patch.confirm_model_switch = true;
    }
    return patch;
  }

  const patch: AIEmbeddingsPatch = { mode: 'external' };
  if (!isFieldLocked(settings, 'url')) {
    patch.url = draft.url.trim();
  }
  if (!isFieldLocked(settings, 'model')) {
    patch.model = draft.model.trim();
  }
  if (!isAPIKeyManaged(settings)) {
    if (draft.clearApiKey) {
      patch.clear_api_key = true;
    } else if (draft.apiKey !== '') {
      patch.api_key = draft.apiKey;
    }
  }
  if (options.confirmModelSwitch) {
    patch.confirm_model_switch = true;
  }
  return patch;
}

export function buildModelDownloadRequest(
  modelID: string,
  acceptLicense: boolean,
): components['schemas']['AIModelDownloadRequest'] {
  return {
    model_id: modelID,
    ...(acceptLicense ? { accept_license: true } : {}),
  };
}

export function buildExternalTestRequest(draft: AIEmbeddingsDraft): AIEmbeddingsTestRequest {
  const req: AIEmbeddingsTestRequest = {
    mode: 'external',
    url: draft.url.trim(),
    model: draft.model.trim(),
  };
  if (draft.clearApiKey) {
    req.clear_api_key = true;
  } else if (draft.apiKey !== '') {
    req.api_key = draft.apiKey;
  }
  return req;
}

export function isDownloadInFlight(download?: DownloadStatus | null): boolean {
  if (!download) return false;
  return download.stage === 'queued' || download.stage === 'downloading' || download.stage === 'verifying';
}

export function isBackfillInFlight(backfill?: BackfillStatus | null): boolean {
  if (!backfill) return false;
  return backfill.status === 'queued' || backfill.status === 'running';
}

export function formatModeLabel(mode: string): string {
  switch (mode) {
    case 'built_in':
      return 'Built-in';
    case 'external':
      return 'External';
    default:
      return 'Off';
  }
}

export interface RuntimeStatePresentation {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'neutral';
}

export function runtimeStatePresentation(status: StatusSnapshot): RuntimeStatePresentation {
  switch (status.state) {
    case 'running':
      return { label: 'Running', tone: 'ok' };
    case 'external':
      return { label: 'Connected (External)', tone: 'ok' };
    case 'starting':
      return { label: 'Starting', tone: 'warn' };
    case 'backoff':
      return { label: 'Restarting (backoff)', tone: 'warn' };
    case 'unhealthy':
      return { label: 'Unhealthy', tone: 'err' };
    case 'missing_binary':
      return { label: 'llama-server missing', tone: 'err' };
    case 'error':
      return { label: 'Error', tone: 'err' };
    case 'off':
    default:
      if (status.mode === 'built_in' && status.helper.state === 'stopped') {
        return { label: 'Stopped', tone: 'neutral' };
      }
      return { label: 'Off', tone: 'neutral' };
  }
}

export function helperStateLabel(status: StatusSnapshot): string {
  if (status.mode === 'built_in' && !status.helper.llama_server_found) {
    return 'Missing binary';
  }
  switch (status.helper.state) {
    case 'ready':
    case 'running':
      return 'Running';
    case 'starting':
      return 'Starting';
    case 'disabled':
    case 'stopped':
    case 'off':
    case '':
      return 'Stopped';
    case 'backoff':
      return 'Restarting';
    case 'unhealthy':
    case 'error':
    case 'failed':
      return 'Error';
    default:
      return status.helper.state;
  }
}

function runtimeStateToHelperState(mode: string, runtimeState: string, previous: string): string {
  if (mode === 'disabled') return 'disabled';
  if (mode !== 'built_in') return previous;
  switch (runtimeState) {
    case 'running':
      return 'ready';
    case 'starting':
      return 'starting';
    case 'backoff':
      return 'backoff';
    case 'unhealthy':
    case 'error':
      return 'unhealthy';
    case 'off':
    case 'missing_binary':
      return 'stopped';
    default:
      return previous;
  }
}

function indexSummaryToStats(
  summary: NonNullable<AdminAIStatusEvent['active_index']>,
  previous?: IndexStats,
): IndexStats {
  return {
    id: summary.id,
    model: summary.model,
    dimensions: summary.dimensions,
    status: summary.status,
    chunk_count: summary.chunk_count,
    item_count: summary.item_count,
    approx_vector_bytes: summary.approx_vector_bytes,
    quantization: previous?.id === summary.id ? previous.quantization : 'f32',
    similarity_floor: previous?.id === summary.id ? previous.similarity_floor : 0,
    created_at: previous?.id === summary.id ? previous.created_at : '',
    activated_at: previous?.id === summary.id ? previous.activated_at : undefined,
  };
}

/**
 * Merges a live `ai.status` SSE event into the cached `AIEmbeddingsResource`
 * without clobbering fields omitted by category-specific events (for example
 * `download` events omit index/backfill stats, and `backfill` events omit
 * download state).
 */
export function applyAIStatusEventToResource(
  resource: AIEmbeddingsResource,
  event: AdminAIStatusEvent,
): AIEmbeddingsResource {
  const prev = resource.status;
  const nextMode = event.mode ?? prev.mode;
  const nextState = event.state ?? prev.state;
  const nextHelperState = runtimeStateToHelperState(nextMode, nextState, prev.helper.state);

  const nextStatus: StatusSnapshot = {
    ...prev,
    mode: nextMode,
    enabled: nextMode !== 'disabled',
    operational: nextState === 'running' || nextState === 'external',
    model: event.model !== undefined ? event.model : prev.model,
    state: nextState,
    error: event.error ?? '',
    error_code: event.error_code ?? '',
    helper: {
      ...prev.helper,
      state: nextHelperState,
      ...(nextState === 'missing_binary' ? { llama_server_found: false } : {}),
    },
  };

  if (event.reason === 'download') {
    nextStatus.download = event.download;
  } else {
    if (event.active_index) {
      nextStatus.active_index = indexSummaryToStats(event.active_index, prev.active_index);
      nextStatus.total_chunk_count = event.active_index.chunk_count;
      nextStatus.total_vector_bytes = event.active_index.approx_vector_bytes;
    } else if (event.reason === 'reconfigure' && nextMode === 'disabled') {
      nextStatus.active_index = undefined;
    }

    if (event.building_index) {
      nextStatus.building_index = indexSummaryToStats(event.building_index, prev.building_index);
    } else if (
      event.reason === 'reconfigure' ||
      (event.reason === 'backfill' && (event.backfill?.status === 'completed' || event.backfill?.status === 'cancelled'))
    ) {
      nextStatus.building_index = undefined;
    }

    if (event.backfill !== undefined) {
      nextStatus.backfill = event.backfill;
    } else if (event.reason === 'reconfigure' && nextMode === 'disabled') {
      nextStatus.backfill = undefined;
    }
  }

  return {
    ...resource,
    status: nextStatus,
  };
}

export function shouldRefetchAfterAIStatusEvent(event: AdminAIStatusEvent): boolean {
  if (event.reason === 'reconfigure') return true;
  if (event.reason === 'download') {
    const stage = event.download?.stage;
    return stage === 'ready' || stage === 'failed' || stage === 'cancelled';
  }
  if (event.reason === 'backfill') {
    const status = event.backfill?.status;
    return status === 'completed' || status === 'cancelled';
  }
  if (event.reason === 'helper') {
    return event.state === 'running' || event.state === 'error' || event.state === 'missing_binary' || event.state === 'off';
  }
  return false;
}
