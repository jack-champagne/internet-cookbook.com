// The frozen sample book in e2e/fixtures/visual-book, for tests that need to
// know exactly what a book holds (a recipe with a facing plate, a chapter
// opener, its addresses). The real book in books/internet-cookbook changes as
// recipes are added, so tests don't pin its content. The sample has no fonts
// of its own: they come from the real book, as in e2e/visual.e2e.js.
import { readFile, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SAMPLE = new URL('visual-book/', import.meta.url);
const REAL = new URL('../../books/internet-cookbook/', import.meta.url);
const at = (/** @type {string} */ p) => new URL(p, p.startsWith('fonts/') ? REAL : SAMPLE);

/** File access for loadBook() that reads the sample book. */
export const sampleIO = {
  readText: (/** @type {string} */ p) => readFile(at(p), 'utf8'),
  exists: (/** @type {string} */ p) => existsSync(at(p)),
};

/** Path of a file in the sample book. */
export const samplePath = (/** @type {string} */ p) => fileURLToPath(at(p));

/** Copy the sample book, fonts included, into the folder `dir`. */
export async function copySample(/** @type {string} */ dir) {
  await cp(SAMPLE, dir, { recursive: true });
  await cp(new URL('fonts/', REAL), `${dir}/fonts`, { recursive: true });
}
