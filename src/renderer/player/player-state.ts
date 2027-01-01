export const isPlaying = (video: HTMLVideoElement): boolean => !video.paused && !video.ended;
