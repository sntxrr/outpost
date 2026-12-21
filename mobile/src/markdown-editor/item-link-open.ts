import type { components } from '@outpost/api-client';
import type { ItemLinkKind, ParsedItemLinkURI } from '@outpost/notes-editor-core';

type ItemLinkResolution = components['schemas']['ItemLinkResolution'];

const KIND_NOUNS: Record<ItemLinkKind, string> = {
  contact: 'contact',
  email: 'email',
  task: 'task',
  event: 'event',
  file: 'file',
  note: 'note',
};

/** What tapping an Item Link should do once the server has looked it up. */
export type MobileItemLinkOpenPlan =
  | { readonly kind: 'note'; readonly id: string; readonly title: string }
  | { readonly kind: 'file'; readonly id: string; readonly title: string }
  | {
      readonly kind: 'link';
      readonly uri: string;
      readonly label: string;
      readonly status?: 'trashed';
      readonly message?: string;
    }
  | { readonly kind: 'notice'; readonly message: string };

/**
 * Mirrors web's `planItemLinkNavigation` for the phone and tablet app:
 * deleted items explain themselves, Notes and Drive files go to their own
 * screens, and everything else opens through the app link router using the
 * healed URI (so a moved email or a renamed event still opens).
 */
export function planMobileItemLinkOpen(
  resolved: ItemLinkResolution,
  requested: Pick<ParsedItemLinkURI, 'kind'>,
  label: string,
): MobileItemLinkOpenPlan {
  const noun = KIND_NOUNS[requested.kind] ?? 'linked item';
  if (resolved.status === 'deleted') {
    return { kind: 'notice', message: `This ${noun} was deleted.` };
  }
  const title = resolved.title || label;
  const isNote = resolved.kind === 'note' || (resolved.kind === 'file' && resolved.in_note_folder === true);
  if (isNote || resolved.kind === 'file') {
    const resolvedNoun = isNote ? 'note' : 'file';
    if (resolved.status === 'trashed') {
      return { kind: 'notice', message: `This ${resolvedNoun} is in the trash.` };
    }
    return { kind: isNote ? 'note' : 'file', id: resolved.target_id, title };
  }
  if (resolved.status === 'trashed') {
    return {
      kind: 'link',
      uri: resolved.canonical_uri,
      label: title,
      status: 'trashed',
      message: `This ${noun} is in the trash.`,
    };
  }
  return { kind: 'link', uri: resolved.canonical_uri || '', label: title };
}

/** Plan used when the server cannot be reached: open the link as written. */
export function planUnresolvedItemLinkOpen(
  parsed: Pick<ParsedItemLinkURI, 'kind' | 'targetID' | 'rawURI'>,
  label: string,
): MobileItemLinkOpenPlan {
  if (parsed.kind === 'note') return { kind: 'note', id: parsed.targetID, title: label };
  if (parsed.kind === 'file') return { kind: 'file', id: parsed.targetID, title: label };
  return { kind: 'link', uri: parsed.rawURI, label };
}

/** Shown when the app has nowhere to open a linked item yet. */
export function unopenableItemLinkMessage(kind: ItemLinkKind | undefined): string {
  const noun = kind ? KIND_NOUNS[kind] : 'item';
  return `This ${noun} can't be opened from a link here yet.`;
}
