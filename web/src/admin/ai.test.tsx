import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StepUpProvider } from '../account/step-up';
import type { components } from '../api/schema';
import type { EventStreamConnect } from '../realtime/events';
import {
  AdminAI,
  AIBuiltInPanel,
  AIExternalPanel,
  AISemanticSearchStatus,
  ExternalTestResultBanner,
  GemmaLicenseDialog,
  ModelSwitchConfirmDialog,
  RemoveModelConfirmDialog,
  TurnOffConfirmDialog,
} from './ai';
import {
  applyAIStatusEventToResource,
  BARE_METAL_INSTALL_DOCS_URL,
  buildEmbeddingsPatch,
  buildExternalTestRequest,
  buildModelDownloadRequest,
  createDraftFromSettings,
  defaultAutoThreads,
  detectPublicRemoteHost,
  effectiveModelForDraft,
  estimateBackfillDuration,
  formatReclaimableMB,
  helperStateLabel,
  isFieldLocked,
  isModeOptionLocked,
  isModeSelectorManaged,
  isURLChangedWithSavedDBKey,
  needsModelSwitchConfirmation,
  needsTurnOffConfirmation,
  resolvePublicRemoteHost,
  shouldRefetchAfterAIStatusEvent,
  type AIEmbeddingsResource,
  type AIEmbeddingsTestResult,
  type CatalogModel,
} from './ai-helpers';
import { ADMIN_AI_STATUS_EVENT, subscribeAdminAIStatus, type AdminAIStatusEvent } from './events';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useLocation: () => '/admin/ai',
}));

const sampleCatalog: CatalogModel[] = [
  {
    id: 'embeddinggemma-300m-q8',
    display_name: 'EmbeddingGemma 300M',
    quantization: 'Q8_0',
    tier: 'recommended',
    tier_label: 'Recommended',
    filename: 'embeddinggemma-300M-Q8_0.gguf',
    repo: 'ggml-org/embeddinggemma-300M-GGUF',
    commit_sha: 'abc123',
    download_url: 'https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/abc123/embeddinggemma-300M-Q8_0.gguf',
    size_bytes: 333447168,
    sha256: 'deadbeef',
    dimensions: 768,
    context_tokens: 2048,
    similarity_floor: 0.3,
    license_name: 'Gemma Terms of Use',
    license_url: 'https://ai.google.dev/gemma/terms',
    prohibited_use_url: 'https://ai.google.dev/gemma/prohibited_use_policy',
    requires_license_acceptance: true,
  },
  {
    id: 'nomic-embed-text-v1.5-q8',
    display_name: 'Nomic Embed Text v1.5',
    quantization: 'Q8_0',
    tier: 'balanced',
    tier_label: 'Balanced',
    filename: 'nomic-embed-text-v1.5.Q8_0.gguf',
    repo: 'nomic-ai/nomic-embed-text-v1.5-GGUF',
    commit_sha: 'def456',
    download_url: 'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/def456/nomic-embed-text-v1.5.Q8_0.gguf',
    size_bytes: 146000000,
    sha256: 'cafebabe',
    dimensions: 768,
    context_tokens: 2048,
    similarity_floor: 0.45,
    license_name: 'Apache-2.0',
    license_url: 'https://www.apache.org/licenses/LICENSE-2.0',
    requires_license_acceptance: false,
  },
  {
    id: 'bge-small-en-v1.5-q8',
    display_name: 'BGE Small EN v1.5',
    quantization: 'Q8_0',
    tier: 'lightweight',
    tier_label: 'Lightweight',
    filename: 'bge-small-en-v1.5-q8_0.gguf',
    repo: 'CompendiumLabs/bge-small-en-v1.5-gguf',
    commit_sha: 'ghi789',
    download_url: 'https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/ghi789/bge-small-en-v1.5-q8_0.gguf',
    size_bytes: 36500000,
    sha256: '123456',
    dimensions: 384,
    context_tokens: 512,
    similarity_floor: 0.55,
    license_name: 'MIT',
    license_url: 'https://opensource.org/license/mit',
    requires_license_acceptance: false,
  },
  {
    id: 'all-minilm-l6-v2-q8',
    display_name: 'all-MiniLM-L6-v2',
    quantization: 'Q8_0',
    tier: 'ultra_light',
    tier_label: 'Ultra-light',
    filename: 'all-MiniLM-L6-v2-Q8_0.gguf',
    repo: 'leliuga/all-MiniLM-L6-v2-GGUF',
    commit_sha: 'jkl012',
    download_url: 'https://huggingface.co/leliuga/all-MiniLM-L6-v2-GGUF/resolve/jkl012/all-MiniLM-L6-v2-Q8_0.gguf',
    size_bytes: 24500000,
    sha256: 'abcdef',
    dimensions: 384,
    context_tokens: 512,
    similarity_floor: 0.28,
    license_name: 'Apache-2.0',
    license_url: 'https://www.apache.org/licenses/LICENSE-2.0',
    requires_license_acceptance: false,
  },
];

