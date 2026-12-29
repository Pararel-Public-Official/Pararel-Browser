'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const I18n = require('../src/i18n');
const Ai = require('../src/ai');

const BUILTIN = ['en', 'ja', 'es', 'pt', 'fr', 'ru', 'zh', 'hi'];

test('i18n: English is the base, missing keys fall back to it', () => {
  I18n.registerPack('xx-test', {
    __meta: { code: 'xx-test', label: 'Test', nativeLabel: 'Test' },
    'common.cancel': 'XX-Cancel'
  });
  I18n.setLanguage('xx-test');
  assert.equal(I18n.t('common.cancel'), 'XX-Cancel');
  // not in the test pack -> English base
  assert.equal(I18n.t('common.home'), 'Home');
  // nowhere -> the key itself, never blank
  assert.equal(I18n.t('no.such.key'), 'no.such.key');
  I18n.setLanguage('ja');
});

test('i18n: placeholders', () => {
  I18n.setLanguage('en');
  assert.equal(I18n.t('history.moreCount', { count: 3 }), '… 3 more');
  assert.equal(
    I18n.t('section.deleteTitle', { name: 'Work' }),
    'Delete section "Work"'
  );
  // missing param leaves the placeholder visible
  assert.match(I18n.t('history.moreCount'), /\{count\}/);
  I18n.setLanguage('ja');
  assert.equal(I18n.t('history.moreCount', { count: 3 }), '… あと3件');
});

test('i18n: every built-in pack covers exactly the English keys', () => {
  const enKeys = I18n.packKeys('en').sort();
  assert.ok(enKeys.length > 600);
  for (const code of BUILTIN) {
    assert.deepEqual(
      I18n.packKeys(code).sort(),
      enKeys,
      code + ' key set differs from en'
    );
    for (const key of enKeys) {
      assert.equal(typeof I18n.getPack(code)[key], 'string', code + ':' + key);
      assert.ok(I18n.getPack(code)[key].length > 0, code + ':' + key);
    }
  }
  const labels = I18n.availableLanguages()
    .filter((l) => BUILTIN.includes(l.code))
    .map((l) => l.nativeLabel);
  assert.deepEqual(
    labels.sort(),
    [
      'हिन्दी',
    'English',
    'Español',
    'Français',
    'Português',
    'Русский',
    '中文',
      '日本語'
    ].sort()
  );
});

test('i18n: keys used in source exist in the English base pack', () => {
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'locales') walk(full);
      } else if (/\.(js|html)$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(root);
  const used = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\btr\('([^']+)'/g)) used.add(m[1]);
    for (const m of text.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
      used.add(m[1]);
    }
    for (const m of text.matchAll(
      /(?:labelKey|descKey|kindKey|nameKey):\s*'([^']+)'/g
    )) {
      used.add(m[1]);
    }
  }
  assert.ok(used.size > 400);
  const missing = [...used].filter((k) => !I18n.has(k, 'en'));
  assert.deepEqual(missing, []);
});

test('i18n: user pack sanitising never throws and drops junk', () => {
  assert.equal(I18n.sanitizePack(null), null);
  assert.equal(I18n.sanitizePack('nope'), null);
  assert.equal(I18n.sanitizePack({ meta: { code: '../evil' } }), null);
  const clean = I18n.sanitizePack({
    meta: { code: 'xx', label: 'Example', nativeLabel: 'Example' },
    messages: {
      'common.cancel': 'Cancel!',
      'bad key!': 'dropped',
      'common.home': 42
    }
  });
  assert.equal(clean.code, 'xx');
  assert.equal(clean.pack['common.cancel'], 'Cancel!');
  assert.equal(clean.pack['bad key!'], undefined);
  assert.equal(clean.pack['common.home'], undefined);
  // flat form, code from file name
  const flat = I18n.sanitizePack({ 'common.cancel': 'Flat' }, 'yy');
  assert.equal(flat.code, 'yy');
  assert.equal(flat.pack['common.cancel'], 'Flat');
});

