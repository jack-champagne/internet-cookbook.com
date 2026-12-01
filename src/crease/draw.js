/**
 * Drawing one frame of the book: the pages at rest, or a turn in progress.
 *
 * Coordinates are "logical": forward is always to the right of the spine,
 * and a right-to-left book is mirrored as a whole when drawn. Turn geometry
 * is page-local (spine at x = 0, the page spans x ∈ [0, W], y ∈ [0, H]);
 * `book.toWorld` maps it onto either side of the spine.
 */

import { clamp, computeFold, dist, reflectionMatrix } from './geometry.js';
import { gutter, paper, pathOf, rectPoly } from './paint.js';

/** @typedef {import('./geometry.js').Point} Point */
/** @typedef {import('./geometry.js').Polygon} Polygon */
/** @typedef {import('./geometry.js').Fold} Fold */
/** @typedef {import('./paint.js').Rect} Rect */
/** @typedef {import('../crease.js').Book} Book */
/** @typedef {import('../crease.js').Turn} Turn */

/** Blur of the drop shadow under a folded flap. */
const FLAP_BLUR = 24;
/** A lifting board's drop shadow blurs from BOARD_BLUR to BOARD_BLUR + BOARD_LIFT_BLUR as it stands up. */
const BOARD_BLUR = 12;
const BOARD_LIFT_BLUR = 20;
/** A board is drawn as vertical strips, each scaled for fake perspective. */
const BOARD_STRIPS = 32;
/** How much taller a board's outer edge looks when standing up, toward the viewer. */
const BOARD_GROW = 0.08;
/** Overlap between neighbouring strips (px), hiding seams while turning. */
const STRIP_OVERLAP = 0.6;

/** Draw the current frame. @param {Book} book */
export function drawFrame(book) {
  const ctx = book.ctx;
  ctx.setTransform(book.dpr, 0, 0, book.dpr, 0, 0);
  ctx.clearRect(0, 0, book.width, book.height);
  if (book.rtl) {
    ctx.translate(book.width, 0);
    ctx.scale(-1, 1);
  }
  const t = book.turn;
  if (!t) {
    const v = book.visible();
    /** @type {[number, 1 | -1][]} */
    const resting = [];
    if (v.left != null) resting.push([v.left, -1]);
    if (v.right != null) resting.push([v.right, 1]);
    restingShadow(
      book,
      resting.map(([, side]) => rectPoly(book.rects[side])),
    );
    for (const [n, side] of resting) drawPage(book, n, book.rects[side]);
    return;
  }
  const pages = book.store,
    leafRect = book.rects[t.side],
    otherRect = book.rects[/** @type {1 | -1} */ (-t.side)];
  const fold = t.hard ? null : computeFold(book.W, book.H, book.held(), book.dragged());
  // Resting shadow: whatever lies flat on the table this frame. Where a side
  // has no page underneath, the leaf itself (or the part of it over that
  // side) is what lies there, so it must cast the resting shadow - otherwise
  // the shadow pops in when the turn ends and the static view takes over.
  /** @type {Polygon[]} */
  const resting = [];
  const toW = (/** @type {Polygon} */ poly) => poly.map((q) => book.toWorld(q, t.side));
  if (pages.has(t.opposite)) resting.push(rectPoly(otherRect));
  if (pages.has(t.under)) resting.push(rectPoly(leafRect));
  if (fold) {
    if (!pages.has(t.under) && fold.flat.length) resting.push(toW(fold.flat));
    if (!pages.has(t.opposite) && fold.flapFolded.length) resting.push(toW(fold.flapFolded));
  } else {
    const board = boardPose(book, t);
    if (!pages.has(board.over === t.side ? t.under : t.opposite)) resting.push(board.poly);
  }
  restingShadow(book, resting);
  if (pages.has(t.opposite)) drawPage(book, t.opposite, otherRect);
  if (pages.has(t.under)) drawPage(book, t.under, leafRect);
  if (fold) drawSoft(book, t, fold);
  else drawHard(book, t);
}

/** @param {Book} book @param {Polygon[]} polys */
function restingShadow(book, polys) {
  book.shadows.resting(book.ctx, polys, {
    color: book.opts.paperColor,
    alpha: book.opts.shadows.resting,
    pixelRatio: book.dpr,
  });
}

/**
 * Draw page n filling rect (paper if it isn't loaded yet, or if blank and
 * `blankAsPaper`), plus the gutter shading where it meets the spine.
 * @param {Book} book @param {number | null} n @param {Rect} rect @param {boolean} [blankAsPaper]
 */