function makeResource(overrides: Partial<AIEmbeddingsResource> = {}): AIEmbeddingsResource {
  const base: AIEmbeddingsResource = {
    settings: {
      mode: 'disabled',
      url: '',
      model_file: '',
      model: '',
      effective_model: '',
      threads: 0,
      api_key_set: false,
      managed_fields: [],
      sources: {
        url: { source: 'default', locked: false },
        model_file: { source: 'default', locked: false },
        model: { source: 'default', locked: false },
        api_key: { source: 'default', locked: false },
        threads: { source: 'default', locked: false },
      },
    },
    status: {
      mode: 'disabled',
      enabled: false,
      operational: false,
      state: 'off',
      total_chunk_count: 0,
      total_vector_bytes: 0,
      pending_dirty_count: 0,
      helper: {
        llama_server_found: true,
        prlimit_required: false,
        prlimit_found: true,
        host_cores: 8,
        configured_threads: 0,
        effective_threads: 4,
        state: 'stopped',
        restarts: 0,
      },
      eligible_items: {
        notes: 120,
        drive: 45,
        mail: 310,
        total: 475,
      },
    },
    catalog: sampleCatalog,
    installed_models: [],
  };
  return {
    ...base,
    ...overrides,
    settings: {
      ...base.settings,
      ...overrides.settings,
      sources: {
        ...base.settings.sources,
        ...overrides.settings?.sources,
      },
    },
    status: {
      ...base.status,
      ...overrides.status,
      helper: {
        ...base.status.helper,
        ...overrides.status?.helper,
      },
      eligible_items: {
        ...base.status.eligible_items,
        ...overrides.status?.eligible_items,
      },
    },
  };
}