test('i18n: user pack merges over a built-in of the same code', () => {
  const before = I18n.getPack('ja')['common.home'];
  I18n.registerPack(
    'ja',
    { 'common.cancel': 'キャンセル（上書き）' },
    { merge: true }
  );
  I18n.setLanguage('ja');
  assert.equal(I18n.t('common.cancel'), 'キャンセル（上書き）');
  assert.equal(I18n.t('common.home'), before);
  // restore built-in for other tests
  I18n.registerPack('ja', require('../src/locales/ja'));
});

test('settings: language defaults to Japanese, keeps valid codes', () => {
  assert.equal(Ai.defaultSettings().language, 'ja');
  assert.equal(Ai.normalizeSettings({ language: 'es' }).language, 'es');
  assert.equal(Ai.normalizeSettings({ language: 'pt-BR' }).language, 'pt-BR');
  assert.equal(Ai.normalizeSettings({ language: '../x' }).language, 'ja');
  assert.equal(Ai.normalizeSettings({}).language, 'ja');
});

test('settings: language auto survives normalising (sync from ParadoX)', () => {
  assert.equal(Ai.normalizeSettings({ language: 'auto' }).language, 'auto');
  // ...while explicit codes keep passing through untouched
  assert.equal(Ai.normalizeSettings({ language: 'hi' }).language, 'hi');
});

test('i18n: auto resolves the OS locale against loaded packs', () => {
  assert.equal(I18n.resolveLanguage('auto', 'ja-JP'), 'ja');
  assert.equal(I18n.resolveLanguage('auto', 'en-US'), 'en');
  assert.equal(I18n.resolveLanguage('auto', 'pt-BR'), 'pt');
  assert.equal(I18n.resolveLanguage('auto', 'zh-Hans-CN'), 'zh');
  assert.equal(I18n.resolveLanguage('auto', 'es_419'), 'es');
  // no matching pack, or no locale at all -> English base
  assert.equal(I18n.resolveLanguage('auto', 'de-DE'), 'en');
  assert.equal(I18n.resolveLanguage('auto', ''), 'en');
  assert.equal(I18n.resolveLanguage('auto', null), 'en');
  // explicit codes are never rewritten by the locale
  assert.equal(I18n.resolveLanguage('es', 'ja-JP'), 'es');
  assert.equal(I18n.resolveLanguage('pt-BR', 'ja-JP'), 'pt-BR');
});

test('i18n: auto prefers a user pack matching the full locale', () => {
  I18n.registerPack('pt-BR', {
    __meta: { code: 'pt-BR', label: 'Português (BR)', nativeLabel: 'Português (BR)' },
    'common.home': 'Início (BR)'
  });
  assert.equal(I18n.resolveLanguage('auto', 'pt-BR'), 'pt-BR');
  assert.equal(I18n.resolveLanguage('auto', 'pt-PT'), 'pt');
});

test('i18n: setLanguage(auto) renders the locale, keeps the selection', () => {
  I18n.setSystemLocale('fr-FR');
  assert.equal(I18n.setLanguage('auto'), 'fr');
  assert.equal(I18n.getLanguage(), 'fr');
  assert.equal(I18n.getSelectedLanguage(), 'auto');
  assert.equal(I18n.t('settings.language'), 'Langue');
  // locale change while auto is selected re-resolves
  I18n.setSystemLocale('de-DE');
  assert.equal(I18n.getLanguage(), 'en');
  // explicit selection is unaffected by later locale changes
  I18n.setLanguage('ja');
  I18n.setSystemLocale('fr-FR');
  assert.equal(I18n.getLanguage(), 'ja');
  I18n.setSystemLocale('');
});

test('i18n: auto is reserved and cannot be a user pack code', () => {
  assert.equal(I18n.sanitizePack({ meta: { code: 'auto' } }), null);
  assert.equal(I18n.sanitizePack({ 'common.home': 'x' }, 'auto'), null);
});
