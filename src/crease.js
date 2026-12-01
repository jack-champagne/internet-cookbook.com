/**
 * crease.js — page-turning (flipbook) renderer for <canvas>.
 *
 * Model
 * -----
 * A turning page is folded along a single straight crease. The user holds a
 * point S on the page (a corner, or anywhere on the outer edge) and drags it
 * to P. The crease is the perpendicular bisector of S→P; everything on S's
 * side of it (the "flap") is reflected across the crease.
 *
 * The page is pinned along the spine. A spine end A stays on the flat side of
 * the crease exactly when |A − P| ≤ |A − S|, so "the page stays attached" is
 * the same as "P lies inside both discs centred on the spine ends, through S".
 * Dragging is constrained by projecting P onto that lens-shaped region.
 *
 * All geometry is done in a page-local frame: spine at x = 0, the page spans
 * x ∈ [0, W], y ∈ [0, H]. The renderer maps it onto either side of the spine.
 *
 * Modules
 * -------
 *   crease.js          Book: options, public API, turn state and animation
 *   crease/geometry.js the fold maths (pure)
 *   crease/draw.js     drawing a frame
 *   crease/shadows.js  the cached resting shadow and the table shadow
 *   crease/paint.js    small canvas helpers
 *   crease/pages.js    loading and rasterising pages
 *   crease/input.js    pointer and keyboard input
 */

import {
  dist,
  lerp,
  clamp,
  easeInOut,
  easeOut,
  cubicBezier,
  circleIntersections,
  clampToLens,
  clipHalfPlane,
  polygonArea,
  reflectionMatrix,
  computeFold,
} from './crease/geometry.js';
import { drawFrame } from './crease/draw.js';
import { Input, reducedMotion } from './crease/input.js';
import { PageStore, context2d } from './crease/pages.js';
import { Shadows } from './crease/shadows.js';

// The geometry is part of crease.js's public API.
export {
  easeInOut,
  easeOut,
  cubicBezier,
  circleIntersections,
  clampToLens,
  clipHalfPlane,
  polygonArea,
  reflectionMatrix,
  computeFold,
};

/** @typedef {import('./crease/geometry.js').Point} Point */
/** @typedef {import('./crease/paint.js').Rect} Rect */
/** @typedef {import('./crease/pages.js').PageSource} PageSource */
/** @typedef {'forward' | 'backward'} Direction */

/**
 * A turn in progress (or possible): which leaf moves and what it reveals.
 * @typedef {object} Turn
 * @property {1 | -1} side         which side of the spine the leaf lies flat on (+1 right)
 * @property {number} front        page on the leaf's visible face
 * @property {number | null} back  its reverse (null: blank)
 * @property {number} under        page revealed beneath the leaf
 * @property {number | null} opposite  page across the spine
 * @property {number} next         the current page once the turn completes
 * @property {'turned' | 'flat'} commit  completing flips the leaf over, or lays it down
 * @property {boolean} [holdsFold] the pointer holds the crease rather than the corner
 * @property {Direction} dir
 * @property {boolean} hard        the leaf is a rigid board
 */

/**
 * @typedef {object} ShadowStrengths  shadow and shading strengths, 0-1 opacity
 * @property {number} resting    the book's drop shadow on the table
 * @property {number} crease     shadow the lifted flap casts by the crease, on page and table
 * @property {number} flap       drop shadow under the folded flap
 * @property {number} curl       dark band in the flap's crease
 * @property {number} highlight  light band where the flap curls toward the light
 * @property {number} far        slight darkening at the flap's far edge
 * @property {number} gutter     paper darkening into the binding
 * @property {number} board      drop shadow under a lifting hard cover
 * @property {number} boardShade a hard cover darkening as it turns away from the light
 */

/**
 * @typedef {object} Options
 * @property {PageSource[]} pages  image URL, image or canvas, or (ctx, width, height) => void
 * @property {number} pageWidth
 * @property {number} pageHeight
 * @property {'double' | 'single'} display
 * @property {'ltr' | 'rtl'} direction
 * @property {number[] | ((n: number) => boolean)} hard  pages that are rigid boards
 * @property {number} padding     canvas margin around the book (room for flaps and shadows)
 * @property {number} grabZone    px from the outer edge that starts a drag
 * @property {number} cornerSize  px from top/bottom that counts as a corner (hover peel)
 * @property {number} peelSize    how far a hovered corner lifts
 * @property {number} duration    ms for a full programmatic turn
 * @property {string} paperColor
 * @property {boolean} shading
 * @property {boolean} debug      draw the fold's construction lines
 * @property {((page: number) => void) | null} onTurn  after a turn completes or goTo() changes the page
 * @property {string} label       accessible name prefix, e.g. "Book, pages 4–5 of 8"
 * @property {number} keepPages   rasterised pages kept within this distance of the current page
 * @property {ShadowStrengths} shadows
 */

