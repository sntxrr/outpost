import { mergeAttributes, Node } from '@tiptap/core';

// The signature in a message body: a block the composer puts in, marked so it
// can be found again when the User changes From. It holds ordinary blocks, so
// the User edits it like the rest of the message. The mark is dropped when
// the message is sent.
export const Signature = Node.create({
  name: 'signature',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML: () => [{ tag: 'div[data-signature]' }],
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes(HTMLAttributes, { 'data-signature': '' }), 0],
});