function drawPage(book, n, rect, blankAsPaper = false) {
  const ctx = book.ctx;
  const src = book.raster(n, book.rtl);
  if (src) ctx.drawImage(src, rect.x, rect.y, rect.w, rect.h);
  else if (blankAsPaper || book.store.has(n)) {
    ctx.fillStyle = book.opts.paperColor;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  } else return;
  const strength = book.opts.shadows.gutter;
  if (Math.abs(rect.x - book.spineX) < 0.5) gutter(ctx, rect.x, 1, rect.y, rect.h, book.W, strength);
  else if (Math.abs(rect.x + rect.w - book.spineX) < 0.5)
    gutter(ctx, rect.x + rect.w, -1, rect.y, rect.h, book.W, strength);
}

/**
 * A paper page folding along a crease: the part still flat, and the folded
 * flap showing the page's back, with shading for the curl.
 * @param {Book} book @param {Turn} t @param {Fold} g
 */
function drawSoft(book, t, g) {
  const ctx = book.ctx,
    s = t.side,
    W = book.W,
    H = book.H,
    sh = book.opts.shadows;
  const toW = (/** @type {Point} */ q) => book.toWorld(q, s);
  const flat = g.flat.map(toW),
    flap = g.flap.map(toW),
    folded = g.flapFolded.map(toW);
  const mid = toW(g.mid),
    n = { x: s * g.normal.x, y: g.normal.y };
  // Must reach 0 at progress 0 and 1, where the frame has to match the
  // static book exactly; the gain keeps a small hover peel visibly shaded.
  const shade = book.opts.shading ? Math.min(1, 2.5 * Math.sin(Math.PI * g.progress)) : 0;
  const leafRect = book.rects[s],
    otherRect = book.rects[/** @type {1 | -1} */ (-s)];

  // Shadow the lifted flap casts on the uncovered page *and* the table just
  // beyond it. Clipping to the page alone stopped the shadow dead at the
  // page edge, so the edge looked lighter than the shaded paper beside it.
  if (shade && flap.length) {
    // Fade over a minimum distance: tying it to the flap's depth alone made
    // a small fold's whole uncovered corner sit at full darkness.
    const L = clamp(g.depth, W * 0.15, W * 0.3);
    const gr = ctx.createLinearGradient(mid.x, mid.y, mid.x + n.x * L, mid.y + n.y * L);
    gr.addColorStop(0, `rgba(0,0,0,${sh.crease * shade})`);
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    // On the page: crisp, starting exactly at the crease.
    ctx.save();
    pathOf(ctx, flap);
    ctx.clip();
    ctx.fillStyle = gr;
    ctx.fillRect(leafRect.x, leafRect.y, W, H);
    ctx.restore();
    book.shadows.table(ctx, g, toW, { W, H, padding: book.top, from: mid, dir: n, L, alpha: sh.crease * shade });
  }

  // The part of the leaf that stays flat.
  if (flat.length) {
    ctx.save();
    pathOf(ctx, flat);
    ctx.clip();
    drawPage(book, t.front, leafRect);
    ctx.restore();
  }

  if (folded.length) {
    // The flap: drop shadow, then the back of the page. The back is laid out
    // as it will rest on the other side of the spine; mirroring through the
    // spine and then through the crease carries it onto the folded flap.
    paper(ctx, [folded], { color: book.opts.paperColor, alpha: sh.flap * shade, blur: FLAP_BLUR });
    ctx.save();
    pathOf(ctx, folded);
    ctx.clip();
    ctx.transform(...reflectionMatrix(mid, n));
    ctx.transform(...reflectionMatrix({ x: book.spineX, y: 0 }, { x: 1, y: 0 }));
    drawPage(book, t.back, otherRect, true);
    ctx.restore();

    // Curvature hint on the flap: dark in the crease, a soft highlight, then flat.
    if (shade) {
      const L = Math.max(g.depth, 1);
      const gr = ctx.createLinearGradient(mid.x, mid.y, mid.x - n.x * L, mid.y - n.y * L);
      gr.addColorStop(0, `rgba(0,0,0,${sh.curl * shade})`);
      gr.addColorStop(0.15, `rgba(255,255,255,${sh.highlight * shade})`);
      gr.addColorStop(0.55, 'rgba(255,255,255,0)');
      gr.addColorStop(1, `rgba(0,0,0,${sh.far * shade})`);
      ctx.save();
      pathOf(ctx, folded);
      ctx.clip();
      ctx.fillStyle = gr;
      ctx.fillRect(book.spineX - 2 * W, book.top - H, 4 * W, 3 * H);
      ctx.restore();
    }
  }
  if (book.opts.debug) drawFoldGuides(book, g, s);
}

/**
 * Pose of a rigid board turning about the spine: the cosine of its opening
 * angle and its sine, which side of the spine it's over, how much taller its
 * outer edge looks, and its outline on the canvas.
 * @param {Book} book @param {Turn} t
 */
