import type { SurfaceRow } from './index';

const notes = {
  // The split holds the note list and the editor. The editor's own work area
  // looks the same in Inset & Flat and Flat Architectural, so the split is the frame.
  frame: { selector: '[data-testid="notes-split"]' },
  container: { selector: '[data-testid="notes-split"] > .split-pane-primary' },
};

export const mailContactsNotesRows: SurfaceRow[] = [
  {
    route: '/mail',
    seed: 'mailAccount',
    frame: { selector: '[data-testid="mail-surface"]' },
    container: { selector: '[data-testid="mail-split"] > .mail-split-list' },
  },
  {
    route: '/contacts',
    frame: { selector: '.work-surface.contacts-surface' },
    container: { selector: '[data-testid="contacts-split"] > .split-pane-primary' },
  },
  { route: '/notes', ...notes },
  {
    route: '/notes/$noteId',
    seed: 'note',
    ready: '[data-testid="note-title-input"]',
    ...notes,
    // On phone, opening a note shows the editor pane alone and hides the list pane.
    phoneContainer: { selector: '[data-testid="notes-split"] > .split-pane-secondary' },
  },
];
