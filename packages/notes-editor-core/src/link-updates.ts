export interface LinkUpdateSummary {
  updated?: number;
  skipped?: number;
}

export function formatLinkUpdates(summary?: LinkUpdateSummary): string {
  if (!summary) return '';
  const { updated, skipped } = summary;
  const messages: string[] = [];
  if (updated) messages.push(`Updated ${updated} ${updated === 1 ? 'link' : 'links'}.`);
  if (skipped) messages.push(`Skipped ${skipped} ${skipped === 1 ? 'link' : 'links'}.`);
  return messages.join(' ');
}
