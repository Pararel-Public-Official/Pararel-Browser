'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const PApi = require('../src/pararel-api');
const Version = require('../src/version');
const Ext = require('../src/extensions');
const pkg = require('../package.json');

test('pararel api: version a1.2 agrees everywhere', () => {
  assert.strictEqual(PApi.API_VERSION, 'a1.2');
  assert.strictEqual(Version.PARAREL_API_VERSION, 'a1.2');
  assert.strictEqual(pkg.pararelApiVersion, 'a1.2');
  assert.strictEqual(Version.PARAREL_API_MAJOR, 1);
  assert.strictEqual(Version.PARAREL_API_MINOR, 2);
  assert.deepStrictEqual(PApi.parseApiVersion('a1.0'), {
    major: 1,
    minor: 0
  });
  assert.strictEqual(PApi.parseApiVersion('1.0'), null);
  assert.strictEqual(PApi.apiCompatible('a1.0'), true);
  assert.strictEqual(PApi.apiCompatible('a1.1'), true);
  assert.strictEqual(PApi.apiCompatible('a1.2'), true);
  assert.strictEqual(PApi.apiCompatible('a2.0'), false);
});

test('pararel api: every method maps to an independent permission', () => {
  const keys = new Set(Object.values(PApi.PERMISSIONS));
  assert.strictEqual(keys.size, 24);
  for (const [method, need] of Object.entries(PApi.METHODS)) {
    assert.ok(method.startsWith('pararel.'), method);
    if (need !== null) assert.ok(keys.has(need), method + ' -> ' + need);
  }
  assert.strictEqual(PApi.permissionForMethod('pararel.version'), null);
  assert.strictEqual(
    PApi.permissionForMethod('pararel.teleporter.list'),
    'teleporterRead'
  );
  assert.strictEqual(
    PApi.permissionForMethod('pararel.teleporter.jump'),
    'teleporterWrite'
  );
  assert.strictEqual(PApi.permissionForMethod('pararel.nope'), undefined);
  assert.strictEqual(
    PApi.permissionForMethod('pararel.summary.summarizePage'),
    'summaryRead'
  );
  assert.strictEqual(
    PApi.permissionForMethod('pararel.summary.open'),
    'summaryWrite'
  );
  /* a1.2 inheritance / tree / section-sync permissions are
     independent of each other and of summary. */
  assert.strictEqual(
    PApi.permissionForMethod('pararel.inheritance.detach'),
    'inheritanceWrite'
  );
  assert.strictEqual(
    PApi.permissionForMethod('pararel.sectionTree.list'),
    'sectionTreeRead'
  );
  assert.strictEqual(
    PApi.permissionForMethod('pararel.tabTree.setParent'),
    'sectionTreeWrite'
  );
  assert.strictEqual(
    PApi.permissionForMethod('pararel.sectionSync.set'),
    'sectionSyncWrite'
  );
  const inheritanceReadOnly = PApi.grantedFromPermissions([
    'pararelInheritanceRead'
  ]);
  assert.strictEqual(inheritanceReadOnly.inheritanceRead, true);
  assert.strictEqual(inheritanceReadOnly.inheritanceWrite, false);
  assert.strictEqual(inheritanceReadOnly.sectionTreeRead, false);
  assert.strictEqual(inheritanceReadOnly.sectionSyncWrite, false);
  const summaryReadOnly = PApi.grantedFromPermissions([
    'pararelSummaryRead'
  ]);
  assert.strictEqual(summaryReadOnly.summaryRead, true);
  assert.strictEqual(summaryReadOnly.summaryWrite, false);
  /* Read does not imply write and vice versa. */
  const readOnly = PApi.grantedFromPermissions(['pararelTeleporterRead']);
  assert.strictEqual(readOnly.teleporterRead, true);
  assert.strictEqual(readOnly.teleporterWrite, false);
  const writeOnly = PApi.grantedFromPermissions(['pararelTeleporterWrite']);
  assert.strictEqual(writeOnly.teleporterRead, false);
  assert.strictEqual(writeOnly.teleporterWrite, true);
  assert.strictEqual(
    PApi.permissionNameForKey('syncControl'),
    'pararelSyncControl'
  );
});

