import { Fragment } from 'react';
import { notePreviewTokens } from './preview-text';

export default function NotePreviewText({ markdown, title }: { markdown: string; title?: string }) {
  const tokens = notePreviewTokens(markdown, title);
  if (tokens.length === 0) return null;
  return (
    <span className="notes-preview">
      {tokens.map((token, index) =>
        token.kind === 'tag' ? (
          <span
            key={`${index}:${token.tag}`}
            className="tag-pill notes-preview-tag"
            data-size="compact"
            data-tag={token.tag}
          >
            {token.raw}
          </span>
        ) : (
          <Fragment key={index}>{token.text}</Fragment>
        ),
      )}
    </span>
  );
}
