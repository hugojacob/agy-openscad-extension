#!/usr/bin/env node
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const WEBVIEW_DIST = join(DIST, 'webview');

mkdirSync(DIST, { recursive: true });
mkdirSync(WEBVIEW_DIST, { recursive: true });

async function tryEsbuild() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    return false;
  }

  console.log('[build] Using esbuild...');
  await Promise.all([
    esbuild.build({
      entryPoints: [join(ROOT, 'src/extension/extension.ts')],
      outfile: join(DIST, 'extension.js'),
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      external: ['vscode'],
      sourcemap: true,
      minify: process.argv.includes('--minify'),
    }),
    esbuild.build({
      entryPoints: [join(ROOT, 'src/webview/index.ts')],
      outfile: join(WEBVIEW_DIST, 'app.js'),
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      sourcemap: true,
      minify: process.argv.includes('--minify'),
    }),
    esbuild.build({
      entryPoints: [join(ROOT, 'src/webview/worker.ts')],
      outfile: join(WEBVIEW_DIST, 'worker.js'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      sourcemap: true,
      minify: process.argv.includes('--minify'),
    }),
  ]);
  return true;
}

/**
 * Zero-dependency fallback bundler using Node 22's built-in stripTypeScriptTypes
 * so the extension can be built and verified even in offline environments without esbuild.
 */
function bundleOffline(entryPath, format, externalModules = []) {
  const visited = new Set();
  const ordered = [];

  function collect(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);

    const raw = readFileSync(abs, 'utf8');
    const js = stripTypeScriptTypes(raw, { mode: 'transform' });

    const importRe = /import\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/g;
    let match;
    while ((match = importRe.exec(js)) !== null) {
      const spec = match[1];
      if (externalModules.includes(spec)) continue;
      if (spec.startsWith('.')) {
        collect(resolve(dirname(abs), spec));
      }
    }
    ordered.push({ abs, js });
  }

  collect(entryPath);

  const chunks = [];
  if (format === 'cjs') {
    for (const ext of externalModules) {
      chunks.push(`const ${ext} = require('${ext}');`);
    }
  }

  for (const mod of ordered) {
    let code = mod.js;
    // Strip import statements (local modules are inlined in topological order)
    code = code.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    // Strip export keywords from declarations while keeping runtime definitions
    code = code.replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '');
    code = code.replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '');
    chunks.push(`// --- ${mod.abs.replace(ROOT + '/', '')} ---\n${code}`);
  }

  if (format === 'cjs') {
    return `"use strict";\n${chunks.join('\n\n')}\nmodule.exports = { activate, deactivate };\n`;
  }
  if (format === 'iife') {
    return `(() => {\n"use strict";\n${chunks.join('\n\n')}\n})();\n`;
  }
  return `${chunks.join('\n\n')}\n`;
}

async function main() {
  const usedEsbuild = await tryEsbuild();
  if (!usedEsbuild) {
    console.log('[build] esbuild not installed; using Node 22 built-in TypeScript bundler...');
    writeFileSync(
      join(DIST, 'extension.js'),
      bundleOffline(join(ROOT, 'src/extension/extension.ts'), 'cjs', ['vscode'])
    );
    writeFileSync(
      join(WEBVIEW_DIST, 'app.js'),
      bundleOffline(join(ROOT, 'src/webview/index.ts'), 'iife')
    );
    writeFileSync(
      join(WEBVIEW_DIST, 'worker.js'),
      bundleOffline(join(ROOT, 'src/webview/worker.ts'), 'esm')
    );
  }

  copyFileSync(join(ROOT, 'src/webview/styles.css'), join(WEBVIEW_DIST, 'styles.css'));
  console.log('[build] Built dist/extension.js, dist/webview/app.js, dist/webview/worker.js, dist/webview/styles.css');
}

main().catch((err) => {
  console.error('[build] Error:', err);
  process.exit(1);
});
