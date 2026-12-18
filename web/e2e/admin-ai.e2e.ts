import { once } from 'node:events';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, expect, expireStepUp, post, test } from './instance';

type AIEmbeddingsResource = components['schemas']['AIEmbeddingsResource'];
type MCPAdminResource = components['schemas']['MCPAdminResource'];

type EmbedRequestRecord = {
  model: string;
  inputs: string[];
  authorization: string;
};

type MockEmbeddingsServer = {
  url: string;
  requests: EmbedRequestRecord[];
  close: () => Promise<void>;
};

async function startMockEmbeddingsServer(
  dimensionsByModel: Record<string, number> = {},
): Promise<MockEmbeddingsServer> {
  const requests: EmbedRequestRecord[] = [];
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/embeddings') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }

    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(raw) as { model?: unknown; input?: unknown };
        const model = typeof parsed.model === 'string' ? parsed.model : '';
        const inputs = Array.isArray(parsed.input)
          ? parsed.input.map((v) => String(v))
          : parsed.input !== undefined
            ? [String(parsed.input)]
            : [];
        requests.push({
          model,
          inputs,
          authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : '',
        });

        const dims = dimensionsByModel[model] ?? 4;
        const data = inputs.map((_, index) => ({
          object: 'embedding',
          index,
          embedding: Array.from({ length: dims }, (_, d) => (d + 1) / dims),
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', model, data }));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid json' } }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Mock embeddings server did not bind a TCP port');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}

function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

async function fetchAIEmbeddings(context: BrowserContext, origin: string): Promise<AIEmbeddingsResource> {
  const response = await context.request.get(origin + '/api/v1/admin/ai/embeddings');
  await expect(response).toBeOK();
  return response.json() as Promise<AIEmbeddingsResource>;
}

async function fetchAdminMCP(context: BrowserContext, origin: string): Promise<MCPAdminResource> {
  const response = await context.request.get(origin + '/api/v1/admin/ai/mcp');
  await expect(response).toBeOK();
  return response.json() as Promise<MCPAdminResource>;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

test.describe('Admin Settings -> AI', () => {
  test.use({ preSeedAdmin: true, viewport: { width: 1440, height: 900 } });

  test('navigates to Admin -> Settings -> AI and renders cleanly with zero console or page errors', async ({
    page,
    context,
    origin,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/admin');
    const nav = page.getByRole('navigation', { name: 'Admin sections' });
    await nav.getByRole('link', { name: 'AI', exact: true }).click();

    await expect(page).toHaveURL(origin + '/admin/ai');
    await expect(page.getByRole('heading', { level: 1, name: 'AI', exact: true })).toBeVisible();
    const card = page.getByTestId('admin-ai-embeddings');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 2, name: 'Semantic Search (Embeddings)' })).toBeVisible();
    await expect(page.getByTestId('ai-status-mode')).toContainText('Mode: Off');
    await expect(page.getByTestId('ai-status-state')).toContainText('Off');
    await expect(page.locator('#ai-mode-disabled')).toBeChecked();

    expect(consoleErrors, 'No console errors on /admin/ai').toEqual([]);
    expect(pageErrors, 'No uncaught page errors on /admin/ai').toEqual([]);
  });

  test('tests connection, activates external mode with step-up, switches models with confirmation, and clears vectors on turn-off', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const mockEmbeddings = await startMockEmbeddingsServer({
      'embed-alpha': 4,
      'embed-beta': 6,
    });
    try {
      await post(context, origin, '/auth/setup', admin);
      await post(context, origin, '/notes', {
        name: 'Alpine Trail Guide.md',
        content: 'Outpost semantic search verification note about alpine trail maps and summit weather.',
      });

      await page.goto('/admin/ai');
      await expect(page.getByTestId('admin-ai')).toBeVisible();

      // Switch to External endpoint and test connection against the loopback mock server.
      await page.locator('#ai-mode-external').check();
      const externalPanel = page.getByTestId('ai-external-panel');
      await expect(externalPanel).toBeVisible();
      await externalPanel.getByLabel('Base URL').fill(mockEmbeddings.url);
      await externalPanel.getByLabel('Model name').fill('embed-alpha');

      await page.getByTestId('ai-test-connection-btn').click();
      const testResult = page.getByTestId('ai-test-result');
      await expect(testResult).toBeVisible();
      await expect(testResult).toContainText(/Connection succeeded in \d+ ms/);
      await expect(testResult).toContainText('Detected 4 dimensions');
      await expect(testResult).toContainText('(embed-alpha)');
      expect(mockEmbeddings.requests.some((r) => r.model === 'embed-alpha')).toBe(true);
      expect(mockEmbeddings.requests.every((r) => r.authorization === '')).toBe(true);

      // Saving external mode requires fresh step-up re-authentication and activates live without restart.
      expireStepUp(dataDir);
      await page.getByTestId('ai-save-btn').click();
      const stepUpDialog = page.getByTestId('step-up-dialog');
      await expect(stepUpDialog).toBeVisible();
      await stepUpDialog.getByLabel('Current password').fill(admin.password);
      await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
      await expect(stepUpDialog).toHaveCount(0);

      await expect(page.getByTestId('ai-status-mode')).toContainText('Mode: External');
      await expect(page.getByTestId('ai-status-state')).toContainText('Connected (External)');
      await expect(page.getByTestId('ai-active-model')).toContainText('embed-alpha · 4 dims');
      await expect(page.getByTestId('ai-chunk-count')).not.toContainText('No vectors stored');

      await expect.poll(async () => {
        const res = await fetchAIEmbeddings(context, origin);
        return {
          mode: res.settings.mode,
          activeModel: res.status.active_index?.model ?? null,
          activeDims: res.status.active_index?.dimensions ?? 0,
          activeHasChunks: (res.status.active_index?.chunk_count ?? 0) > 0,
          activeHasBytes: (res.status.active_index?.approx_vector_bytes ?? 0) > 0,
        };
      }).toEqual({
        mode: 'external',
        activeModel: 'embed-alpha',
        activeDims: 4,
        activeHasChunks: true,
        activeHasBytes: true,
      });
      expect(
        mockEmbeddings.requests.some(
          (r) => r.model === 'embed-alpha' && r.inputs.some((text) => text.includes('alpine trail maps')),
        ),
      ).toBe(true);

      // Switching to a different external model opens native <dialog> confirmation and switches live.
      await externalPanel.getByLabel('Model name').fill('embed-beta');
      await page.getByTestId('ai-save-btn').click();

      const switchDialog = page.getByTestId('ai-model-switch-dialog');
      await expect(switchDialog).toBeVisible();
      await expect(switchDialog).toContainText('Switch embedding model?');
      await expect(switchDialog).toContainText('embed-alpha');
      await expect(switchDialog).toContainText('embed-beta');
      await expect(switchDialog).toContainText('Keyword search (FTS5) continues working without interruption');
      const switchEstimate = switchDialog.getByTestId('ai-model-switch-estimate');
      await expect(switchEstimate).toContainText('Items to re-embed:');
      await expect(switchEstimate).toContainText('1 Notes');
      await expect(switchEstimate).toContainText('Rough estimate:');
      await expect(switchDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

      await switchDialog.getByTestId('ai-model-switch-confirm').click();
      await expect(switchDialog).toBeHidden();

      await expect(page.getByTestId('ai-active-model')).toContainText('embed-beta · 6 dims');
      await expect(page.getByTestId('ai-chunk-count')).not.toContainText('No vectors stored');
      await expect.poll(async () => {
        const res = await fetchAIEmbeddings(context, origin);
        return {
          activeModel: res.status.active_index?.model ?? null,
          activeDims: res.status.active_index?.dimensions ?? 0,
          activeHasChunks: (res.status.active_index?.chunk_count ?? 0) > 0,
          activeHasBytes: (res.status.active_index?.approx_vector_bytes ?? 0) > 0,
        };
      }).toEqual({
        activeModel: 'embed-beta',
        activeDims: 6,
        activeHasChunks: true,
        activeHasBytes: true,
      });
      expect(
        mockEmbeddings.requests.some(
          (r) => r.model === 'embed-beta' && r.inputs.some((text) => text.includes('alpine trail maps')),
        ),
      ).toBe(true);
      expect(mockEmbeddings.requests.every((r) => r.authorization === '')).toBe(true);

      // Turning semantic search Off opens the turn-off <dialog>, and checking clear vectors deletes stored vectors.
      await page.locator('#ai-mode-disabled').check();
      await page.getByTestId('ai-save-btn').click();

      const turnOffDialog = page.getByTestId('ai-turn-off-dialog');
      await expect(turnOffDialog).toBeVisible();
      await expect(turnOffDialog).toContainText('Turn off semantic search?');
      await expect(turnOffDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await turnOffDialog.getByTestId('ai-clear-vectors-checkbox').check();
      await turnOffDialog.getByTestId('ai-turn-off-confirm').click();
      await expect(turnOffDialog).toBeHidden();

      await expect(page.getByTestId('ai-status-mode')).toContainText('Mode: Off');
      await expect(page.getByTestId('ai-status-state')).toContainText('Off');
      await expect(page.getByTestId('ai-chunk-count')).toContainText('No vectors stored');

      await expect.poll(async () => {
        const res = await fetchAIEmbeddings(context, origin);
        return {
          mode: res.settings.mode,
          totalChunkCount: res.status.total_chunk_count,
          totalVectorBytes: res.status.total_vector_bytes,
          activeIndex: res.status.active_index ?? null,
        };
      }).toEqual({
        mode: 'disabled',
        totalChunkCount: 0,
        totalVectorBytes: 0,
        activeIndex: null,
      });
    } finally {
      await mockEmbeddings.close();
    }
  });

  test('gates Gemma download behind native <dialog> license acceptance with initial focus and cancels active download via job cancel endpoint', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);

    // Real backend enforces Gemma license acceptance before enqueuing any download (no external network hit).
    const unacceptedResp = await context.request.post(origin + '/api/v1/admin/ai/models/download', {
      headers: { Origin: origin },
      data: { model_id: 'embeddinggemma-300m-q8', accept_license: false },
    });
    expect(unacceptedResp.status()).toBe(400);
    expect(((await unacceptedResp.json()) as { code?: string }).code).toBe('license_acceptance_required');

    let downloadPayload: Record<string, unknown> | null = null;
    let cancelledJobID: string | null = null;
    let downloadActive = false;

    let closed = false;

    await page.route('**/api/v1/admin/ai/embeddings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      let response;
      let body;
      try {
        response = await route.fetch();
        body = await response.json();
      } catch (err) {
        if (closed || page.isClosed()) return;
        throw err;
      }
      if (closed || page.isClosed()) return;
      if (downloadActive) {
        body.status.download = {
          job_id: 'job_e2e_gemma_1',
          model_id: 'embeddinggemma-300m-q8',
          stage: 'downloading',
          bytes_downloaded: 100_000_000,
          total_bytes: 333_447_168,
        };
      }
      try {
        await route.fulfill({ response, json: body });
      } catch (err) {
        if (closed || page.isClosed()) return;
        throw err;
      }
    });

    await page.route('**/api/v1/admin/ai/models/download', async (route) => {
      downloadPayload = route.request().postDataJSON() as Record<string, unknown>;
      downloadActive = true;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        json: {
          job_id: 'job_e2e_gemma_1',
          model_id: 'embeddinggemma-300m-q8',
          filename: 'embeddinggemma-300M-Q8_0.gguf',
          status: 'queued',
          total_bytes: 333_447_168,
        },
      });
    });

    await page.route('**/api/v1/admin/jobs/job_e2e_gemma_1/cancel', async (route) => {
      cancelledJobID = 'job_e2e_gemma_1';
      downloadActive = false;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { id: 'job_e2e_gemma_1', status: 'cancelled' },
      });
    });

    try {
      await page.goto('/admin/ai');
      await expect(page.getByTestId('admin-ai')).toBeVisible();

      // Switch mode selector to Built-in helper to show curated catalog.
      await page.locator('#ai-mode-built_in').check();
      await expect(page.getByTestId('ai-builtin-panel')).toBeVisible();

      // Click Download on EmbeddingGemma -> native <dialog> opens with focus on the license checkbox.
      await page.getByTestId('ai-download-embeddinggemma-300m-q8').click();
      const dialog = page.getByTestId('ai-license-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('link', { name: 'Gemma Terms of Use' })).toBeVisible();
      const checkbox = page.getByTestId('ai-license-checkbox');
      const confirm = page.getByTestId('ai-license-confirm');
      await expect(checkbox).toBeFocused();
      await expect(confirm).toBeDisabled();
      expect(downloadPayload).toBeNull();

      // Checking the license box enables confirm and submits accept_license: true.
      await checkbox.check();
      await expect(confirm).toBeEnabled();
      await confirm.click();

      await expect(dialog).toBeHidden();
      await expect.poll(() => downloadPayload).toEqual({
        model_id: 'embeddinggemma-300m-q8',
        accept_license: true,
      });

      // Live download progress bar & Cancel button appear, and Cancel calls POST /api/v1/admin/jobs/{id}/cancel.
      const progress = page.getByTestId('ai-download-progress-embeddinggemma-300m-q8');
      await expect(progress).toBeVisible();
      const cancelBtn = page.getByTestId('ai-cancel-download-embeddinggemma-300m-q8');
      await expect(cancelBtn).toBeVisible();
      await cancelBtn.click();
      await expect.poll(() => cancelledJobID).toBe('job_e2e_gemma_1');
      // Wait for the post-cancel embeddings refetch to settle and clear the progress UI
      // before tearing down the page and its route interceptors.
      await expect(progress).toHaveCount(0);
    } finally {
      closed = true;
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
});

