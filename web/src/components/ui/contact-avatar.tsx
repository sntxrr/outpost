import { UserRound } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import './contact-avatar.css';

function stripAvatarTag(raw: string): string {
  const text = raw.replace(/^ +/, '');
  let rest = text;
  if (text.startsWith('[') && text.includes(']')) rest = text.slice(text.indexOf(']') + 1);
  else if (text.startsWith('(') && text.includes(')')) rest = text.slice(text.indexOf(')') + 1);
  return rest.replace(/^[ !-/:-@[-`{-~“”‘’«»¡¿]+/, '') || text;
}

export function contactInitials(name: string): string | undefined {
  const words = stripAvatarTag(name)
    .split(/\s+/)
    .filter((word) => /^[\p{L}\p{N}]/u.test(word));
  if (!words.length) return undefined;
  const firstChar = (word = '') => (Array.from(word)[0] ?? '').toUpperCase();
  return words.length > 1 ? firstChar(words[0]) + firstChar(words.at(-1)) : firstChar(words[0]);
}

export function contactAvatarHue(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return (Math.abs(hash) % 12) * 30;
}

export function contactAvatarLook(id: string, name: string): {
  initials?: string;
  style: CSSProperties;
} {
  return {
    initials: contactInitials(name),
    style: { '--avatar-hue': contactAvatarHue(id) } as CSSProperties,
  };
}

/**
 * Shared round Contact avatar showing the Contact's photo when `src` is present
 * and loads cleanly, falling back to deterministic colored initials (or a
 * person icon when no letters exist) on absence or image load error.
 */
export function ContactAvatar({
  src,
  size,
  label,
  initials,
  style,
  className,
}: {
  src?: string;
  size: number;
  label?: string;
  initials?: string;
  style?: CSSProperties;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState('');
  const trimmedSrc = src?.trim() || '';
  const showPhoto = Boolean(trimmedSrc && failedSrc !== trimmedSrc);
  const source = showPhoto ? 'photo' : initials ? 'initials' : 'icon';
  const classes = className ? `contact-avatar ${className}` : 'contact-avatar';

  return (
    <span
      className={classes}
      data-avatar-source={source}
      data-initials={!showPhoto && initials ? '' : undefined}
      style={{ ...style, inlineSize: size, blockSize: size, fontSize: size * 0.4 }}
    >
      {showPhoto ? (
        <img
          key={trimmedSrc}
          src={trimmedSrc}
          alt={label ?? ''}
          width={size}
          height={size}
          draggable={false}
          onError={() => setFailedSrc(trimmedSrc)}
        />
      ) : initials ? (
        <span aria-hidden="true">{initials}</span>
      ) : (
        <UserRound size={size / 2} aria-hidden="true" />
      )}
    </span>
  );
}
