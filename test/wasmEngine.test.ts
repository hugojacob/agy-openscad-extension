// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  RenderLruCache,
  WasmWorkerPool,
  computeDepsSha256,
  computeFontsSignature,
  computeRenderCacheKey,
  resolveDefaultRenderTimeoutMs,
} from '../src/mcp-app/wasmEngine.ts';
import { deduplicateMultiPassRawOutput } from '../src/mcp-app/wasmWorkerTypes.ts';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');
const HEAVY_SCAD = 'minkowski() { sphere(r=10, $fn=44); sphere(r=3, $fn=24); }';

test('RenderLruCache enforces maxEntries and maxBytes ceilings with LRU promotion and buffer cloning', () => {
  const cache = new RenderLruCache(2, 2500);
  const bytesA = new Uint8Array(600).fill(1);
  const bytesB = new Uint8Array(600).fill(2);
  const bytesC = new Uint8Array(600).fill(3);

  assert.equal(
    cache.set('kA', {
      exitCode: 0,
      outputs: { '/out/model.off': bytesA },
      primaryOutputPath: '/out/model.off',
      logs: [],
      rawOutput: [],
    }),
    true
  );
  assert.equal(
    cache.set('kB', {
      exitCode: 0,
      outputs: { '/out/model.off': bytesB },
      primaryOutputPath: '/out/model.off',
      logs: [],
      rawOutput: [],
    }),
    true
  );
  assert.equal(cache.size, 2);

  // Touch kA so kB becomes LRU, and verify returned bytes are cloned (cannot mutate cache)
  const hitA = cache.get('kA', 'depsA');
  assert.ok(hitA?.cacheHit && hitA.data);
  assert.equal(hitA.data[0], 1);
  hitA.data[0] = 99;
  assert.equal(cache.get('kA', 'depsA')?.data?.[0], 1);

  // Adding kC evicts kB (LRU), keeping kA and kC
  assert.equal(
    cache.set('kC', {
      exitCode: 0,
      outputs: { '/out/model.off': bytesC },
      primaryOutputPath: '/out/model.off',
      logs: [],
      rawOutput: [],
    }),
    true
  );
  assert.equal(cache.size, 2);
  assert.equal(cache.get('kB', 'depsB'), undefined);
  assert.ok(cache.get('kA', 'depsA'));
  assert.ok(cache.get('kC', 'depsC'));

  // Oversized single entry (> maxBytes) is skipped without evicting valid entries
  assert.equal(
    cache.set('kHuge', {
      exitCode: 0,
      outputs: { '/out/model.off': new Uint8Array(5000) },
      primaryOutputPath: '/out/model.off',
      logs: [],
      rawOutput: [],
    }),
    false
  );
  assert.equal(cache.size, 2);
});

