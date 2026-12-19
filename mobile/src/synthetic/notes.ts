import type { SyntheticNote, SyntheticNoteFolder } from './types';

export const syntheticNoteFolders: readonly SyntheticNoteFolder[] = [
  { id: 'nfd_product', name: 'Product', path: '/Notes/Product' },
  { id: 'nfd_field_notes', name: 'Field Notes', path: '/Notes/Field Notes' },
  { id: 'nfd_reference', name: 'Reference', path: '/Notes/Reference' },
];

export const syntheticNotes: readonly SyntheticNote[] = [
  {
    id: 'nte_0192a700-0001-7000-8000-000000000001',
    title: 'Mobile Responsive Layout Spec',
    name: 'Mobile Responsive Layout Spec.md',
    path: '/Notes/Product/Mobile Responsive Layout Spec.md',
    rel_path: 'Product/Mobile Responsive Layout Spec.md',
    note_folder_id: 'nfd_product',
    folder_name: 'Product',
    pinned: true,
    tags: ['mobile', 'architecture', 'adr-0035'],
    modified_at: '2026-12-18T17:30:00Z',
    display_updated: 'Today, 9:30 AM',
    size_bytes: 1_248,
    preview_markdown:
      'Layout follows the window in two steps: 600pt Navigation Rail, 768pt Workbench & Board, 800pt two-pane split. Short side under 600pt always stays phone.',
    content: `# Mobile Responsive Layout Spec

Outpost adapts to the window cleanly without treating small phones as second-class devices.

## Breakpoints (ADR-0035)
- **Short side < 600pt**: Always uses the single phone look — even when rotated sideways on a large phone.
- **Width >= 600pt**: Bottom tab bar transforms into the left **Navigation Rail**.
- **Width >= 768pt**: Enables tablet features (**Workbench** drawer and Tasks **Board**).
- **Width >= 800pt**: Opens a second pane so lists and detail views sit side by side.

## Phone Rotation
When held sideways, the six Apps move to a slim icon-only strip along the left edge, positioned outside the safe area inset so it stays clear of the camera cut-out even at 320pt height.

> Every App icon keeps its screen-reader label and reveals its title on long press.

## Checklist
- [x] Six tabs fit comfortably at 320–375pt wide
- [x] Sideways left strip fits at 320pt tall
- [ ] Keyboard formatting bar verified on iOS & Android`,
  },
  {
    id: 'nte_0192a700-0002-7000-8000-000000000002',
    title: 'Three Surface Styles Field Guide',
    name: 'Three Surface Styles Field Guide.md',
    path: '/Notes/Product/Three Surface Styles Field Guide.md',
    rel_path: 'Product/Three Surface Styles Field Guide.md',
    note_folder_id: 'nfd_product',
    folder_name: 'Product',
    pinned: true,
    tags: ['surface-styles', 'design'],
    modified_at: '2026-12-18T15:10:00Z',
    display_updated: 'Today, 7:10 AM',
    size_bytes: 980,
    preview_markdown:
      'Inset & Cards floats rounded card panes on bgChrome. Inset & Flat keeps the floating work sheet with flat hairline rows. Flat Architectural removes outer margins.',
    content: `# Three Surface Styles Field Guide

Tablets honor the user's saved Surface style, while phones always use the edge-to-edge phone look.

## 1. Inset & Cards (\`inset\`)
- Elevated work surfaces sit on \`bgChrome\` with a 12pt margin and 10pt corner radius.
- Two-pane layouts separate list and detail into distinct rounded sheets.
- List rows render as outlined cards on \`bgElevated\`.

## 2. Inset & Flat (\`hybrid\`)
- Keeps the floating rounded work sheet on \`bgChrome\`.
- Inside the sheet, list items and panes are separated by crisp 1px \`borderHairline\` dividers.

## 3. Flat Architectural (\`flat\`)
- Full-bleed 0pt margin, 0pt radius, zero drop shadow.
- Crisp 1px architectural hairlines separate the Navigation Rail, list pane, and reading canvas.`,
  },
  {
    id: 'nte_0192a700-0003-7000-8000-000000000003',
    title: 'Pinecrest Press Check Notes',
    name: 'Pinecrest Press Check Notes.md',
    path: '/Notes/Field Notes/Pinecrest Press Check Notes.md',
    rel_path: 'Field Notes/Pinecrest Press Check Notes.md',
    note_folder_id: 'nfd_field_notes',
    folder_name: 'Field Notes',
    pinned: false,
    tags: ['print', 'studio'],
    modified_at: '2026-12-17T22:40:00Z',
    display_updated: 'Yesterday',
    size_bytes: 742,
    preview_markdown:
      'Compare uncoated 120gsm stock against cotton cover stock in natural north-window light before authorizing binding.',
    content: `# Pinecrest Press Check Notes

Meeting Marcus at 1:30 PM to review the Q1 Field Guide press sheets.

## Things to verify
- Hairline rules at 0.5pt hold cleanly on uncoated 120gsm paper
- Figure captions at Inter 500 stay crisp without ink gain
- Spine fold alignment across spreads 12–13 and 24–25
- Cover stock warmth under both overcast daylight and 3000K gallery spots`,
  },
  {
    id: 'nte_0192a700-0004-7000-8000-000000000004',
    title: 'Atelier Nord Gallery Walk-Through',
    name: 'Atelier Nord Gallery Walk-Through.md',
    path: '/Notes/Field Notes/Atelier Nord Gallery Walk-Through.md',
    rel_path: 'Field Notes/Atelier Nord Gallery Walk-Through.md',
    note_folder_id: 'nfd_field_notes',
    folder_name: 'Field Notes',
    pinned: false,
    tags: ['exhibition', 'clients'],
    modified_at: '2026-12-17T18:15:00Z',
    display_updated: 'Yesterday',
    size_bytes: 618,
    preview_markdown:
      'Load-in starts Tuesday 08:30. East wall lighting switched to 3000K warm spots. Plinth heights set to 94cm.',
    content: `# Atelier Nord Gallery Walk-Through

## Schedule
- **Load-in**: Tuesday 08:30–11:30
- **Lighting focus**: Tuesday 13:00
- **Preview reception**: Thursday 18:00

## Notes
The east wall receives soft afternoon light from the clerestory windows. Keep framed monochrome prints on the north bay to avoid glare.`,
  },
  {
    id: 'nte_0192a700-0005-7000-8000-000000000005',
    title: 'Wayfinding Typography & Contrast Audit',
    name: 'Wayfinding Typography & Contrast Audit.md',
    path: '/Notes/Reference/Wayfinding Typography & Contrast Audit.md',
    rel_path: 'Reference/Wayfinding Typography & Contrast Audit.md',
    note_folder_id: 'nfd_reference',
    folder_name: 'Reference',
    pinned: false,
    tags: ['typography', 'accessibility'],
    modified_at: '2026-12-16T20:05:00Z',
    display_updated: 'Dec 16',
    size_bytes: 824,
    preview_markdown:
      'Minimum 4.5:1 contrast for body and secondary labels, tabular numerals for departure boards and timestamps.',
    content: `# Wayfinding Typography & Contrast Audit

Reference checklist gathered from Friday's ferry terminal walk with Devon.

## Key Takeaways
1. Use tabular numerals (\`font-variant-numeric: tabular-nums\`) for every timestamp column.
2. Keep accent color reserved for active state and primary actions so status badges stand out cleanly.
3. Prefer crisp 1px hairlines over heavy drop shadows in dense transit tables.`,
  },
  {
    id: 'nte_0192a700-0006-7000-8000-000000000006',
    title: 'Self-Hosted Instance Maintenance Runbook',
    name: 'Self-Hosted Instance Maintenance Runbook.md',
    path: '/Notes/Reference/Self-Hosted Instance Maintenance Runbook.md',
    rel_path: 'Reference/Self-Hosted Instance Maintenance Runbook.md',
    note_folder_id: 'nfd_reference',
    folder_name: 'Reference',
    pinned: false,
    tags: ['ops', 'backups'],
    modified_at: '2026-12-15T19:00:00Z',
    display_updated: 'Dec 15',
    size_bytes: 690,
    preview_markdown:
      'Weekly encrypted backup verification procedure and TLS certificate renewal checks for outpost.northstar.studio.',
    content: `# Self-Hosted Instance Maintenance Runbook

## Weekly Restore Check
\`\`\`bash
outpost-admin verify-backup --latest --check-integrity
\`\`\`

- Verify SQLite \`PRAGMA integrity_check\` returns \`ok\`
- Confirm disk headroom stays above 40%
- Rotate offline recovery codes every 6 months`,
  },
  {
    id: 'nte_0192a700-0007-7000-8000-000000000007',
    title: 'Winter Studio Reading List',
    name: 'Winter Studio Reading List.md',
    path: '/Notes/Reference/Winter Studio Reading List.md',
    rel_path: 'Reference/Winter Studio Reading List.md',
    note_folder_id: 'nfd_reference',
    folder_name: 'Reference',
    pinned: false,
    tags: ['reading'],
    modified_at: '2026-12-13T16:30:00Z',
    display_updated: 'Dec 13',
    size_bytes: 492,
    preview_markdown:
      'Grid Systems in Graphic Design, The Elements of Typographic Style, and Architecture of Calm Software.',
    content: `# Winter Studio Reading List

- *Grid Systems in Graphic Design* — Josef Müller-Brockmann
- *The Elements of Typographic Style* — Robert Bringhurst
- *Designing Calm Technology* — Amber Case
- *A Pattern Language* — Christopher Alexander`,
  },
];
