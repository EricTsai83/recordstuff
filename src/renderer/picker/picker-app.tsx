import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isPickerView, windowAt, type PickerView, type PickerWindow } from "../../shared/picker";

declare global {
  interface Window {
    picker?: import("../../shared/picker").PickerBridge;
  }
}

const MARGIN = 8;

/**
 * Where the card sits (2026-12-01, the maintainer's choice after the desktop round, as macOS's own window picker): at
 * the centre of the window under the pointer, and always wholly inside the display, so a window past an edge or too
 * small for it still shows the whole card.
 */
export function cardPosition(window: PickerWindow, card: { width: number; height: number }, viewport: { width: number; height: number }): { left: number; top: number } {
  const clamp = (value: number, size: number, room: number): number => Math.max(MARGIN, Math.min(value, room - size - MARGIN));
  return {
    left: clamp(window.x + (window.width - card.width) / 2, card.width, viewport.width),
    top: clamp(window.y + (window.height - card.height) / 2, card.height, viewport.height),
  };
}

/**
 * The picker over one display (plan 103, D3; the card since 2026-12-01): the window under the pointer outlined with
 * rounded corners (no glow since 2026-12-02), and at its centre a card with its title and app, Click to record, Esc to
 * cancel and, for a browser, the hint to drag a tab out. A click anywhere on the window picks it, the card included (2026-12-02, the
 * maintainer's choice after trying the card's button: the person has already chosen to pick a window, so one click is
 * enough, as macOS's own window screenshot). A click on the desktop picks nothing. Esc cancels (main also hears Esc, in
 * case this page cannot). Over the desktop, or once the pointer leaves for another display, nothing is drawn. While the
 * pointer is on the card, the window it belongs to stays the one shown, and a click there picks that window even where
 * the card, kept inside the display, lies over another one.
 */
export function PickerApp() {
  const [view, setView] = useState<PickerView | undefined>(undefined);
  const [hovered, setHovered] = useState<PickerWindow | undefined>(undefined);
  const card = useRef<HTMLDivElement>(null);
  // The window the card shows, read by the click without re-registering the listeners on every move.
  const shown = useRef<PickerWindow | undefined>(undefined);
  shown.current = hovered;
  const [placed, setPlaced] = useState<{ left: number; top: number } | undefined>(undefined);

  useEffect(() => {
    const stop = window.picker?.onShow((next) => { if (isPickerView(next)) setView(next); });
    // Told only once it listens: main shows the overlay on this, and gives up on a page that never says it.
    window.picker?.ready();
    return stop;
  }, []);
  useEffect(() => {
    const onCard = (event: Event): boolean => event.target instanceof Node && !!card.current?.contains(event.target);
    const move = (event: PointerEvent): void => {
      if (onCard(event)) return;
      setHovered(view ? windowAt(view.windows, { x: event.clientX, y: event.clientY }) : undefined);
    };
    // The pointer went to another display's overlay or off this one: this one no longer points at anything (review pass 1, F1).
    const leave = (): void => { setHovered(undefined); };
    const out = (event: MouseEvent): void => { if (!event.relatedTarget) setHovered(undefined); };
    // A primary click picks the window under it; on the card, the card's window. Keys never pick: with several displays
    // they reach the overlay that had focus, not the one pointed at (review of 2026-12-01). Esc cancels from any of
    // them, and main hears it too.
    // A click is a press and a release on the same window: a press on the desktop dragged onto a window picks nothing
    // (review pass 1).
    const under = (event: PointerEvent): PickerWindow | undefined =>
      onCard(event) ? shown.current : view ? windowAt(view.windows, { x: event.clientX, y: event.clientY }) : undefined;
    let pressed: number | undefined;
    const press = (event: PointerEvent): void => { pressed = event.button === 0 ? under(event)?.id : undefined; };
    const click = (event: PointerEvent): void => {
      const from = pressed;
      pressed = undefined;
      if (event.button !== 0 || from === undefined) return;
      const target = under(event);
      if (target?.id === from) window.picker?.pick(target.id);
    };
    const cancelPress = (): void => { pressed = undefined; };
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") window.picker?.cancel(); };
    document.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", leave);
    window.addEventListener("mouseout", out);
    window.addEventListener("blur", leave);
    document.addEventListener("pointerdown", press);
    document.addEventListener("pointerup", click);
    document.addEventListener("pointercancel", cancelPress);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
      window.removeEventListener("mouseout", out);
      window.removeEventListener("blur", leave);
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("pointerup", click);
      document.removeEventListener("pointercancel", cancelPress);
      document.removeEventListener("keydown", key);
    };
  }, [view]);
  useLayoutEffect(() => {
    const element = card.current;
    if (!hovered || !element) { setPlaced(undefined); return; }
    const box = element.getBoundingClientRect();
    setPlaced(cardPosition(hovered, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [hovered, view]);

  // Shown and announced as the overlay opens, whether or not a window is pointed at (issue #53).
  const banner = view && (
    <div className="picker-banner" role="status">
      {view.words.notice && <div className="picker-notice">{view.words.notice}</div>}
      <div>{view.words.keyboard}</div>
    </div>
  );
  if (!view || !hovered) return <div id="picker">{banner}</div>;
  const title = hovered.title.trim() || view.words.untitled;
  return (
    <div id="picker">
      {banner}
      <div className="picker-outline" data-window={hovered.id}
        style={{ left: hovered.x, top: hovered.y, width: hovered.width, height: hovered.height }} />
      <div ref={card} className="picker-card" role="dialog" aria-label={hovered.app ? `${title} — ${hovered.app}` : title}
        style={placed ?? { left: MARGIN, top: MARGIN, visibility: "hidden" }}>
        <div className="picker-title">{title}</div>
        {hovered.app && <div className="picker-app">{hovered.app}</div>}
        <div className="picker-click">{view.words.click}</div>
        <div className="picker-hint">{view.words.escape}</div>
        {hovered.browser && <div className="picker-hint picker-tab">{view.words.browserHint}</div>}
      </div>
    </div>
  );
}
