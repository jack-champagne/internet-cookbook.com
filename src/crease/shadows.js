/**
 * The two expensive shadows, each drawn through offscreen canvases that are
 * kept between frames: the book's resting drop shadow, and the shadow a
 * lifted page casts on the table beyond its edges.
 */

import { clipHalfPlane } from './geometry.js';
import { box, deviceBounds, paper, tracePolys } from './paint.js';
import { context2d } from './pages.js';

/** @typedef {import('./geometry.js').Point} Point */
/** @typedef {import('./geometry.js').Polygon} Polygon */
/** @typedef {import('./geometry.js').Fold} Fold */

/** Blur of the resting shadow, and the room kept around it for the blur and offset (device px per CSS px). */
const RESTING_BLUR = 18;
const RESTING_MARGIN = 48;
/** The table shadow fades out over this distance from the page (px), at most half the padding. */
const TABLE_FADE = 14;
/** The table shadow is averaged over this many layers with tilted cuts, tapering it to a wedge; see table(). */
const TAPER_LAYERS = 12;
const TAPER = 5;

export class Shadows {
  constructor() {
    /** @type {{ key: string, canvas: HTMLCanvasElement, x: number, y: number } | null} */
    this._rest = null;
    /** @type {Record<string, HTMLCanvasElement>} */
    this._buffers = {};
  }

