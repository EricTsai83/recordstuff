/** The recording clock and the real editor video's media clock share one chapter timeline. */
export function startWorkflow(root: HTMLElement): void {
  const chapters = [...root.querySelectorAll<HTMLButtonElement>('[data-chapter]')];
  const fills = chapters.map(chapter => chapter.querySelector<HTMLElement>('[data-chapter-progress]')!);
  const toggle = root.querySelector<HTMLButtonElement>('[data-toggle]')!;
  const playIcon = root.querySelector<HTMLElement>('[data-play-icon]')!;
  const pauseIcon = root.querySelector<HTMLElement>('[data-pause-icon]')!;
  const panels = [...root.querySelectorAll<HTMLElement>('[data-chapter-panel]')];
  const status = root.querySelector<HTMLElement>('[data-stage-status]')!;
  const scene = root.querySelector<HTMLElement>('[data-scene-frame]')!;
  const video = root.querySelector<HTMLVideoElement>('[data-edit-video]')!;
  const names = ['Record', 'Trim'];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // The story's clock runs once 40% of the frame itself is on screen, not merely the chapter tabs above it, so a visitor
  // still reading the hero on a short phone does not miss the opening steps.
  const SHOWN = 0.4;
  const frame = root.querySelector<HTMLElement>('.workflow-stage') ?? root;
  const bounds = frame.getBoundingClientRect();
  const viewport = root.ownerDocument.defaultView;
  const shownHeight = viewport ? Math.min(bounds.bottom, viewport.innerHeight) - Math.max(bounds.top, 0) : 0;
  const initiallyVisible = !!viewport && bounds.width > 0 && bounds.height > 0
    && bounds.right > 0 && bounds.left < viewport.innerWidth && shownHeight >= bounds.height * SHOWN;
  let stage = 0, elapsed = 0, last = 0, visible = initiallyVisible, paused = reduced.matches;
  let request = 0, playRequest = 0, pending: number | null = null, videoWanted = false, error = '';
  let artwork: Animation[] = [];
  let recordClock: Animation | undefined;
  let duration = 27000;
  const editDuration = (): number => Number.isFinite(video.duration) ? video.duration * 1000 : 12967;
  // Resolve readiness before replacing the outgoing panel. On failure keep its last painted frame.
  const editReady = new Promise<boolean>(resolve => {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) { resolve(true); return; }
    if (video.error) { resolve(false); return; }
    video.addEventListener('loadeddata', () => resolve(true), { once: true });
    video.addEventListener('error', () => resolve(false), { once: true });
  });
  const refreshArtwork = (): void => {
    artwork = scene.getAnimations({ subtree: true });
    artwork.forEach(animation => animation.pause());
    const lead = artwork.find(animation => (animation as CSSAnimation).animationName === 'ds-camera');
    recordClock = lead;
    const timing = lead?.effect?.getTiming().duration;
    if (typeof timing === 'number' && timing > 0) duration = timing;
    artwork.forEach(animation => {
      if (animation.effect?.getTiming().duration === duration) animation.effect.updateTiming({ iterations: 1, fill: 'both' });
    });
  };
  refreshArtwork();
  const draw = (): void => {
    const playing = !paused && visible && !document.hidden;
    const wantsVideo = stage === 1 && playing;
    if (wantsVideo !== videoWanted) {
      videoWanted = wantsVideo;
      const playingTicket = ++playRequest;
      if (wantsVideo) void video.play().catch(() => {
        // A pending play can be interrupted by a manual chapter change or by scrolling away.
        if (videoWanted && playingTicket === playRequest) { paused = true; videoWanted = false; }
      });
      else video.pause();
    }
    const time = stage === 0 ? elapsed : video.currentTime * 1000;
    const progress = stage === 0 ? [time / duration, 0] : [1, time / editDuration()];
    fills.forEach((fill, i) => {
      const value = `scaleX(${Math.max(0, Math.min(1, progress[i]))})`;
      if (fill.style.transform !== value) fill.style.transform = value;
    });
    chapters.forEach((chapter, i) => {
      if (i !== stage) chapter.removeAttribute('aria-current');
      else if (chapter.getAttribute('aria-current') !== 'step') chapter.setAttribute('aria-current', 'step');
    });
    const busy = String(pending !== null);
    if (root.getAttribute('aria-busy') !== busy) root.setAttribute('aria-busy', busy);
    // Let the browser interpolate transforms on its own timeline instead of seeking every animation each frame.
    const animateRecord = stage === 0 && playing && elapsed < duration;
    artwork.forEach(animation => {
      if (animateRecord && animation.playState !== 'running') animation.play();
      else if (!animateRecord && animation.playState === 'running') animation.pause();
    });
    const message = error || `${playing ? 'Playing' : 'Paused'} · ${names[stage]}`;
    if (status.textContent !== message) status.textContent = message;
    playIcon.hidden = playing;
    pauseIcon.hidden = !playing;
    const action = `${playing ? 'Pause' : 'Play'} demo`;
    if (toggle.getAttribute('aria-label') !== action) {
      toggle.setAttribute('aria-label', action);
      toggle.title = action;
    }
    root.dataset.stage = String(stage);
    root.dataset.playing = String(playing);
  };
  const choose = async (index: number): Promise<void> => {
    const ticket = ++request;
    pending = index;
    draw();
    // Do not clear or hide Record while the editor's first frame is still downloading/decoding.
    if (index === 1 && !await editReady) {
      if (ticket === request) { pending = null; paused = true; error = 'The editing demo could not load.'; draw(); }
      return;
    }
    if (ticket !== request) return;
    error = '';
    video.pause(); videoWanted = false;
    if (index === 1 && video.currentTime !== 0) {
      await new Promise<void>(resolve => {
        video.addEventListener('seeked', () => resolve(), { once: true });
        video.currentTime = 0;
      });
      if (ticket !== request) return;
    }
    pending = null;
    stage = index; elapsed = 0; last = 0;
    if (stage === 0) artwork.forEach(animation => { animation.currentTime = 0; });
    panels.forEach((panel, i) => {
      panel.toggleAttribute('data-active', i === stage);
      panel.inert = i !== stage;
      panel.setAttribute('aria-hidden', String(i !== stage));
    });
    draw();
  };
  const chooseManually = (index: number): void => {
    if (pending !== null || index < 0 || index >= panels.length || index === stage) return;
    void choose(index);
  };
  chapters.forEach((chapter, i) => chapter.addEventListener('click', () => { chooseManually(i); }));
  toggle.addEventListener('click', () => { paused = !paused && visible && !document.hidden; last = 0; draw(); });
  const onChapterKey = (event: Event): void => {
    const key = (event as KeyboardEvent).key;
    let target: number | undefined;
    if (key === 'ArrowRight') target = stage + 1;
    if (key === 'ArrowLeft') target = stage - 1;
    if (key === 'Home') target = 0;
    if (key === 'End') target = panels.length - 1;
    if (target === undefined) return;
    event.preventDefault();
    target = Math.max(0, Math.min(panels.length - 1, target));
    // Keyboard focus follows the chapter it asks for, as in a tab list; a pending switch ignores the request.
    if (pending === null) chapters[target].focus();
    chooseManually(target);
  };
  // The playback button was part of the old control group; it keeps the chapter keys.
  [root.querySelector('[role="group"]')!, toggle].forEach(target => target.addEventListener('keydown', onChapterKey));
  reduced.addEventListener('change', () => { paused = reduced.matches; refreshArtwork(); last = 0; draw(); });
  video.addEventListener('ended', () => { if (stage === 1) void choose(0); });
  new IntersectionObserver(entries => {
    const entry = entries[0];
    visible = entry.isIntersecting && (typeof entry.intersectionRatio === 'number' ? entry.intersectionRatio >= SHOWN : true);
    last = 0; draw();
  }, { threshold: [0, SHOWN] }).observe(frame);
  document.addEventListener('visibilitychange', () => { last = 0; draw(); });
  const tick = (now: number): void => {
    if (stage === 0 && !paused && visible && !document.hidden) {
      if (typeof recordClock?.currentTime === 'number') elapsed = Math.min(duration, recordClock.currentTime);
      else if (last) elapsed = Math.min(duration, elapsed + Math.min(now - last, 100));
      if (elapsed >= duration && pending !== 1) { void choose(1); }
    }
    last = now;
    draw();
    requestAnimationFrame(tick);
  };
  void choose(0);
  requestAnimationFrame(tick);
}