function boardPose(book, t) {
  const W = book.W,
    H = book.H;
  const c = clamp(book.dragged().x / W, -1, 1);
  const sinA = Math.sqrt(1 - c * c);
  const over = c >= 0 ? t.side : -t.side;
  const grow = BOARD_GROW * sinA;
  const x1 = book.spineX + over * W * Math.abs(c);
  const poly = [
    { x: book.spineX, y: book.top },
    { x: x1, y: book.top - (H * grow) / 2 },
    { x: x1, y: book.top + H + (H * grow) / 2 },
    { x: book.spineX, y: book.top + H },
  ];
  return { c, sinA, over, grow, poly };
}

/**
 * A rigid board: rotates about the spine, drawn foreshortened with fake
 * perspective as strips that grow taller toward its outer edge.
 * @param {Book} book @param {Turn} t
 */
function drawHard(book, t) {
  const ctx = book.ctx,
    H = book.H,
    sh = book.opts.shadows;
  const { c, sinA, over: side, grow, poly } = boardPose(book, t);
  const n = c >= 0 ? t.front : t.back;
  const w = book.W * Math.abs(c);
  // Extra shadow while lifted; zero when flat (the resting pass covers that).
  paper(ctx, [poly], {
    color: book.opts.paperColor,
    alpha: sh.board * sinA,
    blur: BOARD_BLUR + BOARD_LIFT_BLUR * sinA,
  });

  const src = book.raster(n, (side === -1) !== book.rtl);
  // Strip edges sit on device pixels: two anti-aliased clip edges meeting
  // inside a pixel leave it partly uncovered, and the page below shows
  // through as a faint line. The spine and outer edge stay exact.
  const edge = (/** @type {number} */ u) =>
    u <= 0 || u >= 1 ? u * w : side * (Math.round((book.spineX + side * u * w) * book.dpr) / book.dpr - book.spineX);
  ctx.save();
  ctx.translate(book.spineX, 0);
  ctx.scale(side, 1);
  for (let i = 0; i < BOARD_STRIPS; i++) {
    const u0 = i / BOARD_STRIPS,
      u1 = (i + 1) / BOARD_STRIPS;
    const h = H * (1 + (grow * (u0 + u1)) / 2);
    const y = book.top + (H - h) / 2;
    const dx = edge(u0),
      dw = edge(u1) - dx + (i < BOARD_STRIPS - 1 ? STRIP_OVERLAP : 0);
    if (src) {
      // Draw the whole page scaled to this strip's height, clipped to the
      // strip. Sampling a source sub-rectangle instead would resample edges
      // differently from a single draw, so the board would shimmer and not
      // match the flat page when it lands.
      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, y, dw, h);
      ctx.clip();
      ctx.drawImage(src, 0, y, w, h);
      ctx.restore();
    } else {
      ctx.fillStyle = book.opts.paperColor;
      ctx.fillRect(dx, y, dw, h);
    }
  }
  gutter(ctx, 0, 1, book.top, H, w, sh.gutter); // same binding shade a resting page has
  ctx.restore();
  // Turning away from the light: darker toward the outer edge. One fill over
  // the whole board - per-strip fills double up where strips overlap.
  const k = book.opts.shading ? (1 - Math.abs(c)) * sh.boardShade : 0;
  if (k > 0.001 && w > 0.5) {
    const gr = ctx.createLinearGradient(book.spineX, 0, poly[1].x, 0);
    gr.addColorStop(0, `rgba(0,0,0,${0.4 * k})`);
    gr.addColorStop(1, `rgba(0,0,0,${k})`);
    ctx.fillStyle = gr;
    pathOf(ctx, poly);
    ctx.fill();
  }
}

/**
 * Debug overlay for a paper turn: the discs that keep the page attached at
 * the spine ends, the crease, the held point (green) and the dragged point
 * (red).
 * @param {Book} book @param {Fold} g @param {1 | -1} side
 */
function drawFoldGuides(book, g, side) {
  const ctx = book.ctx;
  const topEnd = { x: book.spineX, y: book.top },
    botEnd = { x: book.spineX, y: book.top + book.H };
  const sW = book.toWorld(book.held(), side),
    pW = book.toWorld(g.point, side);
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = '#888';
  for (const c of [topEnd, botEnd]) {
    ctx.beginPath();
    ctx.arc(c.x, c.y, dist(c, sW), 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  if (g.flap.length) {
    const m = book.toWorld(g.mid, side),
      d = { x: -g.normal.y * side, y: g.normal.x };
    ctx.strokeStyle = 'crimson';
    ctx.beginPath();
    ctx.moveTo(m.x - d.x * 2000, m.y - d.y * 2000);
    ctx.lineTo(m.x + d.x * 2000, m.y + d.y * 2000);
    ctx.stroke();
  }
  for (const [q, col] of /** @type {[Point, string][]} */ ([
    [sW, '#3a3'],
    [pW, '#d33'],
  ])) {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(q.x, q.y, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
