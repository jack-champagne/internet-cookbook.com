// Browser tests for the layout engine (src/layout): book structure and
// spread rules, contents page numbers, mirrored margins, and typesetting
// quality on every document in every edition.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import * as playwright from 'playwright';
import { loadBook } from '../src/content/load.js';
import { parseDocument } from '../src/content/markdown.js';
import { MEASURE } from '../src/layout/text.js';
import { serve, ORIGIN } from '../scripts/lib/serve.mjs';
import { BROWSER } from './helpers.js';
import { copySample } from './fixtures/sample-book.js';

const REPO = new URL('../', import.meta.url).pathname;
const REAL = `${REPO}books/internet-cookbook/`;
const io = (/** @type {string} */ dir) => ({
  readText: (/** @type {string} */ p) => readFile(dir + p, 'utf8'),
  exists: (/** @type {string} */ p) => existsSync(dir + p),
});

// Two books: the sample, whose recipes these tests know (see
// fixtures/sample-book.js), and the real one, which must pass preflight and
// draw like its published layout. The browser is served one folder holding
// the sample and the real book's art; where a name is in both, the sample's
// file is kept, so the real book's art should use names of its own.
let browser, page, book, real, BOOK;
before(async () => {
  BOOK = (await mkdtemp(join(tmpdir(), 'layout-book-'))) + '/';
  await copySample(BOOK);
  await cp(`${REAL}art`, `${BOOK}art`, { recursive: true, force: false });
  book = await loadBook(io(BOOK));
  real = await loadBook(io(REAL));
  browser = await playwright[BROWSER].launch();
  const context = await browser.newContext();
  await serve(context, { repo: REPO, book: BOOK });
  page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${ORIGIN}/src/build/harness.html`);
  await page.waitForFunction(() => typeof window.layoutEdition === 'function');
  assert.deepEqual(errors, []);
});
after(async () => {
  await browser?.close();
  if (BOOK) await rm(BOOK, { recursive: true, force: true });
});

const layout = (b, edition) => page.evaluate(([b, e]) => window.layoutEdition(b, e).then((r) => r), [b, edition]);

for (const edition of ['book', 'phone']) {
  test(`${edition}: book structure and spread rules`, async () => {
    const { layout: L } = await layout(book, edition);
    const n = L.pages.length;
    assert.equal(n % 2, 0, 'even page count');
    assert.deepEqual(
      L.pages.filter((p) => p.hard).map((p) => p.n),
      [1, 2, n - 1, n],
      'only the two cover boards are rigid',
    );
    for (const p of L.pages) assert.equal(p.side, p.n % 2 ? 'right' : 'left', `page ${p.n} side`);
    assert.ok(
      L.pages[2].items.some((i) => i.text === book.title),
      'title page is page 3',
    );
    const pie = L.entries['/recipes/shepherds-pie/'];
    assert.equal(pie.start % 2, 1, 'recipe with a plate starts on a right page');
    assert.equal(pie.first, pie.start - 1, 'its pages include the facing plate');
    const plate = L.pages[pie.start - 2];
    assert.ok(
      plate.items.some((i) => i.type === 'image' && i.src === '/art/shepherds-pie.svg'),
      'plate faces it',
    );
    assert.equal(L.entries['/chapters/hearth-and-home/'].start % 2, 1, 'chapter opener on a right page');
    for (const [address, e] of Object.entries(L.entries)) assert.ok(e.first <= e.start && e.start <= e.last, address);
  });

  test(`${edition}: contents page numbers match where entries start`, async () => {
    const { layout: L } = await layout(book, edition);
    const toc = L.pages.filter((p) => p.entry === '/' && p.items.some((i) => i.text === 'Contents'));
    assert.ok(toc.length >= 1, 'a contents page exists');
    const items = toc.flatMap((p) => p.items.filter((i) => i.type === 'text'));
    const numberAfter = (title) => {
      const i = items.findIndex((it) => it.text === title);
      return Number(items.slice(i + 1).find((it) => /^\d+$/.test(it.text))?.text);
    };
    assert.equal(numberAfter("Shepherd's Pie"), L.entries['/recipes/shepherds-pie/'].start);
    assert.equal(numberAfter('Hamburg and Rice'), L.entries['/recipes/hamburg-and-rice/'].start);
    assert.equal(numberAfter('Hearth & Home'), L.entries['/chapters/hearth-and-home/'].start);
  });

  test(`${edition}: typesetting quality on every document`, async () => {
    const r = await page.evaluate(
      async ([b, e, scale]) => {
        const { layout: L } = await window.layoutEdition(b, e);
        const c = document.createElement('canvas').getContext('2d');
        // Measured at the layout's own scale; see preflight's measurer.
        const width = (it) => {
          c.font = it.font.replace(/([\d.]+)px/, (_, n) => `${n * scale}px`);
          return c.measureText(it.text).width / scale;
        };
        const out = { pastMargin: [], intoImage: 0, badSpaces: 0, loneNotes: 0 };
        for (const pg of L.pages) {
          if (pg.hard || !pg.box) continue;
          const texts = pg.items.filter((i) => i.type === 'text' && !i.align);
          let prevEnd = 0;
          for (const it of texts) {
            if (it.cont) {
              if (it.gap !== 0 && (it.gap < 1 || it.gap > 4)) out.badSpaces++;
              it.x = prevEnd + it.gap;
            }
            const end = it.x + width(it);
            prevEnd = end;
            if (end > pg.box.x1 + 0.5) out.pastMargin.push(`p${pg.n}: ${it.text}`);
            for (const f of pg.floats)
              if (it.y > f.y && it.y - 8 < f.y + f.h && end > f.x - 1 && it.x < f.x + f.w) out.intoImage++;
          }
          const t = pg.items.filter((i) => i.type === 'text');
          if (t.length && t.every((i) => i.font.includes('Caveat'))) out.loneNotes++;
        }
        return out;
      },
      [book, edition, MEASURE],
    );
    assert.deepEqual(r.pastMargin, [], 'text past the margin');
    assert.equal(r.intoImage, 0, 'text running into a wrapped image');
    assert.equal(r.badSpaces, 0, 'word spaces out of range');
    assert.equal(r.loneNotes, 0, 'a note alone on a page');
  });
}

for (const edition of ['book', 'phone']) {
  test(`${edition}: preflight finds no errors in the real book`, async () => {
    const { report } = await layout(real, edition);
    assert.deepEqual(report.errors, []);
  });
}

test('preflight catches a character the fonts lack, in a real layout', async () => {
  const b = structuredClone(book);
  b.chapters[0].entries[0].doc.blocks.push({
    type: 'paragraph',
    runs: [{ text: 'Mix with ψ.', bold: false, italic: false }],
    line: 99,
  });
  const { report } = await layout(b, 'book');
  assert.ok(report.errors.some((f) => f.rule === 'missing-character' && /U\+03C8/.test(f.message)));
});

// Preflight re-measures every line. If it measures at a different scale from
// the layout, canvas's whole-pixel rounding makes some lines that fit look up
// to two points too wide. A few hundred lines of ordinary text, in every
// style a recipe uses, give it plenty of chances to disagree.
test('preflight agrees with the layout about which lines fit', async () => {
  const words = (
    'the a of and to in with until for over then add stir cook bake heat butter sugar flour eggs milk cream ' +
    'onion garlic pepper salt water oven pan bowl dish minutes hour gently slowly well smooth golden tender ' +
    'refrigerator thoroughly occasionally completely temperature chocolate cinnamon nutmeg Cuisinart ' +
    'handwritten fragrant simmering browned softened incorporated reheating'
  ).split(' ');
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647);
  const sentence = () => {
    const n = 6 + (next() % 12);
    const s = Array.from({ length: n }, () => words[next() % words.length]).join(' ');
    return s[0].toUpperCase() + s.slice(1) + (next() % 3 ? '.' : ',');
  };
  const paragraph = (n) => Array.from({ length: n }, sentence).join(' ');
  const steps = Array.from({ length: 12 }, (_, i) => `${i + 1}. **Step ${i + 1}.** ${paragraph(4)}`).join('\n');
  const doc = parseDocument(
    `---\ntitle: Fixture\n---\n\n${paragraph(6)}\n\n## Method\n\n${steps}\n\n${paragraph(600)}\n\n> ${paragraph(3)}\n`,
  );
  const b = structuredClone(book);
  b.chapters[0].entries[1].doc = doc;
  const flagged = [];
  for (const edition of ['book', 'phone']) {
    const { report } = await layout(b, edition);
    for (const f of report.errors) if (f.rule === 'margin') flagged.push(`${edition} p${f.page}: ${f.message}`);
  }
  assert.deepEqual(flagged, [], 'preflight flags lines the layout fitted');
});