function renderAdminAI(resource: AIEmbeddingsResource): string {
  const client = new QueryClient();
  client.setQueryData(['admin', 'ai', 'embeddings', 'admin-1'], resource);
  const adminUser = {
    id: 'admin-1',
    email: 'admin@example.test',
    is_admin: true,
    totp_enabled: false,
  } as components['schemas']['UserProfileResponse'];
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={adminUser}>
        <AdminAI userID="admin-1" />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('AdminAI form states (Off / Built-in / External)', () => {
  it('renders Off mode with Semantic Search card, live status, and mode selector', () => {
    const html = renderAdminAI(makeResource());
    expect(html).toContain('data-testid="admin-ai"');
    expect(html).toContain('Semantic Search (Embeddings)');
    expect(html).toContain('Mode: Off');
    expect(html).toContain('Rebuild index');
    expect(html).toContain('data-testid="ai-mode-selector"');
    expect(html).toContain('Built-in helper');
    expect(html).toContain('External endpoint');
    expect(html).not.toContain('data-testid="ai-builtin-panel"');
    expect(html).not.toContain('data-testid="ai-external-panel"');
  });

  it('renders Built-in mode with curated 4-model catalog, local GGUF list, CPU threads selector, and bare-metal notice', () => {
    const resource = makeResource({
      settings: {
        mode: 'built_in',
        url: '',
        model_file: 'nomic-embed-text-v1.5.Q8_0.gguf',
        model: '',
        effective_model: 'nomic-embed-text-v1.5.Q8_0',
        threads: 0,
        api_key_set: false,
        managed_fields: [],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'db', locked: false },
          model: { source: 'default', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'built_in',
        enabled: true,
        operational: false,
        state: 'missing_binary',
        model: 'nomic-embed-text-v1.5.Q8_0',
        total_chunk_count: 1420,
        total_vector_bytes: 8_400_000,
        pending_dirty_count: 3,
        active_index: {
          id: 1,
          model: 'nomic-embed-text-v1.5.Q8_0',
          dimensions: 768,
          quantization: 'f32',
          similarity_floor: 0.45,
          status: 'active',
          chunk_count: 1420,
          item_count: 300,
          approx_vector_bytes: 8_400_000,
        },
        helper: {
          llama_server_found: false,
          prlimit_required: true,
          prlimit_found: false,
          host_cores: 8,
          configured_threads: 0,
          effective_threads: 4,
          state: 'stopped',
          restarts: 0,
        },
        eligible_items: { notes: 120, drive: 45, mail: 310, total: 475 },
      },
      installed_models: [
        {
          filename: 'nomic-embed-text-v1.5.Q8_0.gguf',
          size_bytes: 146000000,
          active: true,
          catalog_model_id: 'nomic-embed-text-v1.5-q8',
        },
        {
          filename: 'custom-embed.gguf',
          size_bytes: 42000000,
          active: false,
        },
      ],
    });

    const html = renderAdminAI(resource);
    expect(html).toContain('data-testid="ai-builtin-panel"');
    expect(html).toContain('EmbeddingGemma 300M');
    expect(html).toContain('Nomic Embed Text v1.5');
    expect(html).toContain('BGE Small EN v1.5');
    expect(html).toContain('all-MiniLM-L6-v2');
    expect(html).toContain('data-testid="ai-catalog-active-nomic-embed-text-v1.5-q8"');
    expect(html).toContain('custom-embed.gguf');
    expect(html).toContain('Auto (4 of 8 cores)');
    expect(html).toContain('8 threads');
    expect(html).toContain('Lower values keep small servers responsive');
    expect(html).toContain('data-testid="ai-bare-metal-notice"');
    expect(html).toContain(BARE_METAL_INSTALL_DOCS_URL);
    // Notice appears once (inside Built-in panel, not duplicated in Status card).
    expect(html.match(/data-testid="ai-bare-metal-notice"/g)).toHaveLength(1);

    // Active file's Remove button is disabled; unused custom file's Remove button is enabled.
    const activeRemove = html.match(/<button[^>]*data-testid="ai-remove-nomic-embed-text-v1\.5\.Q8_0\.gguf"[^>]*>/);
    const unusedRemove = html.match(/<button[^>]*data-testid="ai-remove-custom-embed\.gguf"[^>]*>/);
    expect(activeRemove?.[0]).toContain('disabled=""');
    expect(unusedRemove?.[0]).not.toContain('disabled=""');
  });

  it('renders External mode with Saved key placeholder, Clear key toggle, and Test connection', () => {
    const resource = makeResource({
      settings: {
        mode: 'external',
        url: 'http://127.0.0.1:11434/v1',
        model_file: '',
        model: 'nomic-embed-text',
        effective_model: 'nomic-embed-text',
        threads: 0,
        api_key_set: true,
        managed_fields: [],
        sources: {
          url: { source: 'db', locked: false },
          model_file: { source: 'default', locked: false },
          model: { source: 'db', locked: false },
          api_key: { source: 'db', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'external',
        enabled: true,
        operational: true,
        state: 'external',
        model: 'nomic-embed-text',
        total_chunk_count: 500,
        total_vector_bytes: 2_000_000,
        pending_dirty_count: 0,
        helper: {
          llama_server_found: true,
          prlimit_required: false,
          prlimit_found: true,
          host_cores: 4,
          configured_threads: 0,
          effective_threads: 2,
          state: 'stopped',
          restarts: 0,
        },
        eligible_items: { notes: 10, drive: 10, mail: 10, total: 30 },
      },
    });

    const html = renderAdminAI(resource);
    expect(html).toContain('data-testid="ai-external-panel"');
    expect(html).toContain('placeholder="Saved"');
    expect(html).toContain('data-testid="ai-clear-api-key"');
    expect(html).toContain('Clear key');
    expect(html).toContain('data-testid="ai-test-connection-btn"');
    // Localhost URL must NOT show the public remote host privacy notice.
    expect(html).not.toContain('data-testid="ai-public-host-notice"');
  });
});

describe('Managed by config locks', () => {
  it('detects locked fields and disables config-managed inputs and mode switching', () => {
    const resource = makeResource({
      settings: {
        mode: 'external',
        url: 'https://api.openai.com/v1',
        model_file: '',
        model: 'text-embedding-3-small',
        effective_model: 'text-embedding-3-small',
        threads: 2,
        api_key_set: true,
        managed_fields: ['url', 'model', 'api_key', 'threads'],
        sources: {
          url: { source: 'env', locked: true },
          model_file: { source: 'default', locked: false },
          model: { source: 'toml', locked: true },
          api_key: { source: 'env', locked: true },
          threads: { source: 'env', locked: true },
        },
      },
    });

    expect(isFieldLocked(resource.settings, 'url')).toBe(true);
    expect(isFieldLocked(resource.settings, 'model')).toBe(true);
    expect(isFieldLocked(resource.settings, 'api_key')).toBe(true);
    expect(isFieldLocked(resource.settings, 'threads')).toBe(true);
    expect(isFieldLocked(resource.settings, 'model_file')).toBe(false);

    // Non-empty locked url forces external mode, locking disabled and built_in.
    expect(isModeOptionLocked(resource.settings, 'disabled')).toBe(true);
    expect(isModeOptionLocked(resource.settings, 'built_in')).toBe(true);
    expect(isModeOptionLocked(resource.settings, 'external')).toBe(false);
    expect(isModeSelectorManaged(resource.settings)).toBe(true);

    const html = renderAdminAI(resource);
    expect(html).toContain('Managed by config');
    const urlInput = html.match(/<input[^>]*name="ai_url"[^>]*>/);
    const modelInput = html.match(/<input[^>]*name="ai_model"[^>]*>/);
    const apiKeyInput = html.match(/<input[^>]*name="ai_api_key"[^>]*>/);
    expect(urlInput?.[0]).toContain('disabled=""');
    expect(modelInput?.[0]).toContain('disabled=""');
    expect(apiKeyInput?.[0]).toContain('disabled=""');
    // Locked API key must not offer Clear key toggle.
    expect(html).not.toContain('data-testid="ai-clear-api-key"');

    // Patch builder never includes locked fields.
    const draft = createDraftFromSettings(resource.settings, []);
    const patch = buildEmbeddingsPatch(resource, { ...draft, url: 'https://other.example/v1', model: 'other' });
    expect(patch).toEqual({ mode: 'external' });
  });

  it('locks the API key input whenever url is config-managed even if api_key itself is unset', () => {
    const resource = makeResource({
      settings: {
        mode: 'external',
        url: 'http://127.0.0.1:11434/v1',
        model_file: '',
        model: 'nomic-embed-text',
        effective_model: 'nomic-embed-text',
        threads: 0,
        api_key_set: false,
        managed_fields: ['url'],
        sources: {
          url: { source: 'env', locked: true },
          model_file: { source: 'default', locked: false },
          model: { source: 'db', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
    });

    const html = renderAdminAI(resource);
    const apiKeyInput = html.match(/<input[^>]*name="ai_api_key"[^>]*>/);
    expect(apiKeyInput?.[0]).toContain('disabled=""');
    expect(html).toContain('OUTPOST_AI_EMBEDDINGS_API_KEY');
    const draft = createDraftFromSettings(resource.settings, []);
    expect(buildEmbeddingsPatch(resource, { ...draft, apiKey: 'should-not-be-sent' })).toEqual({
      mode: 'external',
      model: 'nomic-embed-text',
    });
  });

  it('preserves a config-locked model when switching from disabled to external', () => {
    const resource = makeResource({
      settings: {
        mode: 'disabled',
        url: '',
        model_file: '',
        model: 'text-embedding-3-large',
        effective_model: 'text-embedding-3-large',
        threads: 0,
        api_key_set: false,
        managed_fields: ['model'],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'default', locked: false },
          model: { source: 'env', locked: true },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
    });

    const draft = createDraftFromSettings(resource.settings, []);
    expect(draft.model).toBe('text-embedding-3-large');
    expect(effectiveModelForDraft({ ...draft, mode: 'external', url: 'https://api.openai.com/v1' }, resource.settings)).toBe(
      'text-embedding-3-large',
    );
  });
});

describe('Gemma license dialog gate', () => {
  it('renders native <dialog> with Gemma terms links, unchecked checkbox, disabled confirm button, and builds accept_license payload', () => {
    const gemma = sampleCatalog[0]!;
    const html = renderToStaticMarkup(
      <GemmaLicenseDialog model={gemma} onConfirm={() => {}} close={() => {}} />,
    );

    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="ai-license-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).toContain('https://ai.google.dev/gemma/terms');
    expect(html).toContain('https://ai.google.dev/gemma/prohibited_use_policy');
    expect(html).toContain('Gemma Terms of Use');
    expect(html).toContain('Gemma Prohibited Use Policy');

    const checkbox = html.match(/<input[^>]*data-testid="ai-license-checkbox"[^>]*>/);
    expect(checkbox?.[0]).not.toContain('checked=""');

    const confirmBtn = html.match(/<button[^>]*data-testid="ai-license-confirm"[^>]*>/);
    expect(confirmBtn?.[0]).toContain('disabled=""');

    expect(buildModelDownloadRequest(gemma.id, true)).toEqual({
      model_id: 'embeddinggemma-300m-q8',
      accept_license: true,
    });
    expect(buildModelDownloadRequest('bge-small-en-v1.5-q8', false)).toEqual({
      model_id: 'bge-small-en-v1.5-q8',
    });
  });
});

describe('Model-switch confirmation dialog & logic', () => {
  it('requires confirmation when switching models or modes with an active index and skips it when re-enabling the same model from disabled', () => {
    const resource = makeResource({
      settings: {
        mode: 'built_in',
        url: '',
        model_file: 'embeddinggemma-300M-Q8_0.gguf',
        model: '',
        effective_model: 'embeddinggemma-300M-Q8_0',
        threads: 0,
        api_key_set: false,
        managed_fields: [],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'db', locked: false },
          model: { source: 'default', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'built_in',
        enabled: true,
        operational: true,
        state: 'running',
        model: 'embeddinggemma-300M-Q8_0',
        total_chunk_count: 1000,
        total_vector_bytes: 5_000_000,
        pending_dirty_count: 0,
        active_index: {
          id: 1,
          model: 'embeddinggemma-300M-Q8_0',
          dimensions: 768,
          quantization: 'f32',
          similarity_floor: 0.3,
          status: 'active',
          chunk_count: 1000,
          item_count: 475,
          approx_vector_bytes: 5_000_000,
        },
        helper: {
          llama_server_found: true,
          prlimit_required: false,
          prlimit_found: true,
          host_cores: 8,
          configured_threads: 0,
          effective_threads: 4,
          state: 'ready',
          restarts: 0,
        },
        eligible_items: { notes: 120, drive: 45, mail: 310, total: 475 },
      },
    });

    expect(helperStateLabel(resource.status)).toBe('Running');
    expect(helperStateLabel({ ...resource.status, helper: { ...resource.status.helper, state: 'disabled' } })).toBe('Stopped');

    const sameModelNewThreads = { ...createDraftFromSettings(resource.settings, []), threads: 2 };
    expect(needsModelSwitchConfirmation(resource, sameModelNewThreads)).toBe(false);

    // Re-enabling from disabled with the same active model reuses the existing index without confirmation.
    const disabledWithExistingIndex = makeResource({
      settings: { ...resource.settings, mode: 'disabled', model_file: '' },
      status: { ...resource.status, mode: 'disabled', enabled: false, state: 'off' },
    });
    expect(
      needsModelSwitchConfirmation(disabledWithExistingIndex, {
        ...createDraftFromSettings(disabledWithExistingIndex.settings, []),
        mode: 'built_in',
        modelFile: 'embeddinggemma-300M-Q8_0.gguf',
      }),
    ).toBe(false);
    // Re-enabling from disabled with a different model DOES require confirmation.
    expect(
      needsModelSwitchConfirmation(disabledWithExistingIndex, {
        ...createDraftFromSettings(disabledWithExistingIndex.settings, []),
        mode: 'built_in',
        modelFile: 'bge-small-en-v1.5-q8_0.gguf',
      }),
    ).toBe(true);

    const switchedBuiltIn = { ...createDraftFromSettings(resource.settings, []), modelFile: 'bge-small-en-v1.5-q8_0.gguf' };
    expect(needsModelSwitchConfirmation(resource, switchedBuiltIn)).toBe(true);
    expect(buildEmbeddingsPatch(resource, switchedBuiltIn, { confirmModelSwitch: true })).toEqual({
      mode: 'built_in',
      model_file: 'bge-small-en-v1.5-q8_0.gguf',
      confirm_model_switch: true,
    });

    const switchedExternal = {
      ...createDraftFromSettings(resource.settings, []),
      mode: 'external' as const,
      url: 'http://127.0.0.1:11434/v1',
      model: 'embeddinggemma-300M-Q8_0',
    };
    expect(needsModelSwitchConfirmation(resource, switchedExternal)).toBe(true);

    const html = renderToStaticMarkup(
      <ModelSwitchConfirmDialog
        currentModel="embeddinggemma-300M-Q8_0"
        targetModel="bge-small-en-v1.5-q8_0"
        targetMode="built_in"
        eligibleItems={{ notes: 120, drive: 45, mail: 310, total: 475 }}
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="ai-model-switch-dialog"');
    expect(html).toContain('475 total');
    expect(html).toContain('Keyword search (FTS5) continues working');
    expect(html).toContain(estimateBackfillDuration(475, 'built_in'));
  });
});

describe('Turn-off confirmation dialog & vector cleanup checkbox', () => {
  it('triggers when turning off with stored vectors, keeps checkbox unchecked by default, and sends clear_vectors only when checked', () => {
    const withVectors = makeResource({
      settings: {
        mode: 'built_in',
        url: '',
        model_file: 'bge-small-en-v1.5-q8_0.gguf',
        model: '',
        effective_model: 'bge-small-en-v1.5-q8_0',
        threads: 0,
        api_key_set: false,
        managed_fields: [],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'db', locked: false },
          model: { source: 'default', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'built_in',
        enabled: true,
        operational: true,
        state: 'running',
        total_chunk_count: 850,
        total_vector_bytes: 15_728_640, // 15 MB
        pending_dirty_count: 0,
        helper: {
          llama_server_found: true,
          prlimit_required: false,
          prlimit_found: true,
          host_cores: 4,
          configured_threads: 0,
          effective_threads: 2,
          state: 'ready',
          restarts: 0,
        },
        eligible_items: { notes: 50, drive: 10, mail: 20, total: 80 },
      },
    });

    const offDraft = { ...createDraftFromSettings(withVectors.settings, []), mode: 'disabled' as const };
    expect(needsTurnOffConfirmation(withVectors, offDraft)).toBe(true);

    // Unchecked leaves clear_vectors omitted; checked sends clear_vectors: true.
    expect(buildEmbeddingsPatch(withVectors, offDraft, { clearVectors: false })).toEqual({ mode: 'disabled' });
    expect(buildEmbeddingsPatch(withVectors, offDraft, { clearVectors: true })).toEqual({
      mode: 'disabled',
      clear_vectors: true,
    });

    // No stored vectors -> no turn-off vector dialog needed.
    const withoutVectors = makeResource({
      settings: withVectors.settings,
      status: { ...withVectors.status, total_chunk_count: 0, total_vector_bytes: 0, active_index: undefined },
    });
    expect(needsTurnOffConfirmation(withoutVectors, offDraft)).toBe(false);

    const html = renderToStaticMarkup(
      <TurnOffConfirmDialog
        totalVectorBytes={15_728_640}
        totalChunkCount={850}
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="ai-turn-off-dialog"');
    expect(html).toContain(
      `Also delete stored semantic search vectors (reclaims ${formatReclaimableMB(15_728_640)} from database and backups)`,
    );
    const checkbox = html.match(/<input[^>]*data-testid="ai-clear-vectors-checkbox"[^>]*>/);
    expect(checkbox?.[0]).not.toContain('checked=""');
  });

  it('renders native <dialog> confirmation for removing a local .gguf model', () => {
    const html = renderToStaticMarkup(
      <RemoveModelConfirmDialog
        model={{ filename: 'custom-embed.gguf', size_bytes: 42_000_000, active: false }}
        onConfirm={() => {}}
        close={() => {}}
      />,
    );
    expect(html).toContain('<dialog class="admin-ai-dialog"');
    expect(html).toContain('data-testid="ai-remove-model-dialog"');
    expect(html).toContain('custom-embed.gguf');
  });
});

describe('External connection test outcomes & public-host privacy notice', () => {
  it('classifies public remote hosts vs loopback, private IPs, and Docker/LAN service names', () => {
    expect(detectPublicRemoteHost('https://api.openai.com/v1')).toBe('api.openai.com');
    expect(detectPublicRemoteHost('https://openrouter.ai/api/v1')).toBe('openrouter.ai');
    expect(detectPublicRemoteHost('http://127.0.0.1:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://localhost:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://[::1]:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://192.168.1.50:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://10.0.0.15:8080/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://172.18.0.4:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://ollama:11434/v1')).toBeNull();
    expect(detectPublicRemoteHost('http://host.docker.internal:11434/v1')).toBeNull();
  });

  it('renders inline latency and dimensions on test success', () => {
    const okResult: AIEmbeddingsTestResult = {
      ok: true,
      mode: 'external',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      latency_ms: 84,
      remote_public_host: true,
      host: 'api.openai.com',
      private_origin_blocked: false,
    };
    const html = renderToStaticMarkup(<ExternalTestResultBanner result={okResult} />);
    expect(html).toContain('Connection succeeded in');
    expect(html).toContain('84 ms');
    expect(html).toContain('1536');
    expect(html).toContain('dimensions');
  });

  it('renders direct link to /admin/connected-accounts when private_origin_blocked is true', () => {
    const blockedResult: AIEmbeddingsTestResult = {
      ok: false,
      mode: 'external',
      model: 'nomic-embed-text',
      latency_ms: 12,
      remote_public_host: false,
      host: '192.168.1.50',
      private_origin: 'http://192.168.1.50:11434',
      private_origin_blocked: true,
      error_code: 'private_origin_blocked',
      error: 'This private or Docker origin (http://192.168.1.50:11434) is blocked by the outbound policy.',
    };
    const html = renderToStaticMarkup(<ExternalTestResultBanner result={blockedResult} />);
    expect(html).toContain('data-testid="ai-private-origin-guidance"');
    expect(html).toContain('http://192.168.1.50:11434');
    expect(html).toContain('href="/admin/connected-accounts"');
    expect(html).toContain('Connected accounts');
  });

  it('shows non-alarmist public-host privacy notice for public URLs and confirmed test responses', () => {
    const resource = makeResource();
    const draft = {
      ...createDraftFromSettings(resource.settings, []),
      mode: 'external' as const,
      url: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
    };
    const html = renderToStaticMarkup(
      <AIExternalPanel
        settings={resource.settings}
        draft={draft}
        testResult={null}
        testPending={false}
        testError={null}
        onChange={() => {}}
        onTestConnection={() => {}}
      />,
    );
    expect(html).toContain('data-testid="ai-public-host-notice"');
    expect(html).toContain('role="note"');
    expect(html).toContain('Note, Drive, and Email text will be sent to');
    expect(html).toContain('api.openai.com');

    // When a server probe confirms remote_public_host=false (for example a split-horizon LAN hostname),
    // the authoritative server result overrides the client-side hostname guess.
    expect(
      resolvePublicRemoteHost('https://embed.mylan.example.com/v1', {
        ok: true,
        mode: 'external',
        model: 'nomic-embed-text',
        dimensions: 768,
        latency_ms: 14,
        remote_public_host: false,
        host: 'embed.mylan.example.com',
        private_origin_blocked: false,
      }),
    ).toBeNull();

    // Also verifies URL change with saved DB key warning and test request builder.
    const savedKeySettings = makeResource({
      settings: {
        mode: 'external',
        url: 'https://old.example.com/v1',
        model_file: '',
        model: 'old-model',
        effective_model: 'old-model',
        threads: 0,
        api_key_set: true,
        managed_fields: [],
        sources: {
          url: { source: 'db', locked: false },
          model_file: { source: 'default', locked: false },
          model: { source: 'db', locked: false },
          api_key: { source: 'db', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
    }).settings;
    expect(isURLChangedWithSavedDBKey(savedKeySettings, draft)).toBe(true);
    expect(buildExternalTestRequest({ ...draft, clearApiKey: true })).toEqual({
      mode: 'external',
      url: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      clear_api_key: true,
    });
  });
});

describe('Live ai.status SSE updates (download progress + cancel & backfill)', () => {
  it('subscribes to ai.status on Admin SSE stream, ignores unrelated events, and delivers parsed payloads', () => {
    const received: AdminAIStatusEvent[] = [];
    let reconnectedCount = 0;

    const fakeConnect: EventStreamConnect = async (conn) => {
      conn.onOpen();
      conn.onEvent({ event: 'log.entry', data: '{"seq":1}', id: '1' });
      conn.onEvent({
        event: ADMIN_AI_STATUS_EVENT,
        data: JSON.stringify({
          reason: 'download',
          mode: 'built_in',
          state: 'off',
          download: {
            job_id: 'job_dl_1',
            model_id: 'nomic-embed-text-v1.5-q8',
            stage: 'downloading',
            bytes_downloaded: 73_000_000,
            total_bytes: 146_000_000,
          },
          updated_at: '2026-12-13T12:00:00Z',
        }),
      });
      conn.onEvent({ event: ADMIN_AI_STATUS_EVENT, data: 'not-valid-json' });
      // Keep stream open until stop() aborts it.
      await new Promise<void>((resolve) => {
        conn.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const stop = subscribeAdminAIStatus(
      {
        onStatus: (ev) => received.push(ev),
        onReconnected: () => {
          reconnectedCount += 1;
        },
      },
      fakeConnect,
    );

    expect(received).toHaveLength(1);
    expect(received[0]?.reason).toBe('download');
    expect(received[0]?.download?.job_id).toBe('job_dl_1');
    expect(reconnectedCount).toBe(0);
    stop();
  });

  it('merges live download SSE progress without clobbering active index and renders progress bar + Cancel button', () => {
    const initial = makeResource({
      settings: {
        mode: 'built_in',
        url: '',
        model_file: 'bge-small-en-v1.5-q8_0.gguf',
        model: '',
        effective_model: 'bge-small-en-v1.5-q8_0',
        threads: 0,
        api_key_set: false,
        managed_fields: [],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'db', locked: false },
          model: { source: 'default', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'built_in',
        enabled: true,
        operational: true,
        state: 'running',
        model: 'bge-small-en-v1.5-q8_0',
        total_chunk_count: 250,
        total_vector_bytes: 1_000_000,
        pending_dirty_count: 0,
        active_index: {
          id: 2,
          model: 'bge-small-en-v1.5-q8_0',
          dimensions: 384,
          quantization: 'f32',
          similarity_floor: 0.55,
          status: 'active',
          chunk_count: 250,
          item_count: 100,
          approx_vector_bytes: 1_000_000,
        },
        helper: {
          llama_server_found: true,
          prlimit_required: false,
          prlimit_found: true,
          host_cores: 4,
          configured_threads: 0,
          effective_threads: 2,
          state: 'ready',
          restarts: 0,
        },
        eligible_items: { notes: 50, drive: 25, mail: 25, total: 100 },
      },
      installed_models: [
        {
          filename: 'nomic-embed-text-v1.5.Q8_0.gguf',
          size_bytes: 73_000_000,
          active: false,
          catalog_model_id: 'nomic-embed-text-v1.5-q8',
        },
      ],
    });

    const dlEvent: AdminAIStatusEvent = {
      reason: 'download',
      mode: 'built_in',
      state: 'running',
      model: 'bge-small-en-v1.5-q8_0',
      download: {
        job_id: 'job_dl_99',
        model_id: 'nomic-embed-text-v1.5-q8',
        stage: 'downloading',
        bytes_downloaded: 73_000_000,
        total_bytes: 146_000_000,
      },
      updated_at: '2026-12-13T12:01:00Z',
    };

    const updated = applyAIStatusEventToResource(initial, dlEvent);
    // Download event preserves existing active_index and maps runtime state -> helper state (`ready`).
    expect(updated.status.active_index?.chunk_count).toBe(250);
    expect(updated.status.helper.state).toBe('ready');
    expect(updated.status.download?.stage).toBe('downloading');
    expect(shouldRefetchAfterAIStatusEvent(dlEvent)).toBe(false);
    expect(
      shouldRefetchAfterAIStatusEvent({
        ...dlEvent,
        download: { ...dlEvent.download!, stage: 'ready' },
      }),
    ).toBe(true);

    const html = renderToStaticMarkup(
      <AIBuiltInPanel
        settings={updated.settings}
        status={updated.status}
        catalog={sampleCatalog}
        installedModels={updated.installed_models ?? []}
        draft={createDraftFromSettings(updated.settings, updated.installed_models ?? [])}
        downloadPendingModelID={null}
        cancellingJobID={null}
        downloadError={null}
        onSelectModelFile={() => {}}
        onThreadsChange={() => {}}
        onDownloadModel={() => {}}
        onCancelDownload={() => {}}
        onRequestRemoveModel={() => {}}
      />,
    );
    expect(html).toContain('data-testid="ai-download-progress-nomic-embed-text-v1.5-q8"');
    expect(html).toContain('<strong role="status">Downloading</strong>');
    expect(html).toContain('50%');
    expect(html).toContain('<progress');
    expect(html).toContain('data-testid="ai-cancel-download-nomic-embed-text-v1.5-q8"');
    // Outer progress block must not carry role="status" so byte counter ticks don't spam screen readers.
    expect(html).not.toContain('role="status" data-testid="ai-download-progress-nomic-embed-text-v1.5-q8"');
    // Remove button for the actively downloading file is disabled.
    const removeBtn = html.match(/<button[^>]*data-testid="ai-remove-nomic-embed-text-v1\.5\.Q8_0\.gguf"[^>]*>/);
    expect(removeBtn?.[0]).toContain('disabled=""');
  });

  it('merges live backfill SSE updates (including shrinking chunk counts) and renders live backfill progress bar', () => {
    const initial = makeResource({
      settings: {
        mode: 'built_in',
        url: '',
        model_file: 'embeddinggemma-300M-Q8_0.gguf',
        model: '',
        effective_model: 'embeddinggemma-300M-Q8_0',
        threads: 0,
        api_key_set: false,
        managed_fields: [],
        sources: {
          url: { source: 'default', locked: false },
          model_file: { source: 'db', locked: false },
          model: { source: 'default', locked: false },
          api_key: { source: 'default', locked: false },
          threads: { source: 'default', locked: false },
        },
      },
      status: {
        mode: 'built_in',
        enabled: true,
        operational: true,
        state: 'running',
        model: 'embeddinggemma-300M-Q8_0',
        total_chunk_count: 900,
        total_vector_bytes: 3_000_000,
        pending_dirty_count: 0,
        helper: {
          llama_server_found: true,
          prlimit_required: false,
          prlimit_found: true,
          host_cores: 4,
          configured_threads: 0,
          effective_threads: 2,
          state: 'ready',
          restarts: 0,
        },
        eligible_items: { notes: 100, drive: 50, mail: 50, total: 200 },
      },
    });

    const backfillEvent: AdminAIStatusEvent = {
      reason: 'backfill',
      mode: 'built_in',
      state: 'running',
      model: 'embeddinggemma-300M-Q8_0',
      active_index: {
        id: 3,
        model: 'embeddinggemma-300M-Q8_0',
        dimensions: 768,
        status: 'active',
        chunk_count: 612,
        item_count: 100,
        approx_vector_bytes: 1_880_064,
      },
      backfill: {
        job_id: 'job_bf_1',
        status: 'running',
        index_id: 3,
        current_kind: 'drive',
        completed_kinds: ['note'],
        processed: 100,
        embedded: 96,
        skipped: 4,
        failed: 0,
        total_eligible: 200,
      },
      updated_at: '2026-12-13T12:02:00Z',
    };

    const updated = applyAIStatusEventToResource(initial, backfillEvent);
    expect(updated.status.active_index?.chunk_count).toBe(612);
    expect(updated.status.total_chunk_count).toBe(612);
    expect(updated.status.total_vector_bytes).toBe(1_880_064);
    expect(updated.status.backfill?.processed).toBe(100);
    expect(shouldRefetchAfterAIStatusEvent(backfillEvent)).toBe(false);
    expect(
      shouldRefetchAfterAIStatusEvent({
        ...backfillEvent,
        backfill: { ...backfillEvent.backfill!, status: 'completed' },
      }),
    ).toBe(true);

    const html = renderToStaticMarkup(
      <AISemanticSearchStatus
        status={updated.status}
        settings={updated.settings}
        reindexing={false}
        reindexError={null}
        reindexMessage=""
        onRebuildIndex={() => {}}
      />,
    );
    expect(html).toContain('data-testid="ai-backfill-progress"');
    expect(html).not.toContain('role="status" data-testid="ai-backfill-progress"');
    expect(html).toContain('<strong role="status">Indexing drive items…</strong>');
    expect(html).toContain('100 / 200 items (50%)');
    expect(html).toContain('96 embedded');
    expect(html).toContain('<progress');
    expect(html).toContain('612');
    expect(defaultAutoThreads(1)).toBe(1);
    expect(defaultAutoThreads(8)).toBe(4);
  });
});
