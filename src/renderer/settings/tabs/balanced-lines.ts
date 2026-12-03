/**
 * Where the Studio's sources start a new line (2026-12-03, the maintainer's request: in a narrow Studio the microphone
 * alone was left on a second line). All on one line while they fit; otherwise as few lines as fit, their counts at
 * most one apart and none holding one source while another holds more (six as three and three, then two, two and two,
 * then one a line; seven as four and three, then three, two and two). Where lines must differ, the fuller ones come
 * first, as far as the widths allow.
 * `widths` are each source's own width, `room` the line's and `gap` the space between two sources, all in CSS px and
 * unrounded.
 * Answers the indexes that start a line after the first.
 */
export function balancedLines(widths: readonly number[], room: number, gap: number): number[] {
  const count = widths.length;
  // No allowance (review S1): the browser wraps a line a fraction of a pixel too wide, so one taken here would wrap.
  const fits = (start: number, size: number): boolean =>
    widths.slice(start, start + size).reduce((sum, width) => sum + width, 0) + gap * (size - 1) <= room;
  for (let lines = 1; lines <= count; lines += 1) {
    const base = Math.floor(count / lines);
    const fuller = count % lines;
    // A source alone on a line beside lines of two: not taken (the case this answers).
    if (base === 1 && fuller > 0) continue;
    for (const larger of choices(lines, fuller)) {
      const starts: number[] = [];
      let start = 0;
      let ok = true;
      for (let line = 0; line < lines && ok; line += 1) {
        const size = base + (larger.has(line) ? 1 : 0);
        ok = fits(start, size);
        start += size;
        if (line + 1 < lines) starts.push(start);
      }
      if (ok) return starts;
    }
  }
  // Not even one a line: each on its own, as wide as the line lets it be.
  return widths.map((_, index) => index).slice(1);
}

/** Every way to pick `take` of the lines `0..lines - 1`, the earliest lines first. */
function* choices(lines: number, take: number, from = 0): Generator<Set<number>> {
  if (take === 0) {
    yield new Set();
    return;
  }
  for (let line = from; line <= lines - take; line += 1) {
    for (const rest of choices(lines, take - 1, line + 1)) yield new Set([line, ...rest]);
  }
}