test('margins mirror: inside on the left of right pages, on the right of left pages', async () => {
  const theme = structuredClone(book.theme);
  theme.editions.book.margins = { top: '58pt', bottom: '64pt', inside: '90pt', outside: '40pt' };
  const { layout: L } = await layout({ ...book, theme }, 'book');
  const docPages = L.pages.filter((p) => p.folio && p.items.some((i) => i.type === 'text' && !i.align));
  const lefts = docPages.filter((p) => p.side === 'left'),
    rights = docPages.filter((p) => p.side === 'right');
  assert.ok(lefts.length && rights.length, 'text on both sides');
  const minX = (p) => Math.min(...p.items.filter((i) => i.type === 'text' && !i.cont && !i.align).map((i) => i.x));
  for (const p of rights) assert.ok(minX(p) >= 90 - 0.01, `right page ${p.n} starts at the inside margin`);
  for (const p of lefts)
    assert.ok(minX(p) >= 40 - 0.01 && minX(p) < 90, `left page ${p.n} starts at the outside margin`);
  for (const p of lefts) assert.equal(p.box.x1, 576 - 90, 'left page text area ends at the inside margin');
});

test('edge cases: a long ingredient list, a tall image and a missing image', async () => {
  const ingredients = Array.from(
    { length: 90 },
    (_, i) => `- ${i + 1} ingredient with a fairly long description to wrap`,
  ).join('\n');
  const doc = parseDocument(
    `---\ntitle: Fixture\n---\n\n## Ingredients\n\n${ingredients}\n\n## Method\n\n![A tall picture](/__fixtures/tall.svg){width=100%}\n\n![Gone](/missing.svg){width=50%}\n\n1. Step.\n`,
  );
  const b = structuredClone(book);
  b.chapters[0].entries[1].doc = doc;
  b.assets.push('/__fixtures/tall.svg', '/missing.svg');
  for (const edition of ['book', 'phone']) {
    const { tpl, layout: L } = await layout(b, edition);
    const at = L.entries['/recipes/hamburg-and-rice/'];
    const pages = L.pages.slice(at.start - 1, at.last);
    const bottom = tpl.page.height - tpl.page.margin.bottom,
      area = bottom - tpl.page.margin.top;
    const texts = pages.flatMap((p) => p.items.filter((i) => i.type === 'text'));
    const imgs = pages.flatMap((p) => p.items.filter((i) => i.type === 'image'));
    assert.equal(texts.filter((t) => t.y > bottom + 0.5).length, 0, `${edition}: text below the bottom margin`);
    assert.ok(texts.filter((t) => /ingredient with/.test(t.text)).length >= 90, `${edition}: every ingredient is set`);
    assert.equal(imgs.length, 1, `${edition}: the missing image is skipped, the tall one placed`);
    assert.ok(imgs[0].h <= area + 0.01 && imgs[0].y + imgs[0].h <= bottom + 0.5, `${edition}: tall image fits`);
  }
});

