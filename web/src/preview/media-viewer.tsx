import { useState } from 'react';
import type { ReactNode } from 'react';
import type { components } from '../api/schema';
import './file-previewer.css';

export function MediaViewer({ href, metadata, poster, fallback }: {
  href: string;
  metadata: components['schemas']['PreviewDetails'];
  poster?: string;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <>
        {poster && (
          <div className="drive-lightbox-media">
            <img src={poster} alt="Video poster" className="drive-lightbox-image" />
          </div>
        )}
        {fallback}
      </>
    );
  }

  const audio = metadata.audio;
  const cover = audio?.cover_art;
  return (
    <div className="drive-lightbox-media">
      {metadata.handler === 'audio' ? (
        <div className="drive-audio-preview">
          {cover && (
            <img
              className="drive-audio-cover"
              src={`data:${cover.media_type};base64,${cover.data}`}
              alt="Embedded cover art"
            />
          )}
          {audio?.title && <p className="drive-audio-title"><bdi>{audio.title}</bdi></p>}
          {audio?.artist && <p><bdi>{audio.artist}</bdi></p>}
          {audio?.album && <p><bdi>{audio.album}</bdi></p>}
          <audio
            aria-label={`Audio player for ${metadata.name}`}
            controls
            preload="metadata"
            src={href}
            onError={() => setFailed(true)}
          />
        </div>
      ) : (
        <video
          aria-label={`Video player for ${metadata.name}`}
          className="drive-video-preview"
          controls
          playsInline
          preload="metadata"
          width={metadata.video?.width ?? 960}
          height={metadata.video?.height ?? 540}
          poster={poster}
          src={href}
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}
