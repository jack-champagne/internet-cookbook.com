/**
 * Pointer and keyboard input for a Book: grabbing and dragging pages,
 * telling a tap from a flick from a drag, hover peels, and turning keys.
 * The book keeps the turn's state; this module only interprets events.
 */

import { clamp, dist } from './geometry.js';

/** @typedef {import('./geometry.js').Point} Point */
/** @typedef {import('../crease.js').Book} Book */
/** @typedef {import('../crease.js').Turn} Turn */
/** @typedef {{ spec: Turn, start: Point, corner: boolean }} Hit  what a press would grab */

/** A press that moves less than this (px) and lifts within TAP_TIME (ms) is a tap: it turns the page. */
const TAP_DISTANCE = 6;
const TAP_TIME = 350;
/** Releasing faster than this (px/ms) throws the page that way, whatever its progress. */
const FLICK_SPEED = 0.5;
/** Drag speed is measured over the last this-many ms. */
const SPEED_WINDOW = 100;

/** The reader asked for less motion: turns jump and corners don't peel on hover. */
export const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class Input {
  /** @param {Book} book */
  constructor(book) {
    this.book = book;
    /** The pointer that holds the page, while dragging. @type {number | null} */
    this.pointerId = null;
    /** Where and when the press started. @type {(Point & { t: number }) | null} */
    this.downAt = null;
    /** Recent dragged positions, for the release speed. @type {{ t: number, x: number }[]} */
    this.samples = [];
    /** @type {[string, (e: any) => void][]} */
    this.listeners = [
      ['pointerdown', (e) => this.onDown(e)],
      ['pointermove', (e) => this.onMove(e)],
      ['pointerup', (e) => this.onUp(e)],
      ['pointercancel', (e) => this.onUp(e)],
      ['pointerleave', () => this.onLeave()],
      ['keydown', (e) => this.onKey(e)],
    ];
    for (const [type, fn] of this.listeners) book.canvas.addEventListener(type, fn);
  }

  destroy() {
    for (const [type, fn] of this.listeners) this.book.canvas.removeEventListener(type, fn);
  }

  /** @param {KeyboardEvent} e */
  onKey(e) {
    const book = this.book;
    const forward = book.rtl ? 'ArrowLeft' : 'ArrowRight',
      back = book.rtl ? 'ArrowRight' : 'ArrowLeft';
    /** @type {Record<string, () => unknown>} */
    const actions = {
      [forward]: () => book.next(),
      PageDown: () => book.next(),
      ' ': () => book.next(),
      [back]: () => book.prev(),
      PageUp: () => book.prev(),
      Home: () => book.goTo(1),
      End: () => book.goTo(book.pageCount),
    };
    const act = actions[e.key];
    if (!act || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    act();
  }

  /** The event's position in the book's logical frame (forward to the right). @param {PointerEvent} e @returns {Point} */
  toLogical(e) {
    const book = this.book,
      r = book.canvas.getBoundingClientRect();
    let x = ((e.clientX - r.left) * book.width) / r.width;
    const y = ((e.clientY - r.top) * book.height) / r.height;
    if (book.rtl) x = book.width - x;
    return { x, y };
  }

  /** What a press at logical point p would grab, if anything. @param {Point} p @returns {Hit | null} */
  hit(p) {
    const book = this.book;
    const { grabZone: g, cornerSize: cs } = book.opts;
    const W = book.W,
      H = book.H;
    for (const dir of /** @type {const} */ (['forward', 'backward'])) {
      const t = book.turnFor(dir);
      if (!t) continue;
      const q = book.toLocal(p, t.side);
      if (q.y < -g / 2 || q.y > H + g / 2) continue;
      if (t.holdsFold) {
        if (q.x >= 0 && q.x <= g) return { spec: t, start: { x: W, y: clamp(q.y, 0, H) }, corner: false };
      } else if (q.x >= W - g && q.x <= W + g / 2) {
        const corner = q.y < cs ? 0 : q.y > H - cs ? H : null;
        return { spec: t, start: { x: W, y: corner ?? clamp(q.y, 0, H) }, corner: corner !== null };
      }
    }
    return null;
  }

  /** @param {PointerEvent} e */
  onDown(e) {
    const book = this.book;
    if (book.mode === 'drag' || book.mode === 'anim') return;
    const p = this.toLogical(e);
    const hit = this.hit(p);
    if (!hit) return;
    e.preventDefault();
    book.canvas.setPointerCapture?.(e.pointerId);
    book.grab(hit.spec, hit.start);
    book.canvas.style.cursor = 'grabbing';
    this.pointerId = e.pointerId;
    this.downAt = { ...p, t: performance.now() };
    this.samples = [];
    this.drag(p);
  }

  /** @param {Point} p */
  drag(p) {
    const book = this.book;
    book.dragTo(book.toLocal(p, /** @type {Turn} */ (book.turn).side));
    const now = performance.now();
    this.samples.push({ t: now, x: book.dragged().x });
    while (this.samples.length > 2 && now - this.samples[0].t > SPEED_WINDOW) this.samples.shift();
  }

  /** @param {PointerEvent} e */
  onMove(e) {
    const book = this.book;
    const p = this.toLogical(e);
    if (book.mode === 'drag') {
      if (e.pointerId === this.pointerId) this.drag(p);
      return;
    }
    if (e.pointerType === 'touch' || book.mode === 'anim' || reducedMotion()) return;
    const hit = this.hit(p);
    book.canvas.style.cursor = hit ? 'grab' : '';
    book.hover(hit?.corner ? hit : null);
  }

  /** @param {PointerEvent} e */
  onUp(e) {
    const book = this.book;
    if (book.mode !== 'drag' || e.pointerId !== this.pointerId) return;
    book.canvas.style.cursor = '';
    const t = /** @type {Turn} */ (book.turn),
      down = /** @type {Point & { t: number }} */ (this.downAt);
    const tapped = dist(this.toLogical(e), down) < TAP_DISTANCE && performance.now() - down.t < TAP_TIME;
    let commit;
    if (e.type === 'pointercancel') commit = false;
    else if (tapped) commit = true;
    else {
      const s = this.samples,
        a = s[0],
        b = s[s.length - 1];
      const vx = b && b.t > a.t ? (b.x - a.x) / (b.t - a.t) : 0; // px/ms, negative = toward turned
      const towardTurned = vx < -FLICK_SPEED ? true : vx > FLICK_SPEED ? false : book.progress() > 0.5;
      commit = towardTurned === (t.commit === 'turned');
    }
    book.release(commit);
  }

  onLeave() {
    const book = this.book;
    book.hover(null);
    if (book.mode !== 'drag') book.canvas.style.cursor = '';
  }
}