test.describe('Admin Settings -> AI (Local GGUF files)', () => {
  // Empty PATH ensures a host-installed llama-server is never launched against synthetic 1 KB .gguf fixtures.
  test.use({ preSeedAdmin: true, extraEnv: { PATH: '' }, viewport: { width: 1440, height: 900 } });

  test('lists pre-seeded .gguf files, protects active configured model, and deletes unused file from UI and disk', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const modelsDir = join(dataDir, 'models');
    const activeFilename = 'nomic-embed-text-v1.5.Q8_0.gguf';
    const unusedFilename = 'custom-unused.gguf';
    const ggufPayload = Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(1020, 0x01)]);

    await mkdir(modelsDir, { recursive: true });
    await writeFile(join(modelsDir, activeFilename), ggufPayload);
    await writeFile(join(modelsDir, unusedFilename), ggufPayload);

    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/ai');
    await expect(page.getByTestId('admin-ai')).toBeVisible();

    await page.locator('#ai-mode-built_in').check();
    await expect(page.getByTestId('ai-builtin-panel')).toBeVisible();

    // Both pre-seeded .gguf files appear in the local picker.
    const activeItem = page.getByTestId(`ai-installed-${activeFilename}`);
    const unusedItem = page.getByTestId(`ai-installed-${unusedFilename}`);
    await expect(activeItem).toBeVisible();
    await expect(unusedItem).toBeVisible();

    // Select and save activeFilename so it becomes the active configured built-in model.
    await activeItem.locator('input[type="radio"]').check();
    await page.getByTestId('ai-save-btn').click();

    await expect(activeItem).toContainText('Active');
    const activeRemoveBtn = page.getByTestId(`ai-remove-${activeFilename}`);
    const unusedRemoveBtn = page.getByTestId(`ai-remove-${unusedFilename}`);
    await expect(activeRemoveBtn).toBeDisabled();
    await expect(unusedRemoveBtn).toBeEnabled();

    // Deleting the unused .gguf file requires native <dialog> confirmation and removes it from UI and disk.
    await unusedRemoveBtn.click();
    const removeDialog = page.getByTestId('ai-remove-model-dialog');
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog).toContainText(unusedFilename);
    await expect(removeDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await removeDialog.getByTestId('ai-remove-model-confirm').click();
    await expect(removeDialog).toBeHidden();

    await expect(unusedItem).toHaveCount(0);
    await expect(activeItem).toBeVisible();
    await expect(activeRemoveBtn).toBeDisabled();

    expect(await fileExists(join(modelsDir, unusedFilename))).toBe(false);
    expect(await fileExists(join(modelsDir, activeFilename))).toBe(true);
  });
});

