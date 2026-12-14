/**
 * Runs in the browser (headless during builds and tests): lay out one edition
 * of a book loaded by Node and passed in as plain data.
 */
import { resolveTemplate } from '../content/theme.js';
import { loadFonts, loadImages, MEASURE } from '../layout/text.js';
import { layoutBook, bookImages } from '../layout/book.js';
import { preflight } from '../preflight.js';

/**
 * Text width in points, measured at the same MEASURE scale the layout uses.
 * At any other scale canvas rounds glyph widths differently, and preflight
 * would flag lines the layout correctly fitted (up to ~2 pt on a long line).
 */
const measurer = () => {
  const c = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));
  return (/** @type {string} */ text, /** @type {string} */ font, /** @type {number} */ letterSpacing = 0) => {
    c.font = font.replace(/([\d.]+)px/, (_, n) => `${Number(n) * MEASURE}px`);
    const w = c.measureText(text).width / MEASURE;
    return w + (letterSpacing ? letterSpacing * Math.max(0, [...text].length - 1) : 0);
  };
};

/**
 * @param {import('../content/load.js').BookData} book
 * @param {string} edition
 */
export async function layoutEdition(book, edition) {
  const tpl = resolveTemplate(book.theme, edition);
  await loadFonts(tpl);
  const images = await loadImages(bookImages(book));
  const layout = layoutBook(book, tpl, images);
  const report = preflight(layout, { tpl, book, measure: measurer() });
  return { tpl, layout, report };
}

Object.assign(window, { layoutEdition });
