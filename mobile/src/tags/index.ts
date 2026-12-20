export { normalizeTag } from '@outpost/tasks-quick-add';
export {
  computePopoverPosition,
  TagPicker,
  type TagPickerAnchorRect,
  type TagPickerPopoverPosition,
  type TagPickerProps,
} from './TagPicker';
export { TagPillList, type TagPillListProps } from './TagPillList';
export {
  buildTagPickerOptions,
  cleanTagSearchPrefix,
  DEFAULT_SHARED_TAGS_LIMIT,
  fetchSharedTags,
  MAX_SHARED_TAGS_LIMIT,
  normalizeTagList,
  tagsQueryKeys,
  useSharedTagsQuery,
  type BuildTagPickerOptionsResult,
  type FetchSharedTagsOptions,
  type SharedTag,
  type SharedTagList,
  type TagPickerOption,
  type UseSharedTagsQueryOptions,
} from './tags-queries';
