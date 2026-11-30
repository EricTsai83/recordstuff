import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isPickerView, windowAt, type PickerView, type PickerWindow } from "../../shared/picker";

declare global {
  interface Window {
    picker?: import("../../shared/picker").PickerBridge;
  }
}

const MARGIN = 8;

/**
 * Where the label sits: above the window's top-left when there is room, else inside its top-left corner, and always
 * wholly inside the display, so the app, the title and how to pick are never cut off (review pass 1, F2).
 */
export function labelPosition(window: PickerWindow, label: { width: number; height: number }, viewport: { width: number; height: number }): { left: number; top: number } {
  const wanted = { left: window.x + MARGIN, top: window.y - label.height - MARGIN >= MARGIN ? window.y - label.height - MARGIN : window.y + MARGIN };
  const clamp = (value: number, size: number, room: number): number => Math.max(MARGIN, Math.min(value, room - size - MARGIN));
  return { left: clamp(wanted.left, label.width, viewport.width), top: clamp(wanted.top, label.height, viewport.height) };
}

/**
 * The picker over one display (plan 103, step 3, D3): the window under the pointer outlined, with its app and title,
 * "click to record" and, for a browser, the hint to drag a tab out. A click picks it; Esc cancels (main also hears Esc,
 * in case this page cannot). Over the desktop, or once the pointer leaves for another display, nothing is drawn.
 */
export function PickerApp() {
  const [view, setView] = useState<PickerView | undefined>(undefined);
  const [hovered, setHovered] = useState<PickerWindow | undefined>(undefined);
  const label = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; top: number } | undefined>(undefined);

  useEffect(() => {
    const stop = window.picker?.onShow((next) => { if (isPickerView(next)) setView(next); });
    // Told only once it listens: main shows the overlay on this, and gives up on a page that never says it.
    window.picker?.ready();
    return stop;
  }, []);
  useEffect(() => {
    const move = (event: PointerEvent): void => { setHovered(view ? windowAt(view.windows, { x: event.clientX, y: event.clientY }) : undefined); };
    // The pointer went to another display's overlay or off this one: this one no longer points at anything (review pass 1, F1).
    const leave = (): void => { setHovered(undefined); };
    const out = (event: MouseEvent): void => { if (!event.relatedTarget) setHovered(undefined); };
    const click = (event: PointerEvent): void => {
      if (event.button !== 0 || !view) return;
      const target = windowAt(view.windows, { x: event.clientX, y: event.clientY });
      if (target) window.picker?.pick(target.id);
    };
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") window.picker?.cancel(); };
    document.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", leave);
    window.addEventListener("mouseout", out);
    window.addEventListener("blur", leave);
    document.addEventListener("pointerup", click);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
      window.removeEventListener("mouseout", out);
      window.removeEventListener("blur", leave);
      document.removeEventListener("pointerup", click);
      document.removeEventListener("keydown", key);
    };
  }, [view]);
  useLayoutEffect(() => {
    const element = label.current;
    if (!hovered || !element) { setPlaced(undefined); return; }
    const box = element.getBoundingClientRect();
    setPlaced(labelPosition(hovered, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [hovered, view]);

  if (!view || !hovered) return <div id="picker" aria-hidden="true" />;
  const title = hovered.title.trim() || view.words.untitled;
  return (
    <div id="picker">
      <div className="picker-outline" data-window={hovered.id}
        style={{ left: hovered.x, top: hovered.y, width: hovered.width, height: hovered.height }} />
      <div ref={label} className="picker-label" role="status"
        style={placed ?? { left: MARGIN, top: MARGIN, visibility: "hidden" }}>
        <div className="picker-title">{hovered.app ? `${hovered.app} — ${title}` : title}</div>
        <div className="picker-hint">{view.words.click} · {view.words.escape}</div>
        {hovered.browser && <div className="picker-hint">{view.words.browserHint}</div>}
      </div>
    </div>
  );
}