test('computeDepsSha256 and computeRenderCacheKey are order-independent and invalidate on every input dimension', () => {
  const files1 = [
    { path: 'main.scad', content: 'cube(10);', encoding: 'utf8' as const },
    { path: 'lib.scad', content: 'x = 1;', encoding: 'utf8' as const },
  ];
  const files2 = [files1[1], files1[0]];

  const deps1 = computeDepsSha256({
    entryFile: 'main.scad',
    files: files1,
    overrides: { a: 1, b: 2 },
  });
  const deps2 = computeDepsSha256({
    entryFile: 'main.scad',
    files: files2,
    overrides: { b: 2, a: 1 },
  });
  assert.equal(deps1, deps2);
  assert.match(deps1, /^[0-9a-f]{64}$/);

  const baseKey = computeRenderCacheKey({
    wasmVersion: 'v1',
    fontsSignature: computeFontsSignature([{ name: 'A.ttf', bytes: new Uint8Array([1, 2, 3]) }]),
    depsSha256: deps1,
    backend: 'manifold',
    args: ['--backend=manifold', '-D', 'a=1', '-D', 'b=2'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
  });

  // Same -D flags in different order produce identical cache key
  const reorderedArgsKey = computeRenderCacheKey({
    wasmVersion: 'v1',
    fontsSignature: computeFontsSignature([{ name: 'A.ttf', bytes: new Uint8Array([1, 2, 3]) }]),
    depsSha256: deps1,
    backend: 'manifold',
    args: ['--backend=manifold', '-D', 'b=2', '-D', 'a=1'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
  });
  assert.equal(baseKey, reorderedArgsKey);

  // Changing backend, wasmVersion, font bytes, library files, overrides, or preRunEnv invalidates key
  const changedBackend = computeRenderCacheKey({
    wasmVersion: 'v1',
    fontsSignature: computeFontsSignature([{ name: 'A.ttf', bytes: new Uint8Array([1, 2, 3]) }]),
    depsSha256: deps1,
    backend: 'cgal',
    args: ['--backend=cgal', '-D', 'a=1', '-D', 'b=2'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
  });
  const changedFonts = computeRenderCacheKey({
    wasmVersion: 'v1',
    fontsSignature: computeFontsSignature([{ name: 'A.ttf', bytes: new Uint8Array([1, 2, 4]) }]),
    depsSha256: deps1,
    backend: 'manifold',
    args: ['--backend=manifold', '-D', 'a=1', '-D', 'b=2'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
  });
  const changedLibDeps = computeDepsSha256({
    entryFile: 'main.scad',
    files: files1,
    libraryFiles: [{ path: 'BOSL2/std.scad', content: '// v2', encoding: 'utf8' }],
    overrides: { a: 1, b: 2 },
  });
  const changedPreRun = computeRenderCacheKey({
    wasmVersion: 'v1',
    fontsSignature: computeFontsSignature([{ name: 'A.ttf', bytes: new Uint8Array([1, 2, 3]) }]),
    depsSha256: deps1,
    backend: 'manifold',
    args: ['--backend=manifold', '-D', 'a=1', '-D', 'b=2'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
    preRunEnv: { OPENSCADPATH: '/libs' },
  });

  assert.notEqual(baseKey, changedBackend);
  assert.notEqual(baseKey, changedFonts);
  assert.notEqual(deps1, changedLibDeps);
  assert.notEqual(baseKey, changedPreRun);
});

test('deduplicateMultiPassRawOutput preserves single-pass ECHO loops and deduplicates multi-output repeats', () => {
  const repeated = [
    'ECHO: "tick"',
    'ECHO: "tick"',
    'WARNING: deprecated in file main.scad, line 2',
    'WARNING: deprecated in file main.scad, line 2',
    'ECHO: "done"',
  ];
  assert.deepEqual(deduplicateMultiPassRawOutput(repeated, 1), repeated);
  assert.deepEqual(deduplicateMultiPassRawOutput(repeated, 2), [
    'ECHO: "tick"',
    'WARNING: deprecated in file main.scad, line 2',
    'ECHO: "done"',
  ]);
});

test('resolveDefaultRenderTimeoutMs respects OPENSCAD_RENDER_TIMEOUT_MS and clamps invalid values', () => {
  assert.equal(resolveDefaultRenderTimeoutMs({}), 30_000);
  assert.equal(resolveDefaultRenderTimeoutMs({ OPENSCAD_RENDER_TIMEOUT_MS: '4500' }), 4500);
  assert.equal(resolveDefaultRenderTimeoutMs({ OPENSCAD_RENDER_TIMEOUT_MS: 'invalid' }), 30_000);
  assert.equal(resolveDefaultRenderTimeoutMs({ OPENSCAD_RENDER_TIMEOUT_MS: '10' }), 30_000);
});

test('WasmWorkerPool supports unified worker contract (summary-file, preRun OPENSCADPATH, multi-output), cache hits, timeouts, preemption, and cancellation', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live WasmWorkerPool test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const workerScriptPath = join(PLUGIN_DIR, 'scripts', 'wasm-worker.mjs');
  if (!existsSync(workerScriptPath)) {
    execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });
  }

  const pool = new WasmWorkerPool({
    wasmDir,
    workerScriptPath,
    fonts: [],
    fontsConfXml: '',
    defaultTimeoutMs: 15_000,
  });

  try {
    // 1. Unified worker contract: preRun OPENSCADPATH library mount + --summary-file + multi-output dedup
    const libRes = await pool.render({
      files: [
        {
          path: 'main.scad',
          content: 'use <mylib/part.scad>\necho("build-pass");\nmy_part();\n',
          encoding: 'utf8',
        },
      ],
      libraryFiles: [
        {
          path: 'mylib/part.scad',
          content: 'module my_part() { cube([7, 8, 9]); }\n',
          encoding: 'utf8',
        },
      ],
      preRunEnv: { OPENSCADPATH: '/libs' },
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [
        { path: '/out/model.off', exportFormat: 'off' },
        { path: '/out/model.stl', exportFormat: 'binstl' },
      ],
      includeSummary: true,
    });
    assert.equal(libRes.ok, true, libRes.error);
    assert.equal(libRes.cacheHit, false);
    assert.ok(libRes.outputs['/out/model.off'] && libRes.outputs['/out/model.off'].byteLength > 50);
    assert.ok(libRes.outputs['/out/model.stl'] && libRes.outputs['/out/model.stl'].byteLength > 84);
    assert.ok(libRes.summaryJson && libRes.summaryJson.includes('geometry_cache'));
    const echoMatches = libRes.rawOutput.filter((l) => l.includes('build-pass'));
    assert.equal(echoMatches.length, 1, 'Multi-output pass should deduplicate repeated ECHO lines');

    // 2. Identical repeat hits SHA-256 LRU cache in <10 ms
    const tHit = performance.now();
    const cachedRes = await pool.render({
      files: [
        {
          path: 'main.scad',
          content: 'use <mylib/part.scad>\necho("build-pass");\nmy_part();\n',
          encoding: 'utf8',
        },
      ],
      libraryFiles: [
        {
          path: 'mylib/part.scad',
          content: 'module my_part() { cube([7, 8, 9]); }\n',
          encoding: 'utf8',
        },
      ],
      preRunEnv: { OPENSCADPATH: '/libs' },
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [
        { path: '/out/model.off', exportFormat: 'off' },
        { path: '/out/model.stl', exportFormat: 'binstl' },
      ],
      includeSummary: true,
    });
    const hitElapsed = performance.now() - tHit;
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.cacheHit, true);
    assert.equal(cachedRes.depsSha256, libRes.depsSha256);
    assert.ok(hitElapsed < 10, `Expected <10 ms cache hit, got ${hitElapsed.toFixed(2)} ms`);

    // 3. Modifying library file invalidates cache
    const changedLibRes = await pool.render({
      files: [
        {
          path: 'main.scad',
          content: 'use <mylib/part.scad>\necho("build-pass");\nmy_part();\n',
          encoding: 'utf8',
        },
      ],
      libraryFiles: [
        {
          path: 'mylib/part.scad',
          content: 'module my_part() { cube([11, 8, 9]); }\n',
          encoding: 'utf8',
        },
      ],
      preRunEnv: { OPENSCADPATH: '/libs' },
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
    });
    assert.equal(changedLibRes.ok, true);
    assert.equal(changedLibRes.cacheHit, false);
    assert.notEqual(changedLibRes.depsSha256, libRes.depsSha256);

    // 4. Hard timeout aborts heavy render cleanly and recovers for next render
    const timedOut = await pool.render({
      files: [{ path: 'main.scad', content: HEAVY_SCAD, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      timeoutMs: 200,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);

    // 5. Preemptive supersedeKey aborts slow render immediately and finishes newer render
    const slowPromise = pool.render({
      files: [{ path: 'main.scad', content: HEAVY_SCAD, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      supersedeKey: 'slider:box',
      timeoutMs: 15_000,
    });
    await new Promise((r) => setTimeout(r, 60));
    const fastPromise = pool.render({
      files: [{ path: 'main.scad', content: 'cube([4, 5, 6]);', encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      supersedeKey: 'slider:box',
    });
    const [slowRes, fastRes] = await Promise.all([slowPromise, fastPromise]);
    assert.equal(slowRes.ok, false);
    assert.equal(slowRes.cancelled, true);
    assert.equal(slowRes.superseded, true);
    assert.equal(fastRes.ok, true);

    // 6. Explicit cancel(requestKey) terminates in-flight render and recovers
    const cancelTarget = pool.render({
      files: [{ path: 'main.scad', content: HEAVY_SCAD, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      requestKey: 'req_abort_me',
      timeoutMs: 15_000,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(pool.cancel('req_abort_me'), 1);
    const cancelledRes = await cancelTarget;
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.cancelled, true);

    const postCancelOk = await pool.render({
      files: [{ path: 'main.scad', content: 'cube([3, 3, 3]);', encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
    });
    assert.equal(postCancelOk.ok, true);
  } finally {
    await pool.dispose();
  }
});
