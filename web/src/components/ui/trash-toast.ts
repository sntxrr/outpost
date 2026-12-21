import type { ToastTitleParts } from './toast';

export interface TrashToastCopy {
  message: string;
  titleParts?: ToastTitleParts;
}

function normalizeTitle(title: string | null | undefined): string {
  return title ? title.replace(/[\r\n]+/g, ' ').trim() : '';
}

/**
 * Formats a single-item Trash toast: `Moved "<title>" to Trash`, with
 * structured single-line truncation parts so long titles keep both affixes
 * and the inline `Undo` button visible. Falls back to `Moved 1 <noun> to Trash`
 * when the title is blank.
 */
export function formatSingleTrashToast(
  title: string | null | undefined,
  fallbackSingular = 'item',
): TrashToastCopy {
  const normalized = normalizeTitle(title);
  if (!normalized) {
    return formatBulkTrashToast(1, fallbackSingular);
  }
  const prefix = 'Moved "';
  const suffix = '" to Trash';
  return {
    message: `${prefix}${normalized}${suffix}`,
    titleParts: { prefix, truncate: normalized, suffix },
  };
}

/**
 * Formats a bulk Trash toast: `Moved <count> <items> to Trash`.
 */
export function formatBulkTrashToast(
  count: number,
  singular: string,
  plural = `${singular}s`,
): TrashToastCopy {
  const noun = count === 1 ? singular : plural;
  return { message: `Moved ${count} ${noun} to Trash` };
}

/**
 * Formats a Calendar recurring-series Trash toast:
 * `Moved "<title>" series to Trash`, falling back to `Moved series to Trash`
 * when the series title is blank.
 */
export function formatSeriesTrashToast(title: string | null | undefined): TrashToastCopy {
  const normalized = normalizeTitle(title);
  if (!normalized) {
    return { message: 'Moved series to Trash' };
  }
  const prefix = 'Moved "';
  const suffix = '" series to Trash';
  return {
    message: `${prefix}${normalized}${suffix}`,
    titleParts: { prefix, truncate: normalized, suffix },
  };
}
