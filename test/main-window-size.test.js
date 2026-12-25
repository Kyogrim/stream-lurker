// The dashboard window never asks for more than the screen has (audit 66).
// Run: node --test test/main-window-size.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fitWindow } = require('../main/window-size');

const size = (width, height, minWidth, minHeight) => ({ width, height, minWidth, minHeight });

test('66: a screen with room gets the full size', () => {
  assert.deepEqual(fitWindow({ x: 0, y: 0, width: 2560, height: 1392 }), size(1200, 800, 1000, 700));
  assert.deepEqual(fitWindow({ width: 1200, height: 800 }), size(1200, 800, 1000, 700));
});

test('66: a small one caps the size and the minimum', () => {
  assert.deepEqual(fitWindow({ width: 1280, height: 672 }), size(1200, 672, 1000, 672), '1080p at 150%');
  assert.deepEqual(fitWindow({ width: 1366, height: 720 }), size(1200, 720, 1000, 700), 'a 1366x768 laptop');
  assert.deepEqual(fitWindow({ width: 960, height: 492 }), size(960, 492, 960, 492), '1080p at 200%');
});

test('66: a display that reports no area gets the full size, not an empty window', () => {
  for (const none of [undefined, {}, { width: 0, height: 0 }]) {
    assert.deepEqual(fitWindow(none), size(1200, 800, 1000, 700));
  }
});

test('66: createMainWindow takes its size from here', () => {
  const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = mainJs.indexOf('function createMainWindow() {');
  const options = mainJs.slice(start, mainJs.indexOf('webPreferences', start));
  assert.match(options, /\.\.\.fitWindow\(screen\.getPrimaryDisplay\(\)\.workArea\)/);
  assert.doesNotMatch(options, /\b(?:min)?(?:width|height):\s*\d/i, 'no fixed size beside it');
  assert.match(mainJs, /const \{[^}]*\bscreen\b[^}]*\} = require\('electron'\);/);
});
