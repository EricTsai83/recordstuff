/**
 * The hero's recording walkthrough: its CSS animations share one clock that runs while 40% of the frame is on screen,
 * the page is visible and the visitor has not paused it. At the end the last frame rests, then the story starts again.
 */
export function startWorkflow(root: HTMLElement): void {
  const toggle = root.querySelector<HTMLButtonElement>('[data-toggle]')!;
  const playIcon = root.querySelector<HTMLElement>('[data-play-icon]')!;
  const pauseIcon = root.querySelector<HTMLElement>('[data-pause-icon]')!;
  const status = root.querySelector<HTMLElement>('[data-stage-status]')!;
  const scene = root.querySelector<HTMLElement>('[data-scene-frame]')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // The story's clock runs once 40% of the frame is on screen, so a visitor still reading the hero on a short phone does
  // not miss the opening steps.
  const SHOWN = 0.4;
  /** How long the finished story rests before it plays again. */
  const REST = 2500;
  const frame = root.querySelector<HTMLElement>('.workflow-stage') ?? root;
  const bounds = frame.getBoundingClientRect();
  const viewport = root.ownerDocument.defaultView;
  const shownHeight = viewport ? Math.min(bounds.bottom, viewport.innerHeight) - Math.max(bounds.top, 0) : 0;
  const initiallyVisible = !!viewport && bounds.width > 0 && bounds.height > 0
    && bounds.right > 0 && bounds.left < viewport.innerWidth && shownHeight >= bounds.height * SHOWN;
  let elapsed = 0, rested = 0, last = 0, visible = initiallyVisible, paused = reduced.matches;
  let artwork: Animation[] = [];
  let clock: Animation | undefined;
  let duration = 27000;
  const refreshArtwork = (): void => {
    artwork = scene.getAnimations({ subtree: true });
    artwork.forEach(animation => animation.pause());
    clock = artwork.find(animation => (animation as CSSAnimation).animationName === 'ds-camera');
    const timing = clock?.effect?.getTiming().duration;
    if (typeof timing === 'number' && timing > 0) duration = timing;
    artwork.forEach(animation => {
      if (animation.effect?.getTiming().duration === duration) animation.effect.updateTiming({ iterations: 1, fill: 'both' });
    });
  };
  refreshArtwork();
  const draw = (): void => {
    const playing = !paused && visible && !document.hidden;
    // Let the browser interpolate transforms on its own timeline instead of seeking every animation each frame.
    const animate = playing && elapsed < duration;
    artwork.forEach(animation => {
      if (animate && animation.playState !== 'running') animation.play();
      else if (!animate && animation.playState === 'running') animation.pause();
    });
    const message = playing ? 'Playing' : 'Paused';
    if (status.textContent !== message) status.textContent = message;
    playIcon.hidden = playing;
    pauseIcon.hidden = !playing;
    const action = `${playing ? 'Pause' : 'Play'} demo`;
    if (toggle.getAttribute('aria-label') !== action) {
      toggle.setAttribute('aria-label', action);
      toggle.title = action;
    }
    root.dataset.playing = String(playing);
  };
  const restart = (): void => {
    elapsed = 0; rested = 0;
    artwork.forEach(animation => { animation.currentTime = 0; });
  };
  toggle.addEventListener('click', () => { paused = !paused && visible && !document.hidden; last = 0; draw(); });
  reduced.addEventListener('change', () => { paused = reduced.matches; refreshArtwork(); last = 0; draw(); });
  new IntersectionObserver(entries => {
    const entry = entries[0];
    visible = entry.isIntersecting && (typeof entry.intersectionRatio === 'number' ? entry.intersectionRatio >= SHOWN : true);
    last = 0; draw();
  }, { threshold: [0, SHOWN] }).observe(frame);
  document.addEventListener('visibilitychange', () => { last = 0; draw(); });
  const tick = (now: number): void => {
    if (!paused && visible && !document.hidden) {
      const step = last ? Math.min(now - last, 100) : 0;
      if (elapsed < duration) {
        if (typeof clock?.currentTime === 'number') elapsed = Math.min(duration, clock.currentTime);
        else elapsed = Math.min(duration, elapsed + step);
      } else if ((rested += step) >= REST) restart();
    }
    last = now;
    draw();
    requestAnimationFrame(tick);
  };
  draw();
  requestAnimationFrame(tick);
}
