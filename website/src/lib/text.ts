/**
 * Escapes HTML and renders backtick spans as <code>, and a macOS shortcut such as ⇧⌘1 as one keycap per key (as
 * Help's running text writes them); used for step bodies authored in content/site.ts and for Help's table cells.
 */
export function renderInlineCode(body: string): string {
  return body
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/([⌃⌥⇧⌘]+[A-Za-z0-9,])([.,;:)]?)/g, (_, chord: string, mark: string) => keycaps(chord, mark));
}

/** One keycap per key, the chord kept on one line together with the punctuation right after it. */
export function keycaps(chord: string, mark = ""): string {
  return `<span class="keys">${[...chord].map((key) => `<kbd>${key}</kbd>`).join("")}${mark}</span>`;
}

/** A Help table cell: escaped text with shortcuts as keycaps and Chinese runs marked for a Chinese voice. */
export function renderCell(text: string): string {
  return renderInlineCode(text).replace(/(\p{Script=Han}+)/gu, '<span lang="zh-Hant">$1</span>');
}
