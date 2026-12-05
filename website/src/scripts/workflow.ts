/**
 * The hero's recording walkthrough: its CSS animations share one clock that runs while 40% of the frame is on screen,
 * the page is visible and the visitor has not paused it. At the end the last frame rests, then the story starts again.
 */

/*
 * The toggle's icon is one path that morphs between play and pause (after the play button at ui.ericts.com, with sharp
 * corners to match the site's facets): the triangle is two four-corner halves, the pause two bars, so the morph is a
 * straight blend of eight corners. 200 ms, cubic-bezier(0.65, 0, 0.35, 1); a second toggle carries on from mid-morph.
 */
type Shape = [number, number][][];
const PLAY: Shape = [[[7.5, 3], [7.5, 33], [17, 27.4], [17, 8.6]], [[17, 8.6], [17, 27.4], [33, 18], [33, 18]]];
const PAUSE: Shape = [[[8.5, 4.5], [8.5, 31.5], [15.5, 31.5], [15.5, 4.5]], [[20.5, 4.5], [20.5, 31.5], [27.5, 31.5], [27.5, 4.5]]];
/** The icon at `t` between play (0) and pause (1). */
export const toggleIconPath = (t: number): string => PLAY.map((half, h) => `M${half.map(([x, y], i) => {
  const [px, py] = PAUSE[h][i];
  return `${+(x + (px - x) * t).toFixed(2)} ${+(y + (py - y) * t).toFixed(2)}`;
}).join('L')}Z`).join('');
/** cubic-bezier(0.65, 0, 0.35, 1) at time `x`, by bisection on the curve's x. */
const easeInOut = (x: number): number => {
  const bezier = (t: number, a: number, b: number): number => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  let lo = 0, hi = 1;
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (bezier(mid, 0.65, 0.35) < x) lo = mid; else hi = mid; }
  return bezier((lo + hi) / 2, 0, 1);
};
const MORPH_MS = 200;

export function startWorkflow(root: HTMLElement): void {
  const toggle = root.querySelector<HTMLButtonElement>('[data-toggle]')!;
  const iconPath = toggle.querySelector<SVGPathElement>('[data-toggle-path]')!;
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
  // The icon's position between play (0) and pause (1), and the morph under way: it advances in the walkthrough's own
  // frame loop below. The target shows at once as data-icon (and in the action name).
  let morph = 1, morphFrom = 1, morphTarget = 1, morphStart = 0;
  const showIcon = (playing: boolean): void => {
    const target = playing ? 1 : 0;
    toggle.dataset.icon = playing ? 'pause' : 'play';
    if (target === morphTarget) return;
    morphFrom = morph; morphTarget = target; morphStart = performance.now();
    if (reduced.matches) stepIcon(morphStart + MORPH_MS);
  };
  const stepIcon = (now: number): void => {
    if (morph === morphTarget) return;
    const x = Math.min(1, Math.max(0, (now - morphStart) / MORPH_MS));
    morph = x >= 1 ? morphTarget : morphFrom + (morphTarget - morphFrom) * easeInOut(x);
    iconPath.setAttribute('d', toggleIconPath(morph));
  };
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
  // What was last applied, so a frame that changes nothing touches neither the animations nor the DOM: reading an
  // animation's playState or writing an attribute every frame makes the browser recalculate styles each time.
  let animating: boolean | undefined, shown: boolean | undefined, frameQueued = false;
  const draw = (): void => {
    const playing = !paused && visible && !document.hidden;
    // Let the browser interpolate transforms on its own timeline instead of seeking every animation each frame.
    const animate = playing && elapsed < duration;
    if (animate !== animating) {
      animating = animate;
      artwork.forEach(animation => { if (animate) animation.play(); else animation.pause(); });
    }
    showIcon(playing);
    if (playing !== shown) {
      shown = playing;
      status.textContent = playing ? 'Playing' : 'Paused';
      const action = `${playing ? 'Pause' : 'Play'} demo`;
      toggle.setAttribute('aria-label', action);
      toggle.title = action;
      root.dataset.playing = String(playing);
    }
    // The frame loop runs only while the story plays or rests, or the icon morphs.
    if (!frameQueued && (playing || morph !== morphTarget)) { frameQueued = true; requestAnimationFrame(tick); }
  };
  const restart = (): void => {
    elapsed = 0; rested = 0;
    artwork.forEach(animation => { animation.currentTime = 0; });
  };
  toggle.addEventListener('click', () => { paused = !paused && visible && !document.hidden; last = 0; draw(); });
  reduced.addEventListener('change', () => { paused = reduced.matches; refreshArtwork(); animating = false; last = 0; draw(); });
  new IntersectionObserver(entries => {
    const entry = entries[0];
    visible = entry.isIntersecting && (typeof entry.intersectionRatio === 'number' ? entry.intersectionRatio >= SHOWN : true);
    last = 0; draw();
  }, { threshold: [0, SHOWN] }).observe(frame);
  document.addEventListener('visibilitychange', () => { last = 0; draw(); });
  function tick(now: number): void {
    frameQueued = false;
    if (!paused && visible && !document.hidden) {
      const step = last ? Math.min(now - last, 100) : 0;
      if (elapsed < duration) {
        if (typeof clock?.currentTime === 'number') elapsed = Math.min(duration, clock.currentTime);
        else elapsed = Math.min(duration, elapsed + step);
      } else if ((rested += step) >= REST) restart();
      last = now;
    } else last = 0;
    stepIcon(now);
    draw();
  }
  draw();
}
