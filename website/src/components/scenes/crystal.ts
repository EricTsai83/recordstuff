/**
 * A low-poly crystal ball, the "keeps what it can" image: shared by the campsite island (which it encloses) and the
 * feature glyph, so the two read as one idea. A latitude/longitude sphere seen a little from above, each ring of
 * facets offset by half a facet; faces turned away are drawn faint behind what it holds, faces turned toward you in
 * front, lit from the upper left like everything else on the site.
 */
export type Crystal = { back: string; front: string };

const LIGHT = (() => {
  const l = [-0.55, 0.6, 0.58];
  const n = Math.hypot(...l);
  return l.map((c) => c / n);
})();

export function crystal(cx: number, cy: number, r: number, { rings = 5, around = 8, line = 1, fill = 0.13, edge = 0.2 } = {}): Crystal {
  const tilt = (18 * Math.PI) / 180;
  const point = (lat: number, lon: number): [number, number, number] => {
    const [la, lo] = [(lat * Math.PI) / 180, (lon * Math.PI) / 180];
    const [x, y, z] = [Math.cos(la) * Math.cos(lo), Math.sin(la), Math.cos(la) * Math.sin(lo)];
    return [x, y * Math.cos(tilt) - z * Math.sin(tilt), y * Math.sin(tilt) + z * Math.cos(tilt)];
  };
  const back: string[] = [];
  const front: string[] = [];
  for (let i = 0; i < rings; i++) {
    const [lat0, lat1] = [-90 + (180 * i) / rings, -90 + (180 * (i + 1)) / rings];
    for (let j = 0; j < around; j++) {
      const lon0 = (j * 360) / around + (i % 2 ? 180 / around : 0);
      const lon1 = lon0 + 360 / around;
      const corners = [point(lat0, lon0), point(lat0, lon1), point(lat1, lon1), point(lat1, lon0)];
      // At a pole two corners meet: keep the facet a triangle.
      const face = corners.filter((p, k) => k === 0 || Math.hypot(p[0] - corners[k - 1][0], p[1] - corners[k - 1][1], p[2] - corners[k - 1][2]) > 1e-6);
      const centre = [0, 1, 2].map((k) => face.reduce((sum, p) => sum + p[k], 0) / face.length);
      const length = Math.hypot(...centre);
      const normal = centre.map((c) => c / length);
      const points = face.map(([x, y]) => `${(cx + r * x).toFixed(1)},${(cy - r * y).toFixed(1)}`).join(" ");
      if (normal[2] >= 0) {
        const lit = Math.max(0, normal.reduce((sum, c, k) => sum + c * LIGHT[k], 0));
        front.push(`<polygon points="${points}" fill="rgba(214,228,255,${(0.025 + fill * lit).toFixed(3)})" stroke="rgba(235,242,255,${edge})" stroke-width="${line}" stroke-linejoin="round"/>`);
      } else {
        back.push(`<polygon points="${points}" fill="rgba(214,228,255,0.03)" stroke="rgba(235,242,255,${(edge * 0.35).toFixed(2)})" stroke-width="${line}" stroke-linejoin="round"/>`);
      }
    }
  }
  const rim = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(235,242,255,${edge + 0.02})" stroke-width="${line * 1.2}"/>`;
  return { back: back.join(""), front: front.join("") + rim };
}
