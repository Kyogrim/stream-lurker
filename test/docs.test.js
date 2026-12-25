// The documents people and agents follow, where a wrong line does damage.
//   audit 5   README promised that Ghost Mode stops decoding; it stops drawing
//   audit 76  the profile-copy recipes keep the step that protects the Windows
//             sign-in entry, and give the reason that is still true
// Run: node --test test/docs.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

test('CLAUDE.md and AGENTS.md carry the same project section', () => {
  const section = f => { const s = read(f); return s.slice(s.indexOf('\n## This project')); };
  assert.ok(section('CLAUDE.md').length > 1000);
  assert.equal(section('AGENTS.md'), section('CLAUDE.md'));
});

test('every test file belongs to a group the layout table names', () => {
  for (const f of ['CLAUDE.md', 'AGENTS.md']) {
    const row = read(f).split('\n').find(l => l.startsWith('| `test/` |'));
    const groups = [...row.matchAll(/`([\w-]+?)(-\*)?`/g)].map(([, name, any]) => (any ? `${name}-` : name));
    const named = t => groups.some(g => (g.endsWith('-') ? t.startsWith(g) : t === g));
    const files = fs.readdirSync(__dirname).filter(t => t.endsWith('.test.js')).map(t => t.slice(0, -'.test.js'.length));
    assert.deepEqual(files.filter(t => !named(t)), [], f);
  }
});

test('audit 5: README says what Ghost Mode does, not that it stops the stream', () => {
  const readme = read('README.md');
  assert.doesNotMatch(readme, /suspends?\s+(video\s+)?decoding|auto-suspends/i);
  assert.match(readme, /Ghost Mode stops drawing the picture[\s\S]*?keeps running and downloading/);
});

test('audit 76: the recipes switch launchOnStartup off in the copy, for packaged builds', () => {
  for (const f of ['README.md', 'CLAUDE.md', 'AGENTS.md']) {
    const text = read(f);
    assert.match(text, /c\.launchOnStartup=false/, f);
    // main.js writes no sign-in entry unless the app is packaged.
    assert.doesNotMatch(text, /(source|dev) build that sees it on\s+(# )?registers/, f);
    assert.match(text, /`?npm start`? build never touches the Windows\s+sign-in entry/, f);
  }
});
