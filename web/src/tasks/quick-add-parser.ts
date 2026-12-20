/**
 * Re-exports the shared zero-dependency Tasks quick-add shorthand parser
 * (`@outpost/tasks-quick-add`) so web Tasks and Workbench consumers keep
 * stable relative imports with zero behavior change.
 */
export {
  applyHashSuggestion,
  applyMentionSuggestion,
  applyWikiLinkSuggestion,
  findActiveHashTrigger,
  findActiveMentionTrigger,
  findActiveWikiLinkTrigger,
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChip,
  removeQuickAddChips,
  type ActiveHashTrigger,
  type ActiveMentionTrigger,
  type ActiveWikiLinkTrigger,
  type QuickAddKnownContact,
  type QuickAddParsedChip,
  type QuickAddParseOptions,
  type QuickAddParseResult,
  type QuickAddParserExtension,
} from '@outpost/tasks-quick-add';
