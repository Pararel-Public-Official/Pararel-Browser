'use strict';
const test = require('node:test');
const assert = require('node:assert');

/* Regression: at reading sizes most ink pixels are
   antialiased edge pixels, so picking the commonest
   non-ground colour made black body text light grey and a
   red notice pink. The picker must return the glyph core. */
test('pdf colours: core ink wins over antialiased majority', async () => {
  const { pickBlockColors } = await import(
    '../src/renderer/pdf-colors.mjs'
  );
  const px = (r, g, b, n) => ({ r, g, b, n });

  /* Black text on white, edge pixels outnumbering the core
     several times over. */
  assert.deepStrictEqual(
    pickBlockColors([
      px(255, 255, 255, 100000),
      px(191, 191, 191, 4000),
      px(128, 128, 128, 3000),
      px(64, 64, 64, 1500),
      px(0, 0, 0, 900)
    ]),
    { color: 'rgb(0,0,0)', background: 'rgb(255,255,255)' }
  );

  /* Red notice on white: pink edge, red core. */
  assert.deepStrictEqual(
    pickBlockColors([
      px(255, 255, 255, 50000),
      px(255, 191, 191, 2500),
      px(255, 128, 128, 1800),
      px(255, 0, 0, 700)
    ]),
    { color: 'rgb(255,0,0)', background: 'rgb(255,255,255)' }
  );

  /* Intentionally grey text stays grey (no black core
     exists to pick), and a small blue accent inside a black
     paragraph does not become the text colour. */
  assert.strictEqual(
    pickBlockColors([
      px(255, 255, 255, 50000),
      px(200, 200, 200, 2000),
      px(119, 119, 119, 800)
    ]).color,
    'rgb(119,119,119)'
  );
  assert.strictEqual(
    pickBlockColors([
      px(255, 255, 255, 100000),
      px(160, 160, 160, 3000),
      px(0, 0, 0, 900),
      px(0, 0, 255, 120)
    ]).color,
    'rgb(0,0,0)'
  );

  /* Tinted ground is kept. */
  assert.deepStrictEqual(
    pickBlockColors([
      px(255, 242, 204, 60000),
      px(170, 162, 140, 2500),
      px(0, 0, 0, 800)
    ]),
    { color: 'rgb(0,0,0)', background: 'rgb(255,242,204)' }
  );
});
