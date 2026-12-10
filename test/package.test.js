'use strict';

// Checks the built package is what Node-RED needs: every registered node has its
// runtime .js and editor .html side by side, icons sit in an `icons` folder next
// to them, and the npm tarball ships those files and nothing from src/.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const nodes = pkg['node-red'].nodes;

test('every node-red node has its .js and .html in dist', () => {
  assert.ok(Object.keys(nodes).length >= 13, 'expected the 13 node types');
  for (const [type, file] of Object.entries(nodes)) {
    const js = path.join(root, file);
    assert.ok(fs.existsSync(js), `${type}: missing ${file}`);
    const html = js.replace(/\.js$/, '.html');
    assert.ok(fs.existsSync(html), `${type}: missing ${path.relative(root, html)}`);
    assert.match(fs.readFileSync(html, 'utf8'), new RegExp(`registerType\\(\\s*['"]${type}['"]`), `${type}: html does not register the type`);
  }
});

test('icons referenced by the editor exist next to the node html', () => {
  for (const [type, file] of Object.entries(nodes)) {
    const html = fs.readFileSync(path.join(root, file.replace(/\.js$/, '.html')), 'utf8');
    for (const [, icon] of html.matchAll(/icon:\s*['"]([^'"]+\.png)['"]/g)) {
      const iconPath = path.join(root, path.dirname(file), 'icons', icon);
      assert.ok(fs.existsSync(iconPath), `${type}: missing icon ${path.relative(root, iconPath)}`);
    }
  }
});

test('npm tarball ships dist and leaves sources and local tooling out', () => {
  const [report] = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }),
  );
  const files = report.files.map((f) => f.path);

  for (const file of Object.values(nodes)) {
    const rel = path.normalize(file);
    assert.ok(files.includes(rel), `tarball misses ${rel}`);
    assert.ok(files.includes(rel.replace(/\.js$/, '.html')), `tarball misses ${rel.replace(/\.js$/, '.html')}`);
  }
  for (const forbidden of ['src/', 'test/', 'docker/', 'local-env/', '.vscode/']) {
    assert.ok(!files.some((f) => f.startsWith(forbidden)), `tarball should not contain ${forbidden}`);
  }
});