const envLockedTest = test.extend<{ mockEmbeddings: MockEmbeddingsServer }>({
  mockEmbeddings: async ({}, use) => {
    const server = await startMockEmbeddingsServer({ 'env-locked-embed': 8 });
    try {
      await use(server);
    } finally {
      await server.close();
    }
  },
  extraEnv: async ({ mockEmbeddings }, use) => {
    await use({
      OUTPOST_AI_EMBEDDINGS_URL: mockEmbeddings.url,
      OUTPOST_AI_EMBEDDINGS_MODEL: 'env-locked-embed',
    });
  },
});

envLockedTest.describe('Admin Settings -> AI (Managed by config)', () => {
  envLockedTest.use({ preSeedAdmin: true, viewport: { width: 1440, height: 900 } });

  envLockedTest(
    'locks mode, URL, and model behind Managed by config badges while keeping unlocked fields editable',
    async ({ page, context, origin, mockEmbeddings }) => {
      const { consoleErrors, pageErrors } = trackPageErrors(page);
      await post(context, origin, '/auth/setup', admin);

      await page.goto('/admin/ai');
      await expect(page.getByTestId('admin-ai')).toBeVisible();

      // Mode selector, Base URL, and Model name render Managed by config lock badges and are disabled.
      await expect(page.getByTestId('ai-status-mode')).toContainText('Mode: External');
      const modeSelector = page.getByTestId('ai-mode-selector');
      await expect(modeSelector.getByTestId('config-lock-badge')).toHaveText('Managed by config');
      await expect(page.locator('#ai-mode-disabled')).toBeDisabled();
      await expect(page.locator('#ai-mode-built_in')).toBeDisabled();
      await expect(page.locator('#ai-mode-external')).toBeChecked();

      const externalPanel = page.getByTestId('ai-external-panel');
      await expect(externalPanel).toBeVisible();
      // Mode selector, Base URL, Model name, and API key (locked when URL is managed by config)
      // all show Managed by config badges.
      await expect(page.getByTestId('config-lock-badge')).toHaveCount(4);

      const urlInput = externalPanel.getByLabel('Base URL');
      const modelInput = externalPanel.getByLabel('Model name');
      const apiKeyInput = externalPanel.getByLabel('API key (optional)');

      await expect(urlInput).toBeDisabled();
      await expect(urlInput).toHaveValue(mockEmbeddings.url);
      await expect(modelInput).toBeDisabled();
      await expect(modelInput).toHaveValue('env-locked-embed');
      await expect(apiKeyInput).toBeDisabled();
      await expect(externalPanel).toContainText('OUTPOST_AI_EMBEDDINGS_API_KEY');
      await expect(page.getByTestId('ai-save-btn')).toBeDisabled();

      // Test connection still probes the env-configured loopback server cleanly.
      await page.getByTestId('ai-test-connection-btn').click();
      const testResult = page.getByTestId('ai-test-result');
      await expect(testResult).toBeVisible();
      await expect(testResult).toContainText(/Connection succeeded in \d+ ms/);
      await expect(testResult).toContainText('Detected 8 dimensions');
      await expect(testResult).toContainText('(env-locked-embed)');
      expect(mockEmbeddings.requests.every((r) => r.authorization === '')).toBe(true);

      expect(consoleErrors, 'No console errors on env-locked /admin/ai').toEqual([]);
      expect(pageErrors, 'No uncaught page errors on env-locked /admin/ai').toEqual([]);

      // Backend enforces locked fields (409 managed_by_config) while allowing unlocked fields (threads).
      const initial = await fetchAIEmbeddings(context, origin);
      expect(initial.settings.managed_fields).toEqual(expect.arrayContaining(['url', 'model']));
      expect(initial.settings.sources.url.locked).toBe(true);
      expect(initial.settings.sources.model.locked).toBe(true);
      expect(initial.settings.sources.threads.locked).toBe(false);
      expect(initial.settings.sources.api_key.locked).toBe(false);

      const lockedPatch = await context.request.patch(origin + '/api/v1/admin/ai/embeddings', {
        headers: { Origin: origin },
        data: { model: 'override-attempt' },
      });
      expect(lockedPatch.status()).toBe(409);
      const lockedBody = (await lockedPatch.json()) as { code?: string };
      expect(lockedBody.code).toBe('managed_by_config');

      const unlockedPatch = await context.request.patch(origin + '/api/v1/admin/ai/embeddings', {
        headers: { Origin: origin },
        data: { threads: 2 },
      });
      await expect(unlockedPatch).toBeOK();
      const updated = (await unlockedPatch.json()) as AIEmbeddingsResource;
      expect(updated.settings.threads).toBe(2);
      expect(updated.settings.model).toBe('env-locked-embed');
    },
  );
});

