'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Ai = require('../src/ai');

test('normalizeSettings: defaults keep avatar off and theme light', () => {
  const s = Ai.normalizeSettings(null);
  assert.equal(s.theme, 'light');
  assert.equal(s.uiStyle, 'pararel');
  assert.equal(s.backgroundBlur, true);
  assert.equal(s.colorTheme, 'violet');
  assert.equal(s.navHoverMode, 'cascade');
  assert.equal(s.hcAncestorCount, 3);
  assert.equal(s.userCss, '');
  assert.equal(s.userCssEnabled, false);
  assert.equal(s.aiEnabled, false);
  assert.equal(s.aiAvatar, false);
  assert.equal(s.onboarded, false);
  assert.equal(s.pdfViewer, 'pararel');
  assert.equal(s.backgrounds.home.mode, 'default');
  assert.equal(s.backgrounds.chrome.mode, 'default');
});

test('normalizeSettings: keeps valid values, drops junk', () => {
  const s = Ai.normalizeSettings({
    onboarded: true,
    uiStyle: 'rainbow',
    backgroundBlur: false,
    theme: 'light',
    colorTheme: 'ocean',
    navHoverMode: 'hoverclick',
    hcAncestorCount: 5,
    userCss: '#chrome { opacity: .9; }',
    userCssEnabled: true,
    aiEnabled: true,
    aiProvider: 'anthropic',
    aiAvatar: true,
    backgrounds: {
      home: {
        mode: 'slideshow',
        intervalSec: 1,
        images: [
          { id: 'a.png', name: 'a' },
          { id: 'b.png', name: 'b' },
          { id: '../evil.png', name: 'x' }
        ]
      },
      chrome: { mode: 'image', images: [] }
    }
  });
  assert.equal(s.theme, 'light');
  assert.equal(s.uiStyle, 'rainbow');
  assert.equal(s.backgroundBlur, false);
  assert.equal(s.colorTheme, 'ocean');
  assert.equal(s.navHoverMode, 'hoverclick');
  assert.equal(
    Ai.normalizeSettings({ navHoverMode: 'hoverclick-vertical' })
      .navHoverMode,
    'hoverclick-vertical'
  );
  assert.equal(
    Ai.normalizeSettings({ navHoverMode: 'hoverclick-cascade-layout' })
      .navHoverMode,
    'hoverclick-cascade-layout'
  );
  assert.equal(
    Ai.normalizeSettings({ navHoverMode: 'hoverclick-tree-view' })
      .navHoverMode,
    'hoverclick-tree-view'
  );
  assert.equal(
    Ai.normalizeSettings({ navHoverMode: 'gravity' }).navHoverMode,
    'gravity'
  );
  assert.equal(s.hcAncestorCount, 5);
  assert.equal(Ai.normalizeSettings({ pdfViewer: 'builtin' }).pdfViewer, 'builtin');
  assert.equal(Ai.normalizeSettings({ pdfViewer: 'junk' }).pdfViewer, 'pararel');
  assert.equal(Ai.normalizeSettings({ hcAncestorCount: 1 }).hcAncestorCount, 1);
  assert.equal(Ai.normalizeSettings({ hcAncestorCount: 2 }).hcAncestorCount, 2);
  assert.equal(Ai.normalizeSettings({ hcAncestorCount: 0 }).hcAncestorCount, 0);
  assert.equal(Ai.normalizeSettings({ hcAncestorCount: 6 }).hcAncestorCount, 3);
  assert.equal(s.userCss, '#chrome { opacity: .9; }');
  assert.equal(s.userCssEnabled, true);
  assert.equal(s.aiProvider, 'anthropic');
  assert.equal(s.aiAvatar, true);
  assert.equal(s.backgrounds.home.mode, 'slideshow');
  assert.equal(s.backgrounds.home.intervalSec, 3); // clamped
  assert.equal(s.backgrounds.home.images.length, 2); // traversal dropped
  assert.equal(s.backgrounds.chrome.mode, 'default'); // no images
});

test('normalizeSettings: preset background ids survive, junk dropped', () => {
  const s = Ai.normalizeSettings({
    backgrounds: {
      home: {
        mode: 'image',
        images: [{ id: 'preset:rainbow-flow.svg', name: 'Rainbow flow' }]
      },
      chrome: {
        mode: 'slideshow',
        images: [
          { id: 'preset:../evil.png', name: 'x' },
          { id: 'preset:ocean.svg', name: 'Ocean' },
          { id: 'abc123.png', name: 'mine' }
        ]
      }
    }
  });
  assert.equal(s.backgrounds.home.mode, 'image');
  assert.equal(s.backgrounds.home.images[0].id, 'preset:rainbow-flow.svg');
  assert.deepEqual(
    s.backgrounds.chrome.images.map((i) => i.id),
    ['preset:ocean.svg', 'abc123.png']
  );
  assert.equal(Ai.isPresetBgId('preset:ocean.svg'), true);
  assert.equal(Ai.isPresetBgId('abc123.png'), false);
  assert.equal(Ai.isValidBgId('preset:..%2fsecret'), false);
});

