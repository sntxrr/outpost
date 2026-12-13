import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

test.describe('Admin Settings -> AI', () => {
  test('gates Gemma download behind native <dialog> license acceptance with initial focus and cancels active download via job cancel endpoint', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);

    let downloadPayload: Record<string, unknown> | null = null;
    let cancelledJobID: string | null = null;
    let downloadActive = false;

    await page.route('**/api/v1/admin/ai/embeddings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      if (downloadActive) {
        body.status.download = {
          job_id: 'job_e2e_gemma_1',
          model_id: 'embeddinggemma-300m-q8',
          stage: 'downloading',
          bytes_downloaded: 100_000_000,
          total_bytes: 333_447_168,
        };
      }
      await route.fulfill({ response, json: body });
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

    await page.goto('/admin/ai');
    await expect(page.getByTestId('admin-ai')).toBeVisible();

    // Switch mode selector to Built-in helper to show curated catalog.
    await page.getByLabel('Built-in helper').check();
    await expect(page.getByTestId('ai-builtin-panel')).toBeVisible();

    // Click Download on EmbeddingGemma -> native <dialog> opens with focus on the license checkbox.
    await page.getByTestId('ai-download-embeddinggemma-300m-q8').click();
    const dialog = page.getByTestId('ai-license-dialog');
    await expect(dialog).toBeVisible();
    const checkbox = page.getByTestId('ai-license-checkbox');
    const confirm = page.getByTestId('ai-license-confirm');
    await expect(checkbox).toBeFocused();
    await expect(confirm).toBeDisabled();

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
    const cancelBtn = page.getByTestId('ai-cancel-download-embeddinggemma-300m-q8');
    await expect(cancelBtn).toBeVisible();
    await cancelBtn.click();
    await expect.poll(() => cancelledJobID).toBe('job_e2e_gemma_1');
  });
});