test.describe('Admin Settings -> AI (AI assistants / MCP)', () => {
  test.use({ preSeedAdmin: true, viewport: { width: 1440, height: 900 } });

  test('manages MCP lifecycle, permission ceiling Save/Reset, access token disable dialog, and Advanced client registration allowlists', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/admin/ai');
    await expect(page.getByTestId('admin-ai-embeddings')).toBeVisible();

    const mcpCard = page.getByTestId('admin-ai-mcp');
    await expect(mcpCard).toBeVisible();
    await expect(mcpCard.getByRole('heading', { level: 2, name: 'AI assistants (MCP)' })).toBeVisible();
    await expect(mcpCard.getByTestId('admin-mcp-off')).toBeVisible();

    // Turning MCP on requires Step-up Re-authentication.
    expireStepUp(dataDir);
    await mcpCard.getByTestId('admin-mcp-turn-on').click();
    const stepUpDialog = page.getByTestId('step-up-dialog');
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(stepUpDialog).toHaveCount(0);

    // Starts with an all-zero ceiling and the one-click "Allow Read-only" helper.
    await expect(mcpCard.getByTestId('admin-mcp-on')).toBeVisible();
    await expect(mcpCard.getByTestId('admin-mcp-status')).toContainText('MCP is on');
    await expect(mcpCard.getByTestId('admin-mcp-empty-ceiling')).toBeVisible();
    await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toBeDisabled();

    await mcpCard.getByTestId('admin-mcp-allow-readonly').click();
    // Notice remains mounted until saved so focus never drops and the Admin sees permissions are still unsaved.
    await expect(mcpCard.getByTestId('admin-mcp-empty-ceiling')).toContainText('Unsaved changes:');
    for (const app of ['mail', 'drive', 'notes', 'calendar', 'contacts', 'tasks']) {
      await expect(mcpCard.getByTestId(`mcp-cell-${app}-read`)).toBeChecked();
      await expect(mcpCard.getByTestId(`mcp-cell-${app}-write`)).not.toBeChecked();
    }
    await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toBeEnabled();

    // Reset reverts unsaved ceiling edits back to the saved all-zero state.
    await mcpCard.getByTestId('admin-mcp-ceiling-reset').click();
    await expect(mcpCard.getByTestId('admin-mcp-empty-ceiling')).toContainText('All permissions are currently off.');
    await expect(mcpCard.getByTestId('mcp-cell-notes-read')).not.toBeChecked();

    // Apply Allow Read-only + Notes: Write and save under Step-up, waiting on the actual PATCH response.
    await mcpCard.getByTestId('admin-mcp-allow-readonly').click();
    await mcpCard.getByTestId('mcp-cell-notes-write').check();
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith('/api/v1/admin/ai/mcp') && response.request().method() === 'PATCH' && response.ok(),
      ),
      mcpCard.getByTestId('admin-mcp-ceiling-save').click(),
    ]);
    await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toHaveText('Save changes');
    await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toBeDisabled();
    await expect(mcpCard.getByTestId('admin-mcp-empty-ceiling')).toHaveCount(0);

    const afterCeiling = await fetchAdminMCP(context, origin);
    expect(afterCeiling.enabled).toBe(true);
    expect(afterCeiling.ceiling_empty).toBe(false);
    expect(afterCeiling.ceiling.mail.read).toBe(true);
    expect(afterCeiling.ceiling.notes.write).toBe(true);
    expect(afterCeiling.ceiling.mail.send).toBe(false);

    // Turning MCP Access Tokens off opens a native <dialog> showing live token count and closes before useStepUp().
    const tokensSwitch = mcpCard.getByTestId('admin-mcp-access-tokens-toggle');
    await expect(tokensSwitch).toBeChecked();
    await tokensSwitch.click();

    const tokensDialog = page.getByTestId('admin-mcp-disable-tokens-dialog');
    await expect(tokensDialog).toBeVisible();
    await expect(tokensDialog.getByTestId('admin-mcp-disable-tokens-count')).toContainText('Active MCP Access Tokens: 0');
    await expect(tokensDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

    expireStepUp(dataDir);
    await tokensDialog.getByTestId('admin-mcp-disable-tokens-confirm').click();
    await expect(tokensDialog).toHaveCount(0);
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(stepUpDialog).toHaveCount(0);

    await expect(tokensSwitch).not.toBeChecked();
    expect((await fetchAdminMCP(context, origin)).access_tokens_enabled).toBe(false);

    // Stage an unsaved ceiling edit (Tasks: Write) and verify saving client registration preserves it.
    await mcpCard.getByTestId('mcp-cell-tasks-write').check();
    await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toBeEnabled();

    // Expandable Advanced: Client registration with CIMD/DCR modes and separate editable allowlists + restore defaults.
    const advanced = mcpCard.getByTestId('admin-mcp-advanced');
    await advanced.locator('summary').click();
    await expect(advanced.getByTestId('admin-mcp-loopback-note')).toContainText('http://127.0.0.1');

    await advanced.getByTestId('admin_mcp_dcr_mode').selectOption('allowlisted');

    const cimdAllowlist = advanced.getByTestId('admin-mcp-cimd-allowlist');
    await cimdAllowlist.getByTestId('admin-mcp-cimd-allowlist-input').fill('custom-client.example.com');
    await cimdAllowlist.getByTestId('admin-mcp-cimd-allowlist-add').click();
    await expect(cimdAllowlist).toContainText('custom-client.example.com');
    await cimdAllowlist.getByTestId('admin-mcp-cimd-allowlist-remove-0').click();

    const redirectAllowlist = advanced.getByTestId('admin-mcp-redirect-allowlist');
    await redirectAllowlist.getByTestId('admin-mcp-redirect-allowlist-input').fill('webapp.example.com');
    await redirectAllowlist.getByTestId('admin-mcp-redirect-allowlist-add').click();
    await expect(redirectAllowlist).toContainText('webapp.example.com');

    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith('/api/v1/admin/ai/mcp') && response.request().method() === 'PATCH' && response.ok(),
      ),
      advanced.getByTestId('admin-mcp-registration-save').click(),
    ]);
    await expect(advanced.getByTestId('admin-mcp-registration-save')).toHaveText('Save client registration');
    await expect(advanced.getByTestId('admin-mcp-registration-save')).toBeDisabled();

    // Unsaved ceiling edit survived saving the Advanced registration section.
    await expect(mcpCard.getByTestId('mcp-cell-tasks-write')).toBeChecked();
    await mcpCard.getByTestId('admin-mcp-ceiling-reset').click();

    const afterReg = await fetchAdminMCP(context, origin);
    expect(afterReg.dcr_mode).toBe('allowlisted');
    expect(afterReg.cimd_allowlist).toContain('custom-client.example.com');
    expect(afterReg.cimd_allowlist).not.toContain('claude.ai');
    expect(afterReg.redirect_host_allowlist).toContain('webapp.example.com');

    // Restore defaults on both allowlists and verify backend restores seeded defaults.
    await cimdAllowlist.getByTestId('admin-mcp-cimd-allowlist-restore').click();
    await redirectAllowlist.getByTestId('admin-mcp-redirect-allowlist-restore').click();
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith('/api/v1/admin/ai/mcp') && response.request().method() === 'PATCH' && response.ok(),
      ),
      advanced.getByTestId('admin-mcp-registration-save').click(),
    ]);
    await expect(advanced.getByTestId('admin-mcp-registration-save')).toHaveText('Save client registration');
    await expect(advanced.getByTestId('admin-mcp-registration-save')).toBeDisabled();

    const afterRestore = await fetchAdminMCP(context, origin);
    expect(afterRestore.cimd_allowlist).toEqual(afterRestore.default_cimd_allowlist);
    expect(afterRestore.redirect_host_allowlist).toEqual(afterRestore.default_redirect_host_allowlist);

    // Turning Instance MCP off opens a native <dialog> showing live counts and closes cleanly before useStepUp().
    await mcpCard.getByTestId('admin-mcp-turn-off').click();
    const disableDialog = page.getByTestId('admin-mcp-disable-dialog');
    await expect(disableDialog).toBeVisible();
    await expect(disableDialog.getByTestId('admin-mcp-disable-counts')).toContainText('Active MCP Connections: 0');
    await expect(disableDialog.getByTestId('admin-mcp-disable-counts')).toContainText('Active MCP Access Tokens: 0');
    await expect(disableDialog.getByTestId('admin-mcp-disable-counts')).toContainText('Affected Users: 0');
    await expect(disableDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

    expireStepUp(dataDir);
    await disableDialog.getByTestId('admin-mcp-disable-confirm').click();
    await expect(disableDialog).toHaveCount(0);
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(stepUpDialog).toHaveCount(0);

    await expect(mcpCard.getByTestId('admin-mcp-off')).toBeVisible();
    const afterDisable = await fetchAdminMCP(context, origin);
    expect(afterDisable.enabled).toBe(false);
    expect(afterDisable.ceiling_empty).toBe(true);

    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !msg.includes('the server responded with a status of 403'),
    );
    expect(unexpectedConsoleErrors, 'No unexpected console errors during Admin MCP flows').toEqual([]);
    expect(pageErrors, 'No uncaught page errors during Admin MCP flows').toEqual([]);
  });
});

