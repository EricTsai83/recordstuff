/**
 * A recording's file name: the name it gets when the caller gives none (when Start was asked for, in local time), and the
 * ending that marks an editable recording. The user's own template is applied by the caller (`index.ts`).
 */
import { EDITABLE_MARKER } from "../../shared/versions";

/** `2026-09-11 14-30-00`, local time, safe on every file system. */
export function formatTimestamp(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`
  );
}

/**
 * The saved file's name for `stem`: `<stem>.mp4`, or for an editable recording `<stem>.recordstuff.mp4` (plan 100, D3),
 * so it is not taken for the video to send. The marker is only for people: the app knows an editable recording by the
 * description inside it, never by its name.
 */
export function savedName(stem: string, editable: boolean | undefined): string {
  return `${stem}${editable ? EDITABLE_MARKER : ""}.mp4`;
}