test('pararel api: manifest grants are required-only and labelled', () => {
  const granted = Ext.paradoxPermissions({
    permissions: ['pararelNavigationWrite', 'pararelSyncRead'],
    optional_permissions: ['pararelUpdateControl']
  });
  assert.strictEqual(granted.pararel.navigationWrite, true);
  assert.strictEqual(granted.pararel.navigationRead, false);
  assert.strictEqual(granted.pararel.syncRead, true);
  assert.strictEqual(granted.pararel.updateControl, false);
  const summary = Ext.permissionSummary({
    manifest_version: 3,
    name: 'x',
    version: '1',
    permissions: Object.keys(PApi.PERMISSIONS)
  });
  assert.strictEqual(summary.permissions.length, 24);
  for (const p of summary.permissions) {
    assert.ok(p.label && p.label !== p.name, p.name);
  }
});

test('pararel api: patch validation rejects bad fields, ignores unknown', () => {
  assert.deepStrictEqual(
    PApi.validateNavigationPatch({ mode: 'gravity', ancestorCount: 0 }),
    { patch: { mode: 'gravity', ancestorCount: 0 } }
  );
  assert.strictEqual(
    PApi.validateNavigationPatch({ mode: 'fish-eye' }).error,
    'mode'
  );
  assert.strictEqual(
    PApi.validateNavigationPatch({ ancestorCount: 6 }).error,
    'ancestorCount'
  );
  assert.deepStrictEqual(
    PApi.validateAppearancePatch({
      uiStyle: 'rainbow',
      background: { target: 'home', presetId: null },
      futureField: true
    }),
    {
      patch: {
        uiStyle: 'rainbow',
        background: { target: 'home', presetId: null }
      }
    }
  );
  assert.strictEqual(
    PApi.validateAppearancePatch({ theme: 'sepia' }).error,
    'theme'
  );
  assert.deepStrictEqual(
    PApi.validateTranslationPatch({
      auto: true,
      target: 'ja',
      excludedSites: [' Example.COM ', 42, '']
    }),
    {
      patch: { auto: true, target: 'ja', excludedSites: ['example.com'] }
    }
  );
  assert.strictEqual(
    PApi.validateTranslationPatch({ pdfViewer: 'other' }).error,
    'pdfViewer'
  );
  assert.deepStrictEqual(
    PApi.validateSummaryPatch({ count: 8, showTranslation: false }),
    { patch: { count: 8, showTranslation: false } }
  );
  assert.strictEqual(PApi.validateSummaryPatch({ count: 6 }).error, 'count');
  assert.strictEqual(
    PApi.validateSummaryPatch({ showTranslation: 'yes' }).error,
    'showTranslation'
  );
  assert.strictEqual(PApi.isValidCombo('ctrl+shift+t'), true);
  assert.strictEqual(PApi.isValidCombo('tab'), true);
  assert.strictEqual(PApi.isValidCombo(''), true);
  assert.strictEqual(PApi.isValidCombo('Ctrl+T'), false);
  assert.strictEqual(PApi.cleanColor('#8b5cf6'), '#8b5cf6');
  assert.strictEqual(PApi.cleanColor('purple'), null);
});

test('pararel api: preload surface matches the method table', () => {
  const preload = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'preload-extension.js'),
    'utf8'
  );
  assert.ok(preload.includes("exposeInMainWorld('pararel'"));
  assert.ok(preload.includes("apiVersion: 'a1.2'"));
  for (const method of Object.keys(PApi.METHODS)) {
    assert.ok(
      preload.includes("call('" + method + "'"),
      'preload missing ' + method
    );
  }
  const main = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main.js'),
    'utf8'
  );
  assert.ok(main.includes('...PararelApi.METHODS'));
  /* The internal renderer bridge must not be exposed as-is. */
  assert.ok(!preload.includes('paradox:ext-api-request'));
});

test('pararel api: sample extension declares only what it uses', () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'samples',
        'pararel-api-sample',
        'manifest.json'
      ),
      'utf8'
    )
  );
  for (const p of manifest.permissions) {
    assert.ok(p in PApi.PERMISSIONS, p);
  }
  assert.ok(!manifest.permissions.includes('pararelTeleporterWrite'));
});