const mcpConfigLockedTest = test.extend({});
mcpConfigLockedTest.describe('Admin Settings -> AI (MCP config locks & HTTPS proxy warning)', () => {
  mcpConfigLockedTest.use({
    httpsProxy: true,
    ignoreHTTPSErrors: true,
    extraEnv: {
      OUTPOST_TRUSTED_PROXIES: '',
      OUTPOST_MCP_ENABLED: 'true',
      OUTPOST_MCP_ALLOW_MAIL_SEND: 'false',
      OUTPOST_MCP_MAX_TIER: 'read',
    },
    viewport: { width: 1440, height: 900 },
  });

  mcpConfigLockedTest(
    'shows Managed by config locks for enabled, allow_mail_send, and max_tier plus inline HTTPS proxy warning',
    async ({ page, context, origin }) => {
      const { consoleErrors, pageErrors } = trackPageErrors(page);
      await post(context, origin, '/auth/setup', admin);

      await page.goto('/admin/ai');
      const mcpCard = page.getByTestId('admin-ai-mcp');
      await expect(mcpCard.getByTestId('admin-mcp-on')).toBeVisible();

      // Inline HTTPS/trusted-proxy warning banner appears when OUTPOST_PUBLIC_URL is https:// without trusted proxies.
      const httpsWarning = mcpCard.getByTestId('admin-mcp-https-warning');
      await expect(httpsWarning).toBeVisible();
      await expect(httpsWarning).toContainText('OUTPOST_TRUSTED_PROXIES');

      // Config lock badges appear for enabled, max_tier, and allow_mail_send; Turn off MCP is hidden.
      await expect(mcpCard.getByTestId('mcp-lock-enabled')).toContainText('Managed by config');
      await expect(mcpCard.getByTestId('mcp-lock-max-tier')).toContainText('Managed by config');
      await expect(mcpCard.getByTestId('mcp-lock-allow-mail-send')).toContainText('Managed by config');
      await expect(mcpCard.getByTestId('admin-mcp-turn-off')).toHaveCount(0);

      // Read cells stay editable while Write, Delete, and Mail: Send are locked disabled.
      await expect(mcpCard.getByTestId('mcp-cell-notes-read')).toBeEnabled();
      await expect(mcpCard.getByTestId('mcp-cell-notes-write')).toBeDisabled();
      await expect(mcpCard.getByTestId('mcp-cell-notes-delete')).toBeDisabled();
      await expect(mcpCard.getByTestId('mcp-cell-mail-send')).toBeDisabled();

      // Saving a Read ceiling still succeeds cleanly under config locks.
      await mcpCard.getByTestId('admin-mcp-allow-readonly').click();
      await Promise.all([
        page.waitForResponse(
          (response) => response.url().endsWith('/api/v1/admin/ai/mcp') && response.request().method() === 'PATCH' && response.ok(),
        ),
        mcpCard.getByTestId('admin-mcp-ceiling-save').click(),
      ]);
      await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toHaveText('Save changes');
      await expect(mcpCard.getByTestId('admin-mcp-ceiling-save')).toBeDisabled();

      const saved = await fetchAdminMCP(context, origin);
      expect(saved.ceiling.notes.read).toBe(true);
      expect(saved.ceiling.notes.write).toBe(false);
      expect(saved.ceiling.mail.send).toBe(false);
      expect(saved.https_proxy_warning).toBe(true);

      // Verify phone viewport (390px) keeps zero horizontal page overflow while MCP card & Advanced section are open.
      await page.setViewportSize({ width: 390, height: 844 });
      await mcpCard.getByTestId('admin-mcp-advanced').locator('summary').click();
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(390);

      expect(consoleErrors, 'No console errors on config-locked MCP /admin/ai').toEqual([]);
      expect(pageErrors, 'No uncaught page errors on config-locked MCP /admin/ai').toEqual([]);
    },
  );
});

