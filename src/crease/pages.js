/**
 * The book's pages as drawable canvases.
 *
 * A page is given as an image URL, an image or canvas, or a function that
 * draws it. Pages are rasterised on demand and released when the reader is
 * far away, so memory stays flat however long the book: an 8 × 10 page on a
 * 2× screen is ~8 MB as a canvas.
 */

/** @typedef {(g: CanvasRenderingContext2D, width: number, height: number) => void} DrawPage */
/** @typedef {string | CanvasImageSource | DrawPage} PageSource */
/** @typedef {{ width: number, height: number, pixelRatio: number, paperColor: string }} RasterSize */

/**
 * @typedef {object} Page
 * @property {DrawPage | null} draw          null until an image has loaded
 * @property {HTMLCanvasElement | null} canvas    the page rasterised
 * @property {HTMLCanvasElement | null} flipped   the raster mirrored horizontally
 */

/** Draw an image centred and scaled to fit the page. @param {CanvasImageSource} img @returns {DrawPage} */
const fitImage = (img) => (g, W, H) => {
  const any = /** @type {any} */ (img);
  const iw = any.naturalWidth || any.width,
    ih = any.naturalHeight || any.height;
  const s = Math.min(W / iw, H / ih);
  g.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
};

/** @param {number} w @param {number} h */
const newCanvas = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

/** 2D context of a canvas this module created (never null for a fresh canvas). @param {HTMLCanvasElement} c */
export const context2d = (c) => /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));

export class PageStore {
  /**
   * @param {PageSource[]} sources
   * @param {() => void} onLoad  called when an image page finishes loading
   */
  constructor(sources, onLoad) {
    /** @type {Page[]} */
    this.pages = sources.map((src) => this._load(src, onLoad));
  }

  get count() {
    return this.pages.length;
  }

  /** @param {number | null | undefined} n @returns {n is number} */
  has(n) {
    return n != null && n >= 1 && n <= this.pages.length;
  }

  /** Number of pages currently held as rasters. */
  get rasterised() {
    return this.pages.filter((p) => p.canvas).length;
  }

  /**
   * Page n rasterised at `size`, mirrored horizontally when `flip` (for RTL
   * books and boards hinged on the left). Null if there is no such page or
   * its image hasn't loaded.
   * @param {number | null | undefined} n @param {boolean} flip @param {RasterSize} size
   */
  raster(n, flip, size) {
    const page = this.has(n) ? this.pages[n - 1] : null;
    if (!page?.draw) return null;
    page.canvas ||= rasterise(page.draw, size);
    if (!flip) return page.canvas;
    if (!page.flipped) {
      const c = newCanvas(page.canvas.width, page.canvas.height);
      const g = context2d(c);
      g.translate(c.width, 0);
      g.scale(-1, 1);
      g.drawImage(page.canvas, 0, 0);
      page.flipped = c;
    }
    return page.flipped;
  }

  /** Drop the rasters of pages more than `keep` pages from `current`; they redraw when needed. */
  release(/** @type {number} */ current, /** @type {number} */ keep) {
    this.pages.forEach((p, i) => {
      if (p.canvas && Math.abs(i + 1 - current) > keep) p.canvas = p.flipped = null;
    });
  }

  /** Drop every raster (the page size or pixel ratio changed). */
  clear() {
    for (const p of this.pages) p.canvas = p.flipped = null;
  }

  /** @param {PageSource} src @param {() => void} onLoad @returns {Page} */
  _load(src, onLoad) {
    /** @type {Page} */
    const page = { draw: null, canvas: null, flipped: null };
    const ready = (/** @type {DrawPage} */ draw) => {
      page.draw = draw;
      page.canvas = page.flipped = null;
      onLoad();
    };
    if (typeof src === 'function') page.draw = /** @type {DrawPage} */ (src);
    else if (typeof src === 'string') {
      const img = new Image();
      img.onload = () => ready(fitImage(img));
      img.src = src;
    } else if (src instanceof HTMLImageElement && !src.complete) {
      src.addEventListener('load', () => ready(fitImage(src)), { once: true });
    } else if (src) page.draw = fitImage(src);
    return page;
  }
}

/** @param {DrawPage} draw @param {RasterSize} size */
function rasterise(draw, { width: W, height: H, pixelRatio: pr, paperColor }) {
  const c = newCanvas(Math.round(W * pr), Math.round(H * pr));
  const g = context2d(c);
  g.scale(pr, pr);
  g.fillStyle = paperColor;
  g.fillRect(0, 0, W, H);
  draw(g, W, H);
  return c;
}
