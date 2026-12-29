'use strict';
/* Pararel version numbers.

   Display form (decided 2026-12-26):

     development build:  1.0-p1.0-x1.0-xp1.0
     public build:       1.0-x1.0

       1.0    Pararel itself, public track
       p1.0   Pararel itself, development track
       x1.0   ParadoX API, public track (x is the X of ParadoX)
       xp1.0  ParadoX API, development track

   Public builds do not show the development segments (p / xp);
   development builds show all four. Which one a build is comes
   from "pararelChannel" in package.json ("development" in the
   source tree, flipped to "public" for a public release), and
   PARAREL_RELEASE_CHANNEL=public|development overrides it for
   testing a public build's display without editing files.

   Bump rules:
     - Pararel: bug fixes and changes without a spec change are
       minor (1.0 -> 1.1); a spec change is major (1.x -> 2.0).
       The development track (p) moves the same way while the
       next public version is being worked on.
     - ParadoX API: the shape of the API stays fixed and only
       the insides follow Chromium/Electron updates, roughly
       every one to two months; that is a minor bump
       (x1.0 -> x1.1). When the accumulated changes make the
       fixed shape untenable, the shape itself is revised
       together with Pararel (and discussed with ParadoX's
       author); that is a major bump (x1.x -> x2.0), and Pararel
       takes a major bump with it if its spec changes. The API
       development track is xp.

   package.json "version" stays a plain semver ("1.0.0") because
   electron-builder / npm / Windows version resources do not
   accept the display form. It mirrors the Pararel public
   major.minor with a .0 patch and is NOT the version users see;
   DISPLAY_VERSION below is. The single source of truth for the
   display form is the pararelVersion / paradoxApiVersion /
   pararelChannel fields in package.json — bump those (and the
   internal "version" major.minor when the public track moves),
   never hard-code a version string elsewhere. */
const pkg = require('../package.json');

const FULL_VERSION = String(pkg.pararelVersion || '1.0-p1.23-x1.0-xp1.1');
const PARADOX_API_FULL_VERSION = String(
  pkg.paradoxApiVersion || 'x1.0-xp1.1'
);

function channelOf(value) {
  return value === 'public' ? 'public' : 'development';
}

const CHANNEL = channelOf(
  process.env.PARAREL_RELEASE_CHANNEL || pkg.pararelChannel
);
const IS_PUBLIC = CHANNEL === 'public';

/* Strip the development segments (p… / xp…) for public display:
   1.0-p1.0-x1.0-xp1.0 -> 1.0-x1.0, x1.0-xp1.0 -> x1.0. */
function publicVersionOf(full) {
  return String(full)
    .split('-')
    .filter((seg) => !/^(?:p|xp)\d+\.\d+$/.test(seg))
    .join('-');
}

const PUBLIC_VERSION = publicVersionOf(FULL_VERSION);
const DISPLAY_VERSION = IS_PUBLIC ? PUBLIC_VERSION : FULL_VERSION;
const PARADOX_API_PUBLIC_VERSION = publicVersionOf(
  PARADOX_API_FULL_VERSION
);
const PARADOX_API_VERSION = IS_PUBLIC
  ? PARADOX_API_PUBLIC_VERSION
  : PARADOX_API_FULL_VERSION;

/* The four segments of the full form, for the version dialog's
   breakdown line. Missing segments (a public-form string) come
   back as ''. */
function segmentsOf(full) {
  const seg = { app: '', appDev: '', api: '', apiDev: '' };
  for (const part of String(full).split('-')) {
    if (/^\d+\.\d+$/.test(part) && !seg.app) seg.app = part;
    else if (/^p\d+\.\d+$/.test(part)) seg.appDev = part;
    else if (/^x\d+\.\d+$/.test(part)) seg.api = part;
    else if (/^xp\d+\.\d+$/.test(part)) seg.apiDev = part;
  }
  return seg;
}

const SEGMENTS = segmentsOf(FULL_VERSION);
/* Pararel public major.minor ("1.0"): what the UA / Client Hints
   brand carries, where the full display form does not belong. */
const APP_VERSION = SEGMENTS.app || '1.0';
const PARADOX_API_MAJOR = Number((SEGMENTS.api.match(/\d+/) || [1])[0]);

/* Pararel API (window.pararel, extension-facing): its own
   version track, a<major>.<minor> (a1.2; a1.0 at introduction),
   independent of the app / ParadoX API segments above. The
   shape is fixed within a major; see src/PARAREL_API.md.
   The single source of truth is package.json
   "pararelApiVersion"; src/pararel-api.js mirrors it for the
   pure API-shape module and a test keeps them in agreement. */
const PARAREL_API_VERSION = String(pkg.pararelApiVersion || 'a1.2');
const pararelApiPair = /^a(\d+)\.(\d+)$/.exec(PARAREL_API_VERSION);
const PARAREL_API_MAJOR = pararelApiPair ? Number(pararelApiPair[1]) : 1;
const PARAREL_API_MINOR = pararelApiPair ? Number(pararelApiPair[2]) : 0;

/* Parse any version string this project has used into a tuple
   that compares in release order:
     [appMajor, appMinor, appDevMajor, appDevMinor,
      apiMajor, apiMinor, apiDevMajor, apiDevMinor]
   A missing development segment means the public final of that
   track, which supersedes every development build of it, so it
   sorts after them (Infinity). Legacy forms: "1.0.1" (the old
   package version) sorts before 1.0-p1.0-x1.0-xp1.0, and the
   internal semver "1.0.0" is just the public track with no API
   segment. Unparseable input sorts as all zeroes. */
function parseVersion(value) {
  const text = String(value == null ? '' : value).trim();
  const seg = segmentsOf(text);
  const pair = (s) => {
    const m = /(\d+)\.(\d+)/.exec(s || '');
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  const app = pair(seg.app);
  if (!app) {
    const legacy = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
    if (legacy) {
      return [
        Number(legacy[1]),
        Number(legacy[2]),
        0,
        Number(legacy[3]),
        0,
        0,
        0,
        0
      ];
    }
    return [0, 0, 0, 0, 0, 0, 0, 0];
  }
  const appDev = pair(seg.appDev);
  const api = pair(seg.api);
  const apiDev = pair(seg.apiDev);
  return [
    app[0],
    app[1],
    appDev ? appDev[0] : Infinity,
    appDev ? appDev[1] : Infinity,
    api ? api[0] : 0,
    api ? api[1] : 0,
    apiDev ? apiDev[0] : Infinity,
    apiDev ? apiDev[1] : Infinity
  ];
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < pa.length; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

module.exports = {
  CHANNEL,
  IS_PUBLIC,
  FULL_VERSION,
  PUBLIC_VERSION,
  DISPLAY_VERSION,
  APP_VERSION,
  SEGMENTS,
  PARADOX_API_VERSION,
  PARADOX_API_FULL_VERSION,
  PARADOX_API_PUBLIC_VERSION,
  PARADOX_API_MAJOR,
  PARAREL_API_VERSION,
  PARAREL_API_MAJOR,
  PARAREL_API_MINOR,
  INTERNAL_VERSION: String(pkg.version || '1.0.0'),
  publicVersionOf,
  segmentsOf,
  parseVersion,
  compareVersions
};