const generalProxyWarningTest = test.extend({});
generalProxyWarningTest.describe('General Admin HTTPS proxy warning (decoupled from MCP)', () => {
  generalProxyWarningTest.use({
    httpsProxy: true,
    ignoreHTTPSErrors: true,
    extraEnv: {
      OUTPOST_TRUSTED_PROXIES: '',
      OUTPOST_MCP_ENABLED: 'false',
    },
    viewport: { width: 1440, height: 900 },
  });

  generalProxyWarningTest(
    'surfaces the general Admin proxy diagnostic warning on General and Overview even when MCP is disabled',
    async ({ page, context, origin }) => {
      const { consoleErrors, pageErrors } = trackPageErrors(page);
      await post(context, origin, '/auth/setup', admin);

      // Confirm MCP is disabled while GET /api/v1/admin/settings reports the general proxy diagnostic.
      const mcp = await fetchAdminMCP(context, origin);
      expect(mcp.enabled).toBe(false);
      const settingsResp = await context.request.get(origin + '/api/v1/admin/settings');
      await expect(settingsResp).toBeOK();
      const settings = await settingsResp.json() as {
        https_proxy_diagnostic?: { status: string; warning: boolean; untrusted_proxy_detected: boolean };
      };
      expect(settings.https_proxy_diagnostic?.warning).toBe(true);
      expect(settings.https_proxy_diagnostic?.status).toBe('untrusted_proxy');
      expect(settings.https_proxy_diagnostic?.untrusted_proxy_detected).toBe(true);

      // General settings shows the warning decoupled from MCP.
      await page.goto('/admin/general');
      const generalWarning = page.getByTestId('admin-https-proxy-warning');
      await expect(generalWarning).toBeVisible();
      await expect(generalWarning).toHaveAttribute('data-status', 'untrusted_proxy');
      await expect(generalWarning).toContainText('Reverse proxy is not trusted');
      await expect(generalWarning).toContainText('OUTPOST_TRUSTED_PROXIES');
      await expect(generalWarning).toContainText('X-Forwarded-Proto: https');

      // Check all three tablet/desktop Surface styles in Light and Dark modes plus phone viewport.
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        for (const mode of ['light', 'dark'] as const) {
          await page.evaluate(
            ([s, m]) => {
              document.documentElement.dataset.surface = s;
              document.documentElement.dataset.mode = m;
            },
            [surface, mode] as const,
          );
          await expect(generalWarning).toBeVisible();
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow, `${surface}/${mode} overflow`).toBeLessThanOrEqual(0);
        }
      }

      // System overview also surfaces the general Admin proxy diagnostic warning.
      await page.goto('/admin/system');
      const systemWarning = page.getByTestId('admin-https-proxy-warning');
      await expect(systemWarning).toBeVisible();
      await expect(systemWarning).toContainText('OUTPOST_TRUSTED_PROXIES');

      // Phone viewport (390px) stays free of horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(systemWarning).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

      expect(consoleErrors, 'No console errors on Admin proxy warning screens').toEqual([]);
      expect(pageErrors, 'No uncaught page errors on Admin proxy warning screens').toEqual([]);
    },
  );
});
