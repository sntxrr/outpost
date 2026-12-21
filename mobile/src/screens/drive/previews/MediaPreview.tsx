import { useEvent } from 'expo';
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus, type AudioSource } from 'expo-audio';
import { useVideoPlayer, VideoView, type VideoSource } from 'expo-video';
import { FileVideo, Music, Pause, Play, RotateCcw, RotateCw, WifiOff } from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';

import { useTheme } from '@/theme';

import type { DriveItem } from '../drive-logic';
import type { DrivePreviewRenderProps } from '../preview-host';
import { DrivePreviewNeedsConnectionError, type DriveMediaSource } from './drive-file-source';
import { describePreviewError, useDriveMediaSource, useDrivePreviewMetadata, useDriveShare } from './preview-hooks';
import { useDrivePreviewEnv } from './preview-env';
import type { DrivePreviewMetadata } from './preview-kind';
import { PreviewButton, PreviewFrame, PreviewMessage } from './PreviewFrame';

export const AUDIO_SKIP_SECONDS = 15;

/** `m:ss` or `h:mm:ss`. */
export function formatPlaybackTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function toPlayerSource(source: DriveMediaSource): { uri: string; headers?: Record<string, string> } {
  return source.local ? { uri: source.uri } : { uri: source.uri, headers: source.headers };
}

/** Lock-screen title: the file's own tags first, then the file name without its extension. */
export function audioLockScreenMetadata(item: Pick<DriveItem, 'name'>, metadata?: Pick<DrivePreviewMetadata, 'audio'> | null) {
  const fallbackTitle = item.name.replace(/\.[^.]+$/u, '') || item.name;
  return {
    title: metadata?.audio?.title?.trim() || fallbackTitle,
    ...(metadata?.audio?.artist ? { artist: metadata.audio.artist } : {}),
    ...(metadata?.audio?.album ? { albumTitle: metadata.audio.album } : {}),
  };
}

function VideoStage({ source }: { readonly source: DriveMediaSource }) {
  const playerSource = useMemo<VideoSource>(() => toPlayerSource(source), [source]);
  const player = useVideoPlayer(playerSource, (created) => {
    created.play();
  });
  const { status, error } = useEvent(player, 'statusChange', { status: player.status });
  if (status === 'error') {
    return (
      <PreviewMessage
        tone="media"
        testID="drive-video-error"
        icon={<FileVideo size={44} color="#ffffff" strokeWidth={1.4} />}
        title="Couldn’t play this video"
        detail={error?.message ?? 'This device may not support its format. Share it to another app to play it.'}
      />
    );
  }
  return (
    <VideoView
      testID="drive-video-view"
      player={player}
      style={styles.fill}
      contentFit="contain"
      nativeControls
      fullscreenOptions={{ enable: true }}
      allowsPictureInPicture={false}
    />
  );
}

