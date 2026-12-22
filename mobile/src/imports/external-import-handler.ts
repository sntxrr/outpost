import type {
  ExternalIntentHandler,
  ExternalIntentHandlerContext,
  ExternalIntentToast,
} from '../navigation/external-intent-coordinator';
import { showToast } from '../surfaces/toast-store';
import { isImportFileUri, isWebcalUrl } from './import-api';
import { openImportSheet, type ImportSheetRequest } from './import-bus';
import {
  buildDurableIntakeUri,
  parseDurableIntakeUri,
  type DurableIntakeStore,
} from './intake-storage';

export const OS_IMPORT_EXTERNAL_INTENT_HANDLER_ID = 'os-import-webcal';

export interface CreateOsImportExternalIntentHandlerOptions {
  readonly getIntakeStore: () => DurableIntakeStore | null | undefined;
  readonly getUserId?: () => string | null | undefined;
  readonly openImport?: (request: ImportSheetRequest) => void;
  readonly presentToast?: (toast: ExternalIntentToast) => void;
}

/**
 * Connects `.ics`, `.vcf`, and `webcal://` / `webcals://` OS intents to
 * `ExternalIntentCoordinator` (#1240):
 * - Copies opened `.ics` / `.vcf` files (`file://` on iOS, `content://` on Android)
 *   into Outpost's durable intake folder IMMEDIATELY in `stageBeforeDefer` so they
 *   survive temporary Android URI permission expiry AND an OS kill while App Lock
 *   is active.
 * - Routes unlocked intents to `OsImportSheetHost` via `openImportSheet`.
 */
export function createOsImportExternalIntentHandler(
  options: CreateOsImportExternalIntentHandlerOptions,
): ExternalIntentHandler {
  const {
    getIntakeStore,
    getUserId,
    openImport = (request) => {
      openImportSheet(request);
    },
    presentToast = (toast) => showToast(toast),
  } = options;

  async function stageFileUri(
    url: string,
    context: ExternalIntentHandlerContext,
  ): Promise<string | null> {
    const store = getIntakeStore();
    if (!store) {
      return url;
    }
    const staged = await store.stageIncomingUri(url, {
      instanceUrl: context.instanceUrl,
      userId: getUserId?.() ?? null,
    });
    return buildDurableIntakeUri(staged.id);
  }

  return {
    id: OS_IMPORT_EXTERNAL_INTENT_HANDLER_ID,

    canHandle(url: string): boolean {
      return isWebcalUrl(url) || isImportFileUri(url);
    },

    async stageBeforeDefer(
      url: string,
      context: ExternalIntentHandlerContext,
    ): Promise<string | null> {
      if (isWebcalUrl(url)) {
        return url;
      }
      if (parseDurableIntakeUri(url)) {
        return url;
      }
      try {
        return await stageFileUri(url, context);
      } catch (error) {
        presentToast({
          message:
            error instanceof Error ? error.message : 'Could not open this import file.',
          tone: 'error',
        });
        return null;
      }
    },

    async handle(
      url: string,
      context: ExternalIntentHandlerContext,
    ): Promise<boolean> {
      if (isWebcalUrl(url)) {
        openImport({ kind: 'webcal', url: url.trim() });
        return true;
      }

      const store = getIntakeStore();
      if (!store) {
        presentToast({
          message: 'Import storage is not ready yet. Please try again.',
          tone: 'error',
        });
        return true;
      }

      try {
        const intakeId = parseDurableIntakeUri(url);
        const record = intakeId
          ? await store.getStagedRecord(intakeId)
          : await store.stageIncomingUri(url, {
              instanceUrl: context.instanceUrl,
              userId: getUserId?.() ?? null,
            });
        if (!record) {
          presentToast({
            message: 'That import file is no longer available.',
            tone: 'error',
          });
          return true;
        }
        openImport({
          kind: record.kind,
          intakeId: record.id,
          filePath: record.filePath,
          originalName: record.originalName,
        });
        return true;
      } catch (error) {
        presentToast({
          message:
            error instanceof Error ? error.message : 'Could not open this import file.',
          tone: 'error',
        });
        return true;
      }
    },
  };
}
