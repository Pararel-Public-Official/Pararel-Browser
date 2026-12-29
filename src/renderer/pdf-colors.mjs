/* Pick a translated PDF block's ground and ink colours from
   the exact-colour histogram of the rendered block box
   ([{ r, g, b, n }, ...]).

   The ground is the most common colour (its bin's commonest
   exact colour, so white paper stays white instead of the
   greyish centroid antialiased pixels pull it to).

   The ink must be the CORE colour of the glyphs, not the
   antialiased edge colour: at reading sizes most ink pixels
   are edge pixels, so the commonest non-ground bin is a
   pale grey / pale pink and the whole translation looked
   washed out (black body text rendered light grey, a red
   notice rendered pink). Edge and core pixels of the same
   ink lie along the same direction away from the ground
   (white -> grey -> black, white -> pink -> red), so
   candidates are grouped by that direction, the group with
   the most ink mass wins (a small saturated accent inside a
   black paragraph does not), and within the group the
   farthest-from-ground colour with real pixel support is
   the core. An intentionally grey paragraph keeps its grey:
   its core really is grey, and no black pixels exist to
   pick. */
export function pickBlockColors(exact) {
  if (!exact || !exact.length) return null;
  const bins = new Map(); // coarse key -> { n, best }
  let sampled = 0;
  for (const e of exact) {
    sampled += e.n;
    const key = ((e.r >> 6) << 4) | ((e.g >> 6) << 2) | (e.b >> 6);
    let bin = bins.get(key);
    if (!bin) {
      bin = { n: 0, best: null };
      bins.set(key, bin);
    }
    bin.n += e.n;
    if (!bin.best || e.n > bin.best.n) bin.best = e;
  }
  const ground = [...bins.values()].sort((a, b) => b.n - a.n)[0].best;

  const groups = new Map(); // direction key -> { mass, colors }
  for (const e of exact) {
    const dr = e.r - ground.r;
    const dg = e.g - ground.g;
    const db = e.b - ground.b;
    const dist = Math.hypot(dr, dg, db);
    if (dist < 70) continue;
    const key =
      Math.round((dr / dist) * 2) + ',' +
      Math.round((dg / dist) * 2) + ',' +
      Math.round((db / dist) * 2);
    let group = groups.get(key);
    if (!group) {
      group = { mass: 0, colors: [] };
      groups.set(key, group);
    }
    group.mass += e.n * (dist / 441);
    group.colors.push({ r: e.r, g: e.g, b: e.b, n: e.n, dist });
  }
  let ink = null;
  let bestGroup = null;
  for (const group of groups.values()) {
    if (!bestGroup || group.mass > bestGroup.mass) bestGroup = group;
  }
  if (bestGroup) {
    /* Core = farthest colour in the winning direction that
       still has real support, so a stray dark figure pixel
       or compression artefact does not become the text
       colour, but the pale antialiased majority does not
       either. */
    const minSupport = Math.max(2, sampled * 0.00005);
    const byDist = bestGroup.colors.sort((a, b) => b.dist - a.dist);
    ink = byDist.find((c) => c.n >= minSupport) || byDist[0];
  }
  const css = (c) =>
    'rgb(' +
    Math.round(c.r) + ',' + Math.round(c.g) + ',' + Math.round(c.b) + ')';
  return { color: ink ? css(ink) : null, background: css(ground) };
}