function AudioStage({ source, item, metadata }: { readonly source: DriveMediaSource; readonly item: DriveItem; readonly metadata?: DrivePreviewMetadata }) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const playerSource = useMemo<AudioSource>(() => toPlayerSource(source), [source]);
  const player = useAudioPlayer(playerSource, { updateInterval: 500 });
  const status = useAudioPlayerStatus(player);
  const lockScreen = useMemo(() => audioLockScreenMetadata(item, metadata), [item, metadata]);
  // Read when the audio session is ready, so tags that loaded meanwhile aren't lost.
  const lockScreenRef = useRef(lockScreen);
  const [trackWidth, setTrackWidth] = useState(0);

  useEffect(() => {
    lockScreenRef.current = lockScreen;
  }, [lockScreen]);

  // Keeps playing with the screen locked or the app in the background, with OS
  // lock-screen controls. One file at a time: no playlists.
  useEffect(() => {
    let active = true;
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    })
      .catch(() => undefined)
      .then(() => {
        if (!active) return;
        player.setActiveForLockScreen(true, lockScreenRef.current, { showSeekBackward: true, showSeekForward: true });
        player.play();
      });
    return () => {
      active = false;
      try {
        player.clearLockScreenControls();
      } catch {
        // The player may already be released.
      }
    };
  }, [player]);

  useEffect(() => {
    try {
      player.updateLockScreenMetadata(lockScreen);
    } catch {
      // Not active for the lock screen yet.
    }
  }, [lockScreen, player]);

  if (status.error) {
    return (
      <PreviewMessage
        testID="drive-audio-error"
        icon={<Music size={44} color={colors.textMuted} strokeWidth={1.4} />}
        title="Couldn’t play this file"
        detail={`${status.error.trim().replace(/[.!]?$/u, '.')} Share it to another app to play it.`}
        actions={
          <PreviewButton
            label="Try again"
            onPress={() => {
              player.replace(playerSource);
              player.play();
            }}
            testID="drive-audio-retry"
          />
        }
      />
    );
  }

  const duration = status.duration > 0 ? status.duration : 0;
  const progress = duration > 0 ? Math.min(1, status.currentTime / duration) : 0;
  const seekTo = (seconds: number) => {
    void player.seekTo(Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds));
  };
  const onTrackPress = (event: GestureResponderEvent) => {
    if (trackWidth > 0 && duration > 0) {
      seekTo((event.nativeEvent.locationX / trackWidth) * duration);
    }
  };

  const control = (id: string, label: string, icon: React.ReactNode, onPress: () => void, large = false) => (
    <Pressable
      testID={`drive-audio-${id}`}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={8}
      style={({ pressed }) => [
        large ? styles.playButton : styles.skipButton,
        {
          borderRadius: radii.pill,
          backgroundColor: large ? (pressed ? colors.accentHover : colors.accent) : pressed ? colors.bgHover : 'transparent',
        },
      ]}
    >
      {icon}
    </Pressable>
  );

  return (
    <View testID="drive-audio-player" style={[styles.audio, { padding: spacing.xl, gap: spacing.lg }]}>
      <View style={[styles.cover, { borderRadius: radii.md, backgroundColor: colors.bgSubtle, borderColor: colors.borderHairline }]}>
        <Music size={72} color={colors.textMuted} strokeWidth={1.2} />
      </View>
      <View style={styles.audioText}>
        <Text numberOfLines={2} style={[typography.heading, styles.center, { color: colors.textPrimary }]}>
          {lockScreen.title}
        </Text>
        {lockScreen.artist ? (
          <Text numberOfLines={1} style={[typography.secondary, styles.center, { color: colors.textSecondary }]}>
            {lockScreen.artist}
          </Text>
        ) : null}
      </View>
      <View style={styles.scrubber}>
        <Pressable
          testID="drive-audio-track"
          accessibilityRole="adjustable"
          accessibilityLabel="Playback position"
          accessibilityValue={{ min: 0, max: Math.round(duration), now: Math.round(status.currentTime) }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(event) =>
            seekTo(status.currentTime + (event.nativeEvent.actionName === 'increment' ? AUDIO_SKIP_SECONDS : -AUDIO_SKIP_SECONDS))
          }
          onLayout={(event: LayoutChangeEvent) => setTrackWidth(event.nativeEvent.layout.width)}
          onPress={onTrackPress}
          style={styles.trackHit}
        >
          <View style={[styles.track, { backgroundColor: colors.borderHairline, borderRadius: radii.pill }]}>
            <View style={[styles.trackFill, { width: `${progress * 100}%`, backgroundColor: colors.accent, borderRadius: radii.pill }]} />
          </View>
        </Pressable>
        <View style={styles.times}>
          <Text testID="drive-audio-elapsed" style={[typography.caption, { color: colors.textMuted }]}>
            {formatPlaybackTime(status.currentTime)}
          </Text>
          <Text testID="drive-audio-duration" style={[typography.caption, { color: colors.textMuted }]}>
            {duration > 0 ? formatPlaybackTime(duration) : '–:––'}
          </Text>
        </View>
      </View>
      <View style={[styles.controls, { gap: spacing.xl }]}>
        {control('back', `Back ${AUDIO_SKIP_SECONDS} seconds`, <RotateCcw size={26} color={colors.textPrimary} />, () =>
          seekTo(status.currentTime - AUDIO_SKIP_SECONDS),
        )}
        {control(
          'toggle',
          status.playing ? 'Pause' : 'Play',
          status.playing ? <Pause size={30} color={colors.accentFg} /> : <Play size={30} color={colors.accentFg} />,
          () => {
            if (status.playing) {
              player.pause();
            } else {
              if (status.didJustFinish || (duration > 0 && status.currentTime >= duration)) {
                void player.seekTo(0);
              }
              player.play();
            }
          },
          true,
        )}
        {control('forward', `Forward ${AUDIO_SKIP_SECONDS} seconds`, <RotateCw size={26} color={colors.textPrimary} />, () =>
          seekTo(status.currentTime + AUDIO_SKIP_SECONDS),
        )}
      </View>
    </View>
  );
}

