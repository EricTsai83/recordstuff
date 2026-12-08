/** The black window beneath a window moved over the whole display on macOS (window-full-screen.ts). */
import { BrowserWindow } from "electron";
import { BACKING_LEVEL, backingWindowOptions, type Backing } from "./window-full-screen";

/** Made hidden, above the menu bar and below the full-screen window's level, so only the window's rounded corners show it. */
export function makeBackingWindow(): Backing {
  const backing = new BrowserWindow(backingWindowOptions());
  backing.setAlwaysOnTop(true, BACKING_LEVEL);
  return backing;
}