/** @typedef {Partial<Omit<Options, 'shadows'>> & { shadows?: Partial<ShadowStrengths> }} OptionsInput */

/** @type {Options} */
const DEFAULTS = {
  pages: [],
  pageWidth: 400,
  pageHeight: 520,
  display: 'double',
  direction: 'ltr',
  hard: [],
  padding: 32,
  grabZone: 48,
  cornerSize: 72,
  peelSize: 40,
  duration: 700,
  paperColor: '#fdfcf8',
  shading: true,
  debug: false,
  onTurn: null,
  label: 'Book',
  keepPages: 4,
  shadows: {
    resting: 0.22,
    crease: 0.25,
    flap: 0.18,
    curl: 0.22,
    highlight: 0.16,
    far: 0.05,
    gutter: 0.16,
    board: 0.35,
    boardShade: 0.32,
  },
};

/** How long a hover peel takes to lift fully (ms). */
const PEEL_TIME = 240;
/** A released corner arcs toward the middle of the page by this share of its height above or below it. */
const ARC_LIFT = 0.35;

/** Device pixels per CSS pixel, capped at 2 (sharper is not visible, and costs 4× the memory). */
const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1);

export class Book {
  /** @param {HTMLCanvasElement} canvas @param {OptionsInput} [options] */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = context2d(canvas);
    /** @type {Options} */
    this.opts = { ...DEFAULTS, ...options, shadows: { ...DEFAULTS.shadows, ...options.shadows } };
    this.dpr = pixelRatio();
    /** Page the reader is on (the spread is floor(current / 2) when double). */
    this.current = 1;
    /** The active turn, or null when the book is at rest. @type {Turn | null} */
    this.turn = null;
    /** The held point and the dragged point (already constrained), page-local. @type {Point | null} */
    this.start = null;
    /** @type {Point | null} */
    this.point = null;
    /** @type {'idle' | 'peel' | 'drag' | 'anim'} */
    this.mode = 'idle';
    this._raf = 0; // animation frame of a running animation
    this._pending = 0; // animation frame of a render requested by renderSoon()
    this._peelK = 0; // how far the hovered corner is lifted, 0-1
    this._peelTarget = 0; // and where it's heading
    this._ready = false;
    this.store = new PageStore(this.opts.pages, () => {
      if (this._ready) this.render();
    });
    this.shadows = new Shadows();
    // Set by _layout():
    this.W = 0;
    this.H = 0;
    this.top = 0;
    this.spineX = 0;
    this.width = 0;
    this.height = 0;
    /** The page rectangles either side of the spine (+1 right, −1 left), logical frame. @type {Record<1 | -1, Rect>} */
    this.rects = { [1]: { x: 0, y: 0, w: 0, h: 0 }, [-1]: { x: 0, y: 0, w: 0, h: 0 } };
    this._layout();
    this.input = new Input(this);
    /** @type {MediaQueryList | null} */
    this._pixelRatioQuery = null;
    this._onPixelRatio = () => {
      this.dpr = pixelRatio();
      this.store.clear();
      this._layout();
      this.render();
      this._watchPixelRatio();
    };
    this._watchPixelRatio();
    this._ready = true;
    this.render();
  }

  // ----- public API -------------------------------------------------------

  /** The first page showing. */
  get page() {
    const v = this.visible();
    return v.left ?? v.right ?? this.current;
  }

  get pageCount() {
    return this.store.count;
  }

  /** Page numbers currently showing, left to right (one or two). */
  get visiblePages() {
    const v = this.visible();
    return /** @type {number[]} */ ([v.left, v.right].filter((n) => n != null));
  }

  /** Turn forward with an animation; false if there's no next page or a turn is under way. */
  next() {
    return this._auto('forward');
  }

  /** Turn back with an animation; false if there's no previous page or a turn is under way. */
  prev() {
    return this._auto('backward');
  }

  /** Jump to page n without animating; calls onTurn if the page changed. @param {number} n */
  goTo(n) {
    this._cancel();
    const before = this.page;
    this.current = clamp(Math.round(n), 1, Math.max(1, this.pageCount));
    this.render();
    if (this.page !== before) this.opts.onTurn?.(this.page);
  }

  /** Number of pages currently held as rasterised canvases (for tests and diagnostics). */
  get rasterisedPages() {
    return this.store.rasterised;
  }

  /**
   * Testing hook: render a single frame of a turn without animating.
   * `dir` is 'forward' or 'backward'; `start` and `point` are page-local
   * ({x, y} with the spine at x = 0). Call debugFrame() with no arguments to
   * return to the static book.
   * @param {Direction} [dir] @param {Point} [start] @param {Point} [point]
   */
  debugFrame(dir, start, point) {
    this._cancel();
    if (dir && start && point) {
      const t = this.turnFor(dir);
      if (!t) return false;
      this.turn = t;
      this.start = { ...start };
      this._setPoint(point);
    }
    this.render();
    return true;
  }

  /**
   * The turn that next() or prev() would perform from here, or null.
   * @param {Direction} dir @returns {Turn | null}
   */
  turnFor(dir) {
    const has = (/** @type {number} */ n) => this.store.has(n);
    /** @type {Omit<Turn, 'dir' | 'hard'> | null} */
    let t = null;
    if (this.double) {
      const s = Math.floor(this.current / 2);
      if (dir === 'forward' && has(2 * s + 1) && has(2 * s + 2)) {
        t = {
          side: 1,
          front: 2 * s + 1,
          back: 2 * s + 2,
          under: 2 * s + 3,
          opposite: 2 * s,
          next: 2 * s + 2,
          commit: 'turned',
        };
      } else if (dir === 'backward' && has(2 * s)) {
        t = {
          side: -1,
          front: 2 * s,
          back: 2 * s - 1,
          under: 2 * s - 2,
          opposite: 2 * s + 1,
          next: 2 * s - 2,
          commit: 'turned',
        };
      }
    } else {
      const k = this.current;
      if (dir === 'forward' && has(k) && has(k + 1)) {
        t = { side: 1, front: k, back: null, under: k + 1, opposite: null, next: k + 1, commit: 'turned' };
      } else if (dir === 'backward' && has(k - 1)) {
        // The previous page comes back in from beyond the spine and lays down.
        t = {
          side: 1,
          front: k - 1,
          back: null,
          under: k,
          opposite: null,
          next: k - 1,
          commit: 'flat',
          holdsFold: true,
        };
      }
    }
    if (!t) return null;
    return { ...t, dir, hard: this._isHard(t.front) || this._isHard(t.back) };
  }

  /** Change display, direction, hard, shading, debug, padding, ... at runtime. @param {OptionsInput} options */
  set(options) {
    const page = this.page;
    this._cancel();
    Object.assign(this.opts, options, { shadows: { ...this.opts.shadows, ...options.shadows } });
    this.current = page;
    this._layout();
    this.render();
  }

  /** Draw the book now. */
  render() {
    if (!this._ready) return;
    if (this._pending) {
      cancelAnimationFrame(this._pending);
      this._pending = 0;
    }
    drawFrame(this);
    if (!this.turn) this.store.release(this.current, this.opts.keepPages);
    const shown = this.visiblePages;
    const pages = shown.length === 2 ? `pages ${shown[0]}–${shown[1]}` : `page ${shown[0] ?? this.current}`;
    const label = `${this.opts.label}, ${pages} of ${this.pageCount}`;
    if (this.canvas.getAttribute('aria-label') !== label) this.canvas.setAttribute('aria-label', label);
  }

  /** Stop listening for input and free the page rasters. */
  destroy() {
    this._cancel();
    this.input.destroy();
    this._pixelRatioQuery?.removeEventListener('change', this._onPixelRatio);
    this.store.clear();
  }

  get double() {
    return this.opts.display === 'double';
  }

  get rtl() {
    return this.opts.direction === 'rtl';
  }

  // ----- shared with draw.js and input.js (not public API) ---------------

  /** The pages showing either side of the spine (null: none). */
  visible() {
    const has = (/** @type {number} */ n) => this.store.has(n);
    if (!this.double) return { left: null, right: has(this.current) ? this.current : null };
    const s = Math.floor(this.current / 2);
    return { left: has(2 * s) ? 2 * s : null, right: has(2 * s + 1) ? 2 * s + 1 : null };
  }

  /** Page n rasterised at the current size, mirrored when `flip`. @param {number | null} n @param {boolean} flip */
  raster(n, flip) {
    return this.store.raster(n, flip, {
      width: this.W,
      height: this.H,
      pixelRatio: this.dpr,
      paperColor: this.opts.paperColor,
    });
  }

  /** The held point, during a turn. */
  held() {
    return /** @type {Point} */ (this.start);
  }

  /** The dragged point, during a turn. */
  dragged() {
    return /** @type {Point} */ (this.point);
  }

  /** Logical point → page-local on `side` of the spine. @param {Point} p @param {number} side */
  toLocal(p, side) {
    return { x: side * (p.x - this.spineX), y: p.y - this.top };
  }

  /** Page-local point on `side` of the spine → logical. @param {Point} q @param {number} side */
  toWorld(q, side) {
    return { x: this.spineX + side * q.x, y: this.top + q.y };
  }

  /** How far the leaf has turned, 0 (flat where it started) to 1. */
  progress() {
    const S = this.held();
    return clamp((S.x - this.dragged().x) / (2 * S.x), 0, 1);
  }

  /** The reader takes hold of a page. @param {Turn} turn @param {Point} start */
  grab(turn, start) {
    this._stopAnim();
    this.turn = turn;
    this.start = start;
    this.mode = 'drag';
  }

  /** Move the held page toward a page-local point; drawn on the next frame. @param {Point} q */
  dragTo(q) {
    // Holding the crease: it sits halfway between the held point (x = W) and the corner.
    this._setPoint(/** @type {Turn} */ (this.turn).holdsFold ? { x: 2 * q.x - this.W, y: q.y } : q);
    this._renderSoon();
  }

  /** The reader lets go: finish the turn (commit) or fall back. @param {boolean} commit */
  release(commit) {
    const flipsOver = /** @type {Turn} */ (this.turn).commit === 'turned';
    this._finish(commit === flipsOver, commit);
  }

  /**
   * The pointer hovers over a corner it could grab (hit), or not (null):
   * lift that corner a little, or lay a lifted one back down.
   * @param {{ spec: Turn, start: Point } | null} hit
   */
  hover(hit) {
    if (!hit) {
      if (this.mode === 'peel' && this._peelTarget !== 0) this._peel(0);
      return;
    }
    const same = this.mode === 'peel' && this.turn?.dir === hit.spec.dir && this.start?.y === hit.start.y;
    if (same) {
      if (this._peelTarget !== 1) this._peel(1);
      return;
    }
    this._stopAnim();
    this.turn = hit.spec;
    this.start = hit.start;
    this.mode = 'peel';
    this._peelK = 0;
    this._peel(1);
  }

  // ----- internals --------------------------------------------------------

  _layout() {
    // Whole CSS pixels: a page edge between pixels is drawn soft, and a
    // turning page couldn't line up exactly with the page at rest.
    const W = Math.round(this.opts.pageWidth),
      H = Math.round(this.opts.pageHeight),
      pad = Math.round(this.opts.padding);
    this.W = W;
    this.H = H;
    this.top = pad;
    this.spineX = this.double ? pad + W : pad;
    // Logical frame: forward is always to the right; RTL mirrors at draw time.
    this.rects = {
      [1]: { x: this.spineX, y: pad, w: W, h: H },
      [-1]: { x: this.spineX - W, y: pad, w: W, h: H },
    };
    this.width = 2 * pad + (this.double ? 2 : 1) * W;
    this.height = 2 * pad + H;
    const c = this.canvas;
    c.width = Math.round(this.width * this.dpr);
    c.height = Math.round(this.height * this.dpr);
    c.style.width = `${this.width}px`;
    c.style.maxWidth = '100%';
    c.style.height = 'auto';
    // Single-finger drags turn pages; two-finger pinch-zoom stays available.
    c.style.touchAction = 'pinch-zoom';
    c.tabIndex = 0;
    c.setAttribute('role', 'application');
    c.setAttribute('aria-roledescription', 'book');
  }

  /** Redraw at the new pixel ratio when the window moves to another display or zooms. */
  _watchPixelRatio() {
    if (typeof matchMedia !== 'function') return;
    this._pixelRatioQuery?.removeEventListener('change', this._onPixelRatio);
    this._pixelRatioQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this._pixelRatioQuery.addEventListener('change', this._onPixelRatio);
  }

  /** @param {number | null} n */
  _isHard(n) {
    if (!this.store.has(n)) return false;
    const h = this.opts.hard;
    return typeof h === 'function' ? !!h(n) : h.includes(n);
  }

  /** Set the dragged point, constrained so the page stays attached at the spine. @param {Point} target */
  _setPoint(target) {
    this.point = /** @type {Turn} */ (this.turn).hard
      ? { x: clamp(target.x, -this.W, this.W), y: target.y }
      : computeFold(this.W, this.H, this.held(), target).point;
  }

  _cancel() {
    this._stopAnim();
    this.turn = null;
    this.mode = 'idle';
  }

  /**
   * Render on the next animation frame, once. Touch input on phones arrives
   * faster than the display refreshes (~120 Hz), and drawing per event threw
   * away half the work.
   */
  _renderSoon() {
    if (this._pending) return;
    this._pending = requestAnimationFrame(() => {
      this._pending = 0;
      this.render();
    });
  }

  /**
   * Run step(k) each frame for k from 0 to 1 over `duration` ms, then done().
   * @param {number} duration @param {(k: number) => void} step @param {() => void} [done]
   */
  _animate(duration, step, done) {
    this._stopAnim();
    const t0 = performance.now();
    const tick = (/** @type {number} */ now) => {
      const k = duration <= 0 ? 1 : clamp((now - t0) / duration, 0, 1);
      step(k);
      if (k < 1) this._raf = requestAnimationFrame(tick);
      else {
        this._raf = 0;
        done?.();
      }
    };
    this._raf = requestAnimationFrame(tick);
  }

  _stopAnim() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  /**
   * Animate the held point to fully turned (goTurned) or back to flat, then
   * end the turn; `commit` moves the reader to the turn's next page.
   * @param {boolean} goTurned @param {boolean} commit @param {(k: number) => number} [ease]
   */
  _finish(goTurned, commit, ease = easeOut) {
    const t = /** @type {Turn} */ (this.turn),
      S = this.held();
    const from = { ...this.dragged() };
    const to = goTurned ? { x: -S.x, y: S.y } : { x: S.x, y: S.y };
    const span = dist(from, to) / (2 * this.W);
    // Arc the corner toward the middle of the page so it travels like paper, not a slider.
    const lift = (this.H / 2 - S.y) * ARC_LIFT * Math.min(1, span);
    const c1 = lerp(from, to, 1 / 3),
      c2 = lerp(from, to, 2 / 3);
    c1.y += lift;
    c2.y += lift;
    this.mode = 'anim';
    const duration = reducedMotion() ? 0 : this.opts.duration * clamp(span, 0.25, 1);
    this._animate(
      duration,
      (k) => {
        this._setPoint(cubicBezier(from, c1, c2, to, ease(k)));
        this.render();
      },
      () => {
        if (commit) this.current = t.next;
        this.turn = null;
        this.mode = 'idle';
        this.render();
        if (commit) this.opts.onTurn?.(this.page);
      },
    );
  }

  /** A whole turn by button or key, from the bottom corner. @param {Direction} dir */
  _auto(dir) {
    if (this.mode === 'drag' || this.mode === 'anim') return false;
    const t = this.turnFor(dir);
    if (!t) return false;
    this._stopAnim();
    this.turn = t;
    this.start = { x: this.W, y: this.H };
    const fromTurned = t.commit === 'flat';
    this._setPoint(fromTurned ? { x: -this.W, y: this.H } : this.start);
    this._finish(!fromTurned, true, easeInOut);
    return true;
  }

  /** Where a hovered corner is when lifted k of the way (0-1), curling diagonally inward. @param {number} k */
  _peelPoint(k) {
    const S = this.held(),
      d = this.opts.peelSize;
    const dy = S.y === 0 ? 1 : -1;
    const end = { x: S.x - d, y: S.y + dy * d };
    return cubicBezier(S, { x: S.x, y: S.y + dy * d * 0.6 }, { x: S.x - d * 0.6, y: end.y }, end, k);
  }

  /** Lift the hovered corner (to = 1) or lay it down (to = 0). @param {0 | 1} to */
  _peel(to) {
    const from = this._peelK;
    this._peelTarget = to;
    this._animate(
      PEEL_TIME * Math.abs(to - from),
      (k) => {
        this._peelK = from + (to - from) * easeOut(k);
        this._setPoint(this._peelPoint(this._peelK));
        this.render();
      },
      () => {
        if (to === 0) {
          this._cancel();
          this.render();
        }
      },
    );
  }
}
