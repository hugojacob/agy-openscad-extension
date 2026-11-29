import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');

test('package.json defines valid VS Code Web Extension manifest', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.browser, './dist/extension.js');
  assert.ok(pkg.contributes.languages.some((l: { id: string }) => l.id === 'openscad'));
  assert.ok(pkg.contributes.grammars.some((g: { language: string }) => g.language === 'openscad'));
  assert.ok(
    pkg.contributes.commands.some(
      (c: { command: string }) => c.command === 'openscad.openPreviewToSide'
    )
  );
  assert.ok(existsSync(join(ROOT, pkg.icon)));
});

test('OpenSCAD TextMate grammar and language configuration are valid JSON', () => {
  const grammar = JSON.parse(
    readFileSync(join(ROOT, 'syntaxes/openscad.tmLanguage.json'), 'utf8')
  );
  assert.equal(grammar.scopeName, 'source.scad');
  assert.ok(Array.isArray(grammar.patterns) && grammar.patterns.length > 0);

  const langCfg = JSON.parse(readFileSync(join(ROOT, 'language-configuration.json'), 'utf8'));
  assert.equal(langCfg.comments.lineComment, '//');
});

test('build script produces valid extension, webview, and worker bundles', () => {
  execFileSync('node', [join(ROOT, 'scripts/build.mjs')], { cwd: ROOT, stdio: 'pipe' });

  const expectedFiles = [
    'dist/extension.js',
    'dist/webview/app.js',
    'dist/webview/worker.js',
    'dist/webview/styles.css',
  ];
  for (const rel of expectedFiles) {
    const full = join(ROOT, rel);
    assert.ok(existsSync(full), `Expected build artifact ${rel}`);
  }

  // Verify generated bundles parse cleanly as valid JS syntax
  execFileSync('node', ['--check', join(ROOT, 'dist/extension.js')]);
  execFileSync('node', ['--check', join(ROOT, 'dist/webview/app.js')]);
  execFileSync('node', ['--check', join(ROOT, 'dist/webview/worker.js')]);
});

test('package-vsix enforces WASM presence unless --allow-missing-wasm is passed', () => {
  const hasWasm =
    existsSync(join(ROOT, 'dist/wasm/openscad.js')) &&
    existsSync(join(ROOT, 'dist/wasm/openscad.wasm'));
  if (!hasWasm) {
    assert.throws(() => {
      execFileSync('node', [join(ROOT, 'scripts/package-vsix.mjs')], {
        cwd: ROOT,
        stdio: 'pipe',
      });
    });
  }
  execFileSync('node', [join(ROOT, 'scripts/package-vsix.mjs'), '--allow-missing-wasm'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.ok(existsSync(join(ROOT, `${pkg.name}-${pkg.version}.vsix`)));
});
