import type { ModalProps } from 'react-native';

/**
 * Shared `Modal` orientation list honoring ADR-0035 (phones rotate on every
 * screen; tablets work in every orientation). On iOS, React Native `<Modal>`
 * defaults to `['portrait']` unless `supportedOrientations` is explicitly set.
 */
export const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];
