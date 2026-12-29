'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Version = require('../src/version');
const pkg = require('../package.json');

test('version: current display form is 1.0-p1.23-x1.0-xp1.1', () => {
  assert.strictEqual(Version.FULL_VERSION, '1.0-p1.23-x1.0-xp1.1');
  assert.strictEqual(Version.PUBLIC_VERSION, '1.0-x1.0');
  assert.strictEqual(Version.PARADOX_API_FULL_VERSION, 'x1.0-xp1.1');
  assert.strictEqual(Version.PARADOX_API_PUBLIC_VERSION, 'x1.0');
  assert.strictEqual(Version.APP_VERSION, '1.0');
  assert.strictEqual(Version.PARADOX_API_MAJOR, 1);
  assert.strictEqual(Version.PARAREL_API_VERSION, 'a1.2');
  assert.strictEqual(Version.PARAREL_API_MAJOR, 1);
  assert.deepStrictEqual(Version.SEGMENTS, {
    app: '1.0',
    appDev: 'p1.23',
    api: 'x1.0',
    apiDev: 'xp1.1'
  });
});

test('version: public builds hide the development segments', () => {
  assert.strictEqual(
    Version.publicVersionOf('1.0-p1.0-x1.0-xp1.0'),
    '1.0-x1.0'
  );
  assert.strictEqual(
    Version.publicVersionOf('4.3-p4.4-x2.1-xp2.2'),
    '4.3-x2.1'
  );
  assert.strictEqual(Version.publicVersionOf('x1.0-xp1.0'), 'x1.0');
  assert.strictEqual(Version.publicVersionOf('1.0-x1.0'), '1.0-x1.0');
  /* The source tree is a development build unless the channel
     was flipped for a public release / overridden by env. */
  if (Version.CHANNEL === 'public') {
    assert.strictEqual(Version.DISPLAY_VERSION, '1.0-x1.0');
    assert.strictEqual(Version.PARADOX_API_VERSION, 'x1.0');
  } else {
    assert.strictEqual(Version.CHANNEL, 'development');
    assert.strictEqual(Version.DISPLAY_VERSION, '1.0-p1.23-x1.0-xp1.1');
    assert.strictEqual(Version.PARADOX_API_VERSION, 'x1.0-xp1.1');
  }
});

test('version: package.json fields agree with each other', () => {
  assert.strictEqual(pkg.pararelVersion, Version.FULL_VERSION);
  assert.strictEqual(pkg.paradoxApiVersion, Version.PARADOX_API_FULL_VERSION);
  assert.strictEqual(pkg.pararelApiVersion, Version.PARAREL_API_VERSION);
  assert.ok(['development', 'public'].includes(pkg.pararelChannel));
  /* Internal version stays plain semver for electron-builder /
     npm / Windows, mirroring the Pararel public major.minor. */
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(pkg.version, Version.APP_VERSION + '.0');
  assert.strictEqual(
    Version.PARADOX_API_FULL_VERSION,
    Version.SEGMENTS.api + '-' + Version.SEGMENTS.apiDev
  );
});

test('version: compare in release order', () => {
  const cmp = Version.compareVersions;
  /* A public final supersedes development builds of the same
     numbers. */
  assert.strictEqual(cmp('1.0-x1.0', '1.0-p1.0-x1.0-xp1.0'), 1);
  assert.strictEqual(cmp('1.0-p9.9-x1.0-xp9.9', '1.0-x1.0'), -1);
  /* Development tracks move forward within the same public
     numbers. */
  assert.strictEqual(
    cmp('1.0-p1.4-x1.0-xp1.0', '1.0-p1.0-x1.0-xp1.0'),
    1
  );
  assert.strictEqual(
    cmp('1.0-p1.0-x1.0-xp1.1', '1.0-p1.0-x1.0-xp1.0'),
    1
  );
  /* API minor / major bumps. */
  assert.strictEqual(
    cmp('1.0-p1.0-x1.1-xp1.1', '1.0-p1.0-x1.0-xp1.0'),
    1
  );
  assert.strictEqual(cmp('2.0-x2.0', '1.0-x1.0'), 1);
  assert.strictEqual(cmp('1.1-x1.1', '1.0-x1.0'), 1);
  assert.strictEqual(cmp('1.0-x1.0', '1.0-x1.0'), 0);
  /* Legacy package versions sort before the new scheme. */
  assert.strictEqual(cmp('1.0.1', '1.0-p1.0-x1.0-xp1.0'), -1);
  assert.strictEqual(cmp('1.0.2', '1.0.1'), 1);
});
