/**
 * A low-poly crystal ball, the "keeps what it can" image: shared by the campsite island (which floats inside it) and
 * that item's glyph, so the two read as one idea. Drawn over what it holds: a faceted outline, a volume that is lit at
 * the upper left and deepens toward the rim and the lower right, faint inner facets, the window's reflections on the
 * lit side, light passing through it low on the shaded side, a rim bright where the light falls, and a sparkle.
 * `ground` is the shadow it casts, with a bright spot where the glass focuses the light.
 */
type Point = [number, number];
const fmt = ([x, y]: Point): string => `${x.toFixed(1)},${y.toFixed(1)}`;

export function crystal(cx: number, cy: number, r: number, { id, sides = 18, facets = true }: { id: string; sides?: number; facets?: boolean }): string {
  const vertex = (i: number): Point => [cx + r * Math.cos((2 * Math.PI * i) / sides - Math.PI / 2), cy + r * Math.sin((2 * Math.PI * i) / sides - Math.PI / 2)];
  const outline = Array.from({ length: sides }, (_, i) => fmt(vertex(i))).join(" ");
  /** A band between two radii over an angle range (degrees, 0 = right, clockwise), as a faceted strip. */
  const band = (r1: number, r2: number, from: number, to: number, opacity: number, colour = "#ffffff", steps = 8): string => {
    const arc = (radius: number, a: number, b: number): Point[] =>
      Array.from({ length: steps + 1 }, (_, t) => {
        const angle = ((a + ((b - a) * t) / steps) * Math.PI) / 180;
        return [cx + radius * r * Math.cos(angle), cy + radius * r * Math.sin(angle)];
      });
    return `<polygon points="${[...arc(r1, from, to), ...arc(r2, to, from)].map(fmt).join(" ")}" fill="${colour}" fill-opacity="${opacity}"/>`;
  };
  // Every other inner facet, fanned from a point up and left of centre, a shade lighter on the lit side and darker on
  // the other; no edges drawn, so they read as cut glass rather than a frame.
  const inner = facets
    ? Array.from({ length: sides }, (_, i) => {
        if (i % 2) return "";
        const [a, b] = [vertex(i), vertex(i + 1)];
        const towardLight = ((a[0] + b[0]) / 2 - cx) * -0.62 + ((a[1] + b[1]) / 2 - cy) * -0.78 > 0;
        return `<polygon points="${fmt(a)} ${fmt(b)} ${fmt([cx - r * 0.12, cy - r * 0.16])}" fill="${towardLight ? "#ffffff" : "#0a0d16"}" fill-opacity="${towardLight ? 0.022 : 0.052}"/>`;
      }).join("")
    : "";
  const [hx, hy, s] = [cx - r * 0.46, cy - r * 0.52, r * 0.075];
  const sparkle = [[0, -1], [0.2, -0.2], [1, 0], [0.2, 0.2], [0, 1], [-0.2, 0.2], [-1, 0], [-0.2, -0.2]].map(([x, y]) => fmt([hx + x * s, hy + y * s])).join(" ");
  return `<defs>
<radialGradient id="${id}-vol" cx="0.36" cy="0.32" r="0.78"><stop offset="0" stop-color="#eaf1ff" stop-opacity="0.13"/><stop offset="0.45" stop-color="#c4d2ef" stop-opacity="0.04"/><stop offset="0.8" stop-color="#5a6a90" stop-opacity="0.16"/><stop offset="1" stop-color="#1a2034" stop-opacity="0.55"/></radialGradient>
<radialGradient id="${id}-core" cx="0.66" cy="0.72" r="0.55"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="0.7" stop-color="#05070d" stop-opacity="0.12"/><stop offset="1" stop-color="#05070d" stop-opacity="0.38"/></radialGradient>
<linearGradient id="${id}-rim" x1="0.12" y1="0.05" x2="0.88" y2="0.95"><stop offset="0" stop-color="#ffffff" stop-opacity="0.9"/><stop offset="0.45" stop-color="#c9d5ee" stop-opacity="0.25"/><stop offset="0.8" stop-color="#7e8db2" stop-opacity="0.35"/><stop offset="1" stop-color="#b7c6e8" stop-opacity="0.6"/></linearGradient>
<radialGradient id="${id}-hot" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#fff" stop-opacity="0.95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
</defs>
<polygon points="${outline}" fill="url(#${id}-vol)"/><polygon points="${outline}" fill="url(#${id}-core)"/>${inner}
${band(0.985, 0.93, 160, 300, 0.1)}${band(0.95, 0.84, 198, 262, 0.22)}${band(0.95, 0.89, 206, 244, 0.38, "#ffffff", 5)}${band(0.74, 0.66, 214, 236, 0.18, "#ffffff", 4)}
${band(0.94, 0.84, 25, 80, 0.16, "#cfdcff", 6)}${band(0.94, 0.9, 35, 65, 0.22, "#e6eeff", 4)}
<polygon points="${outline}" fill="none" stroke="url(#${id}-rim)" stroke-width="${Math.max(1, r / 80).toFixed(2)}" stroke-linejoin="round"/>
<ellipse cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" rx="${(r * 0.11).toFixed(1)}" ry="${(r * 0.07).toFixed(1)}" transform="rotate(-38 ${hx.toFixed(1)} ${hy.toFixed(1)})" fill="url(#${id}-hot)"/><polygon points="${sparkle}" fill="#fff" fill-opacity="0.9"/>`;
}

export function ground(cx: number, cy: number, r: number, id: string): string {
  const y = (cy + r * 1.1).toFixed(1);
  return `<defs><radialGradient id="${id}-shadow" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#000" stop-opacity="0.55"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient><radialGradient id="${id}-caustic" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#dfe8ff" stop-opacity="0.35"/><stop offset="1" stop-color="#dfe8ff" stop-opacity="0"/></radialGradient></defs>
<ellipse cx="${(cx + r * 0.12).toFixed(1)}" cy="${y}" rx="${(r * 0.75).toFixed(1)}" ry="${(r * 0.09).toFixed(1)}" fill="url(#${id}-shadow)"/><ellipse cx="${(cx + r * 0.28).toFixed(1)}" cy="${y}" rx="${(r * 0.2).toFixed(1)}" ry="${(r * 0.035).toFixed(1)}" fill="url(#${id}-caustic)"/>`;
}
