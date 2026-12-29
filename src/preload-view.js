'use strict';
/* Preload for web page views (all modes).
 *
 * Browser identity: navigator.userAgentData is wrapped so its
 * brand list carries "ParadoX" next to "Chromium", matching the
 * User-Agent and the sec-ch-ua headers the main process sends
 * (see logic.browserIdentity). Chromium's own values (platform,
 * architecture, GREASE brand, ...) pass through untouched; only
 * our own brand is added, the same way Brave/Vivaldi name
 * themselves. No "Google Chrome" brand is claimed.
 *
 * On Google accounts hosts (accounts.google.com /
 * accounts.youtube.com) userAgentData is not wrapped: the tab
 * presents Electron's plain UA there, and userAgentData stays
 * exactly as Chromium provides it.
 *
 * navigator.userAgent pinning, mismatch only: the main process
 * switches the webContents UA at navigation start, but a
 * redirect landing (DMM OAuth into Google sign-in, or the
 * callback back out) commits before that switch can happen —
 * switching mid-redirect breaks the navigation, and switching
 * on commit reloads the landing page. So when the document's
 * navigator.userAgent disagrees with the identity its host
 * should present, it is pinned to the right string before page
 * scripts run. Direct entries and ordinary browsing already
 * match and are left completely untouched.
 *
 * Login-form capture bridge, normal mode only: a single one-way
 * channel so the injected watcher can hand a submitted credential
 * to the main process, which asks whether to save it. Nothing is
 * exposed back to the page: no passwords, no vault access. The
 * main process derives the origin from the view's real URL.
 *
 * Passkeys are deliberately not touched: the v0.3.11
 * navigator.credentials guard was removed so sites can attempt
 * WebAuthn; if the platform prompt fails, the site's own error
 * page offers another sign-in method. */
const { contextBridge, ipcRenderer, webFrame } = require('electron');

const modeArg = process.argv.find((a) => a.startsWith('--paradox-mode='));
const mode = modeArg ? modeArg.slice('--paradox-mode='.length) : 'normal';
const versionArg = process.argv.find((a) => a.startsWith('--paradox-version='));
const appVersion = versionArg
  ? versionArg.slice('--paradox-version='.length)
  : '1.0.0';
const appMajor = appVersion.split('.')[0] || '1';

/* Runs in the page's main world before page scripts (verified
   locally), so sites reading userAgentData at load see the same
   brands the headers carry. Best effort: if anything about the
   platform object is unexpected, the original is left alone. */
const onGoogleAccounts = (() => {
  try {
    return (
      location.protocol === 'https:' &&
      (location.hostname === 'accounts.google.com' ||
        location.hostname === 'accounts.youtube.com')
    );
  } catch (_e) {
    return false;
  }
})();

const argValue = (name) => {
  const arg = process.argv.find((a) => a.startsWith(name + '='));
  return arg ? arg.slice(name.length + 1) : '';
};
const desiredUa = onGoogleAccounts
  ? argValue('--paradox-electron-ua')
  : argValue('--paradox-identity-ua');
if (desiredUa) {
  webFrame
    .executeJavaScript(
      `(function () {
    try {
      var desired = ${JSON.stringify(desiredUa)};
      if (navigator.userAgent === desired) return;
      Object.defineProperty(navigator, 'userAgent', {
        get: function () { return desired; },
        configurable: true, enumerable: true
      });
      Object.defineProperty(navigator, 'appVersion', {
        get: function () {
          return desired.replace(/^Mozilla\\//, '');
        },
        configurable: true, enumerable: true
      });
    } catch (e) { /* keep the platform value */ }
  })();`
    )
    .catch(() => {});
}

if (!onGoogleAccounts)
  webFrame
    .executeJavaScript(
      `(function () {
  try {
    var orig = navigator.userAgentData;
    if (!orig || !orig.brands) return;
    var major = ${JSON.stringify(appMajor)};
    var full = ${JSON.stringify(appVersion)};
    function withBrand(list, version) {
      var out = (list || []).map(function (b) {
        return { brand: b.brand, version: b.version };
      });
      if (!out.some(function (b) { return b.brand === 'ParadoX'; })) {
        var at = out.findIndex(function (b) {
          return b.brand === 'Chromium';
        });
        out.splice(at >= 0 ? at + 1 : out.length, 0,
          { brand: 'ParadoX', version: version });
      }
      return out;
    }
    var wrapped = {
      brands: withBrand(orig.brands, major),
      mobile: orig.mobile,
      platform: orig.platform,
      getHighEntropyValues: function (hints) {
        return orig.getHighEntropyValues(hints).then(function (values) {
          var out = Object.assign({}, values);
          if (out.brands) out.brands = withBrand(out.brands, major);
          if (out.fullVersionList) {
            out.fullVersionList = withBrand(out.fullVersionList, full);
          }
          return out;
        });
      },
      toJSON: function () {
        return {
          brands: wrapped.brands,
          mobile: wrapped.mobile,
          platform: wrapped.platform
        };
      }
    };
    Object.defineProperty(navigator, 'userAgentData', {
      value: wrapped, configurable: true, enumerable: true
    });
  } catch (e) { /* keep the platform object as-is */ }
})();`
    )
    .catch(() => {});

if (mode === 'normal') {
  contextBridge.exposeInMainWorld('__paradoxCred', {
    submit: (username, password) => {
      ipcRenderer.send('paradox:cred-captured', {
        username: String(username || '').slice(0, 512),
        password: String(password || '').slice(0, 512)
      });
    }
  });
}