// The build lays out in Chromium; other engines measure text slightly
// differently, which is why readers get frozen layouts rather than live ones.
test(
  'the published layout draws exactly like a live layout (frozen round trip)',
  {
    skip: BROWSER !== 'chromium' && 'the build lays out in Chromium',
  },
  async () => {
    const dist = new URL('../dist/layout/', import.meta.url);
    for (const edition of real.editions) {
      const frozen = JSON.parse(await readFile(new URL(`${edition}.json`, dist), 'utf8'));
      const r = await page.evaluate(
        async ([b, e, frozen]) => {
          const { drawPage } = await import('/src/render.js');
          const { loadImages } = await import('/src/layout/text.js');
          const { tpl, layout: live } = await window.layoutEdition(b, e);
          const srcs = [
            ...new Set(live.pages.flatMap((p) => p.items.filter((i) => i.type === 'image').map((i) => i.src))),
          ];
          const images = await loadImages(srcs);
          const draw = (p, t) => {
            const c = document.createElement('canvas');
            c.width = tpl.page.width;
            c.height = tpl.page.height;
            const g = c.getContext('2d');
            drawPage(g, p, t, { images });
            return g.getImageData(0, 0, c.width, c.height).data;
          };
          const differing = [];
          if (frozen.pages.length !== live.pages.length) return { count: [frozen.pages.length, live.pages.length] };
          for (let i = 0; i < live.pages.length; i++) {
            const a = draw(live.pages[i], tpl),
              z = draw(frozen.pages[i], frozen.template);
            if (a.some((v, k) => v !== z[k])) differing.push(i + 1);
          }
          return { differing, entries: JSON.stringify(live.entries) };
        },
        [real, edition, frozen],
      );
      assert.equal(r.count, undefined, `${edition}: page count differs (rebuild dist/)`);
      assert.deepEqual(r.differing, [], `${edition}: pages drawn differently from the published layout`);
      const entries = Object.fromEntries(Object.entries(frozen.entries).map(([a, { title: _t, ...e }]) => [a, e]));
      assert.deepEqual(entries, JSON.parse(r.entries), `${edition}: page map`);
    }
  },
);
