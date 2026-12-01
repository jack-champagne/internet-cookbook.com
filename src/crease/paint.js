/**
 * Small canvas helpers shared by the renderer and the shadows.
 */

/** @typedef {import('./geometry.js').Point} Point */
/** @typedef {import('./geometry.js').Polygon} Polygon */
/** @typedef {{ x: number, y: number, w: number, h: number }} Rect */
/** @typedef {CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} Ctx */

/** Corners of an axis-aligned box, clockwise from top-left. @returns {Polygon} */
export const box = (
  /** @type {number} */ x0,
  /** @type {number} */ y0,
  /** @type {number} */ x1,
  /** @type {number} */ y1,
) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** @param {Rect} r */
export const rectPoly = (r) => box(r.x, r.y, r.x + r.w, r.y + r.h);

/** Add closed polygons to the current path (call beginPath first). @param {Ctx} ctx @param {Polygon[]} polys */
export function tracePolys(ctx, polys) {
  for (const poly of polys) {
    poly.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
    ctx.closePath();
  }
}

/** Start a new path of one closed polygon. @param {Ctx} ctx @param {Polygon} poly */
export function pathOf(ctx, poly) {
  ctx.beginPath();
  tracePolys(ctx, [poly]);
}

/**
 * Bounding box in device pixels of points under transform m.
 * @param {DOMMatrix} m @param {Point[]} points
 */
export function deviceBounds(m, points) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const q of points) {
    const dx = m.a * q.x + m.c * q.y + m.e,
      dy = m.b * q.x + m.d * q.y + m.f;
    x0 = Math.min(x0, dx);
    x1 = Math.max(x1, dx);
    y0 = Math.min(y0, dy);
    y1 = Math.max(y1, dy);
  }
  return { x0, y0, x1, y1 };
}

/**
 * Paper-coloured shapes with one soft drop shadow. All shapes go into a
 * single path so their shadows merge instead of darkening each other.
 * @param {Ctx} ctx @param {Polygon[]} polys
 * @param {{ color: string, alpha: number, blur: number }} look
 */
export function paper(ctx, polys, { color, alpha, blur }) {
  if (!polys.length || alpha <= 0.001) return;
  ctx.save();
  ctx.shadowColor = `rgba(0,0,0,${alpha})`;
  ctx.shadowBlur = blur;
  ctx.shadowOffsetY = 3;
  ctx.fillStyle = color;
  ctx.beginPath();
  tracePolys(ctx, polys);
  ctx.fill();
  ctx.restore();
}

/** How far the binding's shading reaches into a page, as a share of its width. */
const GUTTER_REACH = 0.07;

/**
 * Gutter shading: paper darkens as it curves into the binding. The band
 * starts at x0 and runs in direction `dir` (±1); `span` is the page width as
 * drawn.
 * @param {Ctx} ctx @param {number} x0 @param {number} dir @param {number} y @param {number} h
 * @param {number} span @param {number} strength
 */
export function gutter(ctx, x0, dir, y, h, span, strength) {
  const gw = span * GUTTER_REACH;
  if (gw < 0.5) return;
  const g = ctx.createLinearGradient(x0, 0, x0 + dir * gw, 0);
  g.addColorStop(0, `rgba(0,0,0,${strength})`);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(dir > 0 ? x0 : x0 - gw, y, gw, h);
}
