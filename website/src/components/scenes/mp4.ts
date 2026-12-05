/**
 * An MP4 as the site draws it: a tiny frame of the walkthrough's night (sky, a ridge with a shaded side, the moon) in a
 * thin frame, 17 × 18 units, optionally turned. One drawing for every MP4 on the home page (the folder glyph, the crystal
 * ball glyph and the campsite island's crate), so they read as the same files. Two palettes: the deep night for a file
 * at the back, a lighter dusk with a bright edge for the one in front.
 */
export type Night = { sky: string; ridge: string; shade: string; edge: string };
export const backFile: Night = { sky: "#10131c", ridge: "#1d2333", shade: "#171c2a", edge: "#3a4256" };
export const frontFile: Night = { sky: "#2b3a5c", ridge: "#4a5f8a", shade: "#3b4d74", edge: "#c9d3e6" };
const MOON = "#f8eed3";

const poly = (points: string, fill: string): string => `<polygon points="${points}" fill="${fill}"/>`;

/** The file with its top-left corner at (x, y), turned by `turn` degrees about its centre; the moon sits at (mx, my). */
export function mp4(x: number, y: number, turn: number, night: Night, [mx, my]: [number, number]): string {
  return `<g transform="rotate(${turn} ${x + 8} ${y + 9})">` +
    poly(`${x},${y} ${x + 17},${y} ${x + 17},${y + 18} ${x},${y + 18}`, night.sky) +
    poly(`${x},${y + 11} ${x + 5},${y + 7} ${x + 10},${y + 10} ${x + 17},${y + 5} ${x + 17},${y + 18} ${x},${y + 18}`, night.ridge) +
    poly(`${x + 10},${y + 10} ${x + 17},${y + 5} ${x + 17},${y + 18} ${x + 11},${y + 18}`, night.shade) +
    poly(`${mx},${my} ${mx + 3},${my} ${mx + 3},${my + 3} ${mx},${my + 3}`, MOON) +
    `<polygon points="${x},${y} ${x + 17},${y} ${x + 17},${y + 18} ${x},${y + 18}" fill="none" stroke="${night.edge}" stroke-width="0.8"/></g>`;
}
