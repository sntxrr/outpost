import StarterKit from '@tiptap/starter-kit';
import { createInlineImageExtension, type InlineImageExtensionOptions } from './inline-image';
import { Signature } from './signature-node';

export const ALLOWED_LINK_PATTERN = /^(?:https?:\/\/|mailto:)/iu;

// The formatting a message can hold. Anything else in HTML handed to the
// editor (scripts, remote images, styles) is dropped as it loads.
export function messageFormatting() {
  return StarterKit.configure({
    heading: { levels: [1, 2, 3, 4] },
    link: {
      openOnClick: false,
      autolink: true,
      defaultProtocol: 'https',
      protocols: ['http', 'https', 'mailto'],
      isAllowedUri: (url) => ALLOWED_LINK_PATTERN.test(url),
    },
  });
}

export function createMailComposerExtensions(options?: InlineImageExtensionOptions) {
  return [
    messageFormatting(),
    createInlineImageExtension(options),
    Signature,
  ];
}
