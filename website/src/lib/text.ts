/**
 * Escapes HTML and renders backtick spans as <code>, and a macOS shortcut such as ⇧⌘1 as one keycap per key (as
 * Help's running text writes them); used for step bodies authored in content/site.ts.
 */
export function renderInlineCode(body: string): string {
  return body
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/[⌃⌥⇧⌘]+[A-Za-z0-9,]/g, (keys) => [...keys].map((key) => `<kbd>${key}</kbd>`).join(""));
}
