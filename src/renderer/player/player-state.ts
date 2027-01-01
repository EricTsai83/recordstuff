/** Where a video is and what it does. */
export interface PlaybackState {
  /** Seconds from the start. */
  time: number;
  playing: boolean;
  /** 0 to 1. */
  volume: number;
  muted: boolean;
}

export function playbackOf(video: HTMLVideoElement): PlaybackState {
  return {
    time: video.currentTime || 0,
    playing: !video.paused && !video.ended,
    volume: video.volume,
    muted: video.muted,
  };
}