test('nextSlideIndex wraps', () => {
  assert.equal(Ai.nextSlideIndex(-1, 3), 0);
  assert.equal(Ai.nextSlideIndex(0, 3), 1);
  assert.equal(Ai.nextSlideIndex(2, 3), 0);
  assert.equal(Ai.nextSlideIndex(0, 0), -1);
});

test('buildAiRequest: openai chat completions with page attached', () => {
  const req = Ai.buildAiRequest({
    provider: 'openai',
    apiKey: 'dummy-openai-key',
    model: '',
    messages: [{ role: 'user', content: '要約して' }],
    page: { title: '題', url: 'https://example.com/', text: '本文' }
  });
  assert.equal(req.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer dummy-openai-key');
  assert.equal(req.body.model, 'gpt-4o-mini');
  assert.equal(req.body.messages[0].role, 'system');
  assert.match(req.body.messages[1].content, /現在のページ/);
  assert.match(req.body.messages[1].content, /本文/);
});

test('buildAiRequest: anthropic messages format', () => {
  const req = Ai.buildAiRequest({
    provider: 'anthropic',
    apiKey: 'dummy-anthropic-key',
    model: 'claude-x',
    messages: [{ role: 'user', content: 'hi' }]
  });
  assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(req.headers['x-api-key'], 'dummy-anthropic-key');
  assert.equal(req.body.model, 'claude-x');
  assert.ok(req.body.system);
  assert.equal(req.body.messages.length, 1);
});

test('buildAiRequest: muse needs an https endpoint and a model', () => {
  assert.equal(
    Ai.buildAiRequest({
      provider: 'muse',
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }]
    }).error,
    'no-endpoint'
  );
  assert.equal(
    Ai.buildAiRequest({
      provider: 'muse',
      apiKey: 'k',
      model: '',
      endpoint: 'https://example.com/v1/chat/completions',
      messages: [{ role: 'user', content: 'hi' }]
    }).error,
    'no-model'
  );
  const req = Ai.buildAiRequest({
    provider: 'muse',
    apiKey: 'k',
    model: 'muse-1',
    endpoint: 'https://example.com/v1/chat/completions',
    messages: [{ role: 'user', content: 'hi' }]
  });
  assert.equal(req.url, 'https://example.com/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer k');
});

test('buildAiRequest: no key / no messages', () => {
  assert.equal(
    Ai.buildAiRequest({
      provider: 'openai',
      apiKey: '',
      messages: [{ role: 'user', content: 'hi' }]
    }).error,
    'no-api-key'
  );
  assert.equal(
    Ai.buildAiRequest({
      provider: 'openai',
      apiKey: 'k',
      messages: []
    }).error,
    'no-messages'
  );
});

test('parseAiResponse: openai and anthropic shapes (mocked)', () => {
  assert.equal(
    Ai.parseAiResponse('openai', {
      choices: [{ message: { content: '答え' } }]
    }),
    '答え'
  );
  assert.equal(
    Ai.parseAiResponse('anthropic', {
      content: [
        { type: 'text', text: '答' },
        { type: 'text', text: 'え' }
      ]
    }),
    '答え'
  );
  assert.equal(Ai.parseAiResponse('openai', {}), null);
  assert.equal(Ai.parseAiResponse('anthropic', null), null);
});

test('normalizeSettings: unknown colour theme falls back, user CSS capped', () => {
  const s = Ai.normalizeSettings({
    colorTheme: 'rainbow',
    uiStyle: 'chrome',
    userCss: 'x'.repeat(Ai.USER_CSS_MAX + 100),
    userCssEnabled: 'yes'
  });
  assert.equal(s.colorTheme, 'violet');
  assert.equal(s.uiStyle, 'pararel');
  assert.equal(s.navHoverMode, 'cascade');
  assert.equal(s.userCss.length, Ai.USER_CSS_MAX);
  assert.equal(s.userCssEnabled, false);
  assert.ok(Ai.COLOR_THEMES.some((t) => t.id === 'mono'));
});

test('normalizeSettings: old paradox uiStyle migrates to rainbow', () => {
  assert.equal(Ai.normalizeSettings({ uiStyle: 'paradox' }).uiStyle, 'rainbow');
  assert.equal(Ai.normalizeSettings({}).backgroundBlur, true);
});