  /**
   * The book's resting drop shadow under `polys`, cached: it only changes
   * when what lies flat changes, but a blurred shadow is among the most
   * expensive things to draw. Cached at device resolution over its own
   * bounding box, and drawn before any page so it never spills onto a
   * neighbouring page.
   * @param {CanvasRenderingContext2D} ctx @param {Polygon[]} polys
   * @param {{ color: string, alpha: number, pixelRatio: number }} look
   */
  resting(ctx, polys, { color, alpha, pixelRatio }) {
    if (!polys.length) return;
    const m = ctx.getTransform();
    const key = [
      m.a,
      m.b,
      m.c,
      m.d,
      m.e,
      m.f,
      color,
      alpha,
      ...polys.flat().map((q) => `${q.x.toFixed(2)},${q.y.toFixed(2)}`),
    ].join('|');
    let cache = this._rest;
    if (!cache || cache.key !== key) {
      const margin = RESTING_MARGIN * pixelRatio;
      const b = deviceBounds(m, polys.flat());
      const x0 = Math.max(0, Math.floor(b.x0 - margin)),
        y0 = Math.max(0, Math.floor(b.y0 - margin)),
        x1 = Math.min(ctx.canvas.width, Math.ceil(b.x1 + margin)),
        y1 = Math.min(ctx.canvas.height, Math.ceil(b.y1 + margin));
      const c = cache?.canvas ?? document.createElement('canvas');
      c.width = Math.max(1, x1 - x0);
      c.height = Math.max(1, y1 - y0);
      const g = context2d(c);
      g.setTransform(m.a, m.b, m.c, m.d, m.e - x0, m.f - y0);
      paper(g, polys, { color, alpha, blur: RESTING_BLUR });
      cache = this._rest = { key, canvas: c, x: x0, y: y0 };
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(cache.canvas, cache.x, cache.y);
    ctx.restore();
  }

  /**
   * Shadow the lifted flap casts on the table just beyond the uncovered page
   * edges (the page itself is shaded separately, crisply from the crease).
   *  - Taper: zero reach where the crease meets an edge (the flap touches
   *    down there), growing along the edge as the flap rises - a wedge from
   *    that point. Averaged over layers whose cut is tilted about it.
   *  - Falloff with true distance from the page - perpendicular along edges,
   *    radial round corners - applied as a mask, so the shadow never ends in a
   *    hard line at the canvas border or a box at a corner.
   * Masking needs destination-in, hence the offscreen buffers.
   *
   * The fold is page-local; `toWorld` maps page-local points to the canvas.
   * The shadow is a gradient from `from` along `dir` over length L.
   * @param {CanvasRenderingContext2D} ctx @param {Fold} fold @param {(q: Point) => Point} toWorld
   * @param {{ W: number, H: number, padding: number, from: Point, dir: Point, L: number, alpha: number }} o
   */
  table(ctx, fold, toWorld, { W, H, padding, from, dir, L, alpha }) {
    const F = Math.min(TABLE_FADE, padding * 0.5);
    if (alpha <= 0.001 || F < 1) return;
    const m = ctx.getTransform();
    // Device-space box around the strips (the untilted cut covers every layer):
    // all offscreen work is confined to it instead of two full-canvas passes.
    const b = deviceBounds(m, tableReach(fold, W, H, 0, F).flat().map(toWorld));
    if (b.x0 === Infinity) return;
    const x0 = Math.max(0, Math.floor(b.x0) - 2),
      y0 = Math.max(0, Math.floor(b.y0) - 2),
      x1 = Math.min(ctx.canvas.width, Math.ceil(b.x1) + 2),
      y1 = Math.min(ctx.canvas.height, Math.ceil(b.y1) + 2);
    const bw = x1 - x0,
      bh = y1 - y0;
    if (bw <= 0 || bh <= 0) return;
    const begin = (/** @type {string} */ name) => {
      const c = this._buffer(name, bw, bh),
        x = context2d(c);
      x.setTransform(1, 0, 0, 1, 0, 0);
      x.globalCompositeOperation = 'source-over';
      x.globalAlpha = 1;
      x.clearRect(0, 0, bw, bh);
      x.save(); // restored after compositing: clips must not accumulate across frames
      x.beginPath();
      x.rect(0, 0, bw, bh);
      x.clip();
      x.setTransform(m.a, m.b, m.c, m.d, m.e - x0, m.f - y0); // the buffer's origin is the box's corner
      return /** @type {const} */ ([c, x]);
    };
    const fillPoly = (/** @type {CanvasRenderingContext2D} */ x, /** @type {Polygon} */ poly) => {
      x.beginPath();
      tracePolys(x, [poly.map(toWorld)]);
      x.fill();
    };

    // 1. Penumbra cone, shaded by distance from the crease like the page.
    const [buf, s] = begin('shadow');
    const gr = s.createLinearGradient(from.x, from.y, from.x + dir.x * L, from.y + dir.y * L);
    gr.addColorStop(0, `rgba(0,0,0,${alpha})`);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    s.fillStyle = gr;
    // Taper: a layer with tilt -t covers the band only where the shadow's reach
    // out from the page, u, is at most d / t, with d the distance along the
    // edge from the crease point. So the shadow is a wedge growing out of the
    // crease point - the flap touches down there and rises with d - reaching
    // the full fade width F at d = TAPER × F. Tilts are bunched near -TAPER so
    // the wedge's outer boundary stays fairly sharp; d < 0 (beside the flat
    // part of the page) is never covered, so the shadow never looks bigger.
    s.globalAlpha = 1 / TAPER_LAYERS;
    for (let i = 0; i < TAPER_LAYERS; i++) {
      const tilt = -TAPER * (0.6 + (0.4 * (i + 0.5)) / TAPER_LAYERS);
      s.beginPath();
      tracePolys(
        s,
        tableReach(fold, W, H, tilt, F).map((poly) => poly.map(toWorld)),
      );
      s.fill();
    }

    // 2. Distance-from-page mask: 1 at the edge, 0 at F.
    const [mask, k] = begin('mask');
    const falloff = (/** @type {CanvasGradient} */ gg) => {
      gg.addColorStop(0, '#000');
      gg.addColorStop(0.35, 'rgba(0,0,0,0.45)');
      gg.addColorStop(1, 'rgba(0,0,0,0)');
    };
    const ramp = (/** @type {Point} */ a, /** @type {Point} */ z, /** @type {Polygon} */ poly) => {
      const A = toWorld(a),
        Z = toWorld(z),
        gg = k.createLinearGradient(A.x, A.y, Z.x, Z.y);
      falloff(gg);
      k.fillStyle = gg;
      fillPoly(k, poly);
    };
    const round = (/** @type {Point} */ corner, /** @type {Polygon} */ poly) => {
      const C = toWorld(corner),
        gg = k.createRadialGradient(C.x, C.y, 0, C.x, C.y, F);
      falloff(gg);
      k.fillStyle = gg;
      fillPoly(k, poly);
    };
    ramp({ x: 0, y: 0 }, { x: 0, y: -F }, box(0, -F, W, 0));
    ramp({ x: 0, y: H }, { x: 0, y: H + F }, box(0, H, W, H + F));
    ramp({ x: W, y: 0 }, { x: W + F, y: 0 }, box(W, 0, W + F, H));
    round({ x: W, y: 0 }, box(W, -F, W + F, 0));
    round({ x: W, y: H }, box(W, H, W + F, H + F));

    // 3. Apply the mask and composite onto the book (clipped to the box).
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.globalAlpha = 1;
    s.globalCompositeOperation = 'destination-in';
    s.drawImage(mask, 0, 0, bw, bh, 0, 0, bw, bh);
    s.globalCompositeOperation = 'source-over';
    s.restore();
    k.restore();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(buf, 0, 0, bw, bh, x0, y0, bw, bh);
    ctx.restore();
  }

  /**
   * Offscreen canvas of at least w × h device pixels, reused across frames.
   * It only grows (resizing a canvas reallocates and clears it), and callers
   * use its top-left w × h region.
   * @param {string} name @param {number} w @param {number} h
   */
  _buffer(name, w, h) {
    const c = (this._buffers[name] ??= document.createElement('canvas'));
    if (c.width < w || c.height < h) {
      c.width = Math.max(c.width, Math.ceil(w));
      c.height = Math.max(c.height, Math.ceil(h));
    }
    return c;
  }
}

/**
 * Table area (page-local polygons) that the lifted flap shades: the bands
 * outside the page edges whose nearest page point is uncovered. Below the
 * bottom edge that's only right of where the crease meets it - not the
 * table beside the part of the page that still lies flat. Each band is cut
 * by the crease evaluated *on the edge*, which is affine within the band.
 * `tilt` leans that cut about the crease point by tilt × distance from the
 * page (negative narrows the shadow near the crease point), used to taper
 * the shadow into a wedge. The corner patches use the same tilted cut,
 * matching both neighbouring bands along their shared sides, so there are
 * no hard seams at corners. F is the bands' width.
 * @param {Fold} g @param {number} W @param {number} H @param {number} tilt @param {number} F
 * @returns {Polygon[]}
 */
export function tableReach(g, W, H, tilt, F) {
  const nx = Math.abs(g.normal.x),
    ny = Math.abs(g.normal.y);
  const side = (/** @type {number} */ x, /** @type {number} */ y) =>
    (x - g.mid.x) * g.normal.x + (y - g.mid.y) * g.normal.y;
  return [
    clipHalfPlane(box(0, -F, W, 0), (q) => side(q.x, 0) + tilt * -q.y * nx), // above the top edge
    clipHalfPlane(box(0, H, W, H + F), (q) => side(q.x, H) + tilt * (q.y - H) * nx), // below the bottom edge
    clipHalfPlane(box(W, 0, W + F, H), (q) => side(W, q.y) + tilt * (q.x - W) * ny), // beyond the outer edge
    clipHalfPlane(box(W, -F, W + F, 0), (q) => side(W, 0) + tilt * ((q.x - W) * ny - q.y * nx)), // outer-top corner
    clipHalfPlane(box(W, H, W + F, H + F), (q) => side(W, H) + tilt * ((q.x - W) * ny + (q.y - H) * nx)), // outer-bottom corner
  ].filter((p) => p.length);
}