/**
 * Audio and video previews. Both stream `/content` with HTTP `Range` and a Bearer header
 * (the native players send `Range` themselves), or play the `Available Offline` copy.
 */
export function MediaPreview({
  request,
  apiClient,
  isOffline,
  isAvailableOffline,
  itemActions,
  onClose,
  onOpenDetails,
  embedded = false,
  kind,
}: DrivePreviewRenderProps & { readonly kind: 'audio' | 'video' }) {
  const { item } = request;
  const env = useDrivePreviewEnv();
  const { theme } = useTheme();
  const metadata = useDrivePreviewMetadata(apiClient, item, isOffline);
  const media = useDriveMediaSource(env, item, isOffline);
  const share = useDriveShare(env, item, { etag: metadata.data?.etag ?? null, isOffline });
  const tone = kind === 'video' ? 'media' : 'canvas';
  const muted = tone === 'media' ? '#ffffff' : theme.colors.textMuted;

  let body: React.ReactNode;
  const source = media.query.data;
  if (media.query.isError) {
    const offline = media.query.error instanceof DrivePreviewNeedsConnectionError;
    body = (
      <PreviewMessage
        tone={tone}
        testID="drive-media-error"
        icon={offline ? <WifiOff size={44} color={muted} strokeWidth={1.4} /> : undefined}
        title={offline ? 'Not saved on this device' : 'Couldn’t play this file'}
        detail={describePreviewError(media.query.error)}
        actions={<PreviewButton label="Try again" onPress={media.retry} testID="drive-media-retry" />}
      />
    );
  } else if (!source) {
    body = <PreviewMessage tone={tone} busy title="Loading…" testID="drive-media-loading" />;
  } else if (kind === 'video') {
    body = <VideoStage source={source} />;
  } else {
    body = <AudioStage source={source} item={item} metadata={metadata.data} />;
  }

  return (
    <PreviewFrame
      item={item}
      tone={tone}
      onClose={onClose}
      onOpenDetails={onOpenDetails}
      onShare={share.share}
      shareBusy={share.busy}
      shareProgress={share.progressState}
      onCancelShare={share.cancel}
      isOffline={isOffline}
      isAvailableOffline={isAvailableOffline}
      itemActions={itemActions}
      notice={share.notice}
      embedded={embedded}
      testID={kind === 'video' ? 'drive-video-preview' : 'drive-audio-preview'}
    >
      {body}
    </PreviewFrame>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  center: {
    textAlign: 'center',
  },
  audio: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cover: {
    width: 200,
    height: 200,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  audioText: {
    alignSelf: 'stretch',
    alignItems: 'center',
    gap: 4,
  },
  scrubber: {
    alignSelf: 'stretch',
    maxWidth: 480,
    width: '100%',
    gap: 6,
  },
  trackHit: {
    paddingVertical: 12,
  },
  track: {
    height: 4,
    overflow: 'hidden',
  },
  trackFill: {
    height: 4,
  },
  times: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  playButton: {
    width: 68,
    height: 68,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skipButton: {
    width: 52,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
