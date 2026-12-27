// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  computeThreeWay3mfMeshDiff,
  computeThreeWayMeshDiff,
  computeTwoWaySvgDiff,
} from '../src/mcp-app/wasmDiffEngine.ts';
import {
  DEFAULT_CACHE_MAX_BYTES,
  DEFAULT_CACHE_MAX_ENTRIES,
  DEFAULT_MAX_WORKERS,
  RenderLruCache,
  WasmWorkerPool,
  areBoundingBoxesDisjoint,
  computeDepsSha256,
  computeFontsSignature,
  computeRenderCacheKey,
  computeUnionSvgViewBox,
  ensureValidProcessCwd,
  hasFatalCsgErrorLog,
  hasNonManifoldLog,
  isEmpty2dBooleanLog,
  isEmpty3dBooleanLog,
  isUnrecoveredNonManifoldPass,
  parseSvgViewBoxRect,
  resolveDefaultRenderTimeoutMs,
  resolveMaxWorkers,
  rewriteSvgRootViewBox,
  type WasmRenderRequest,
} from '../src/mcp-app/wasmEngine.ts';
import {
  MIN_SUPPORTED_NODE_MAJOR,
  deduplicateMultiPassRawOutput,
  detectNodeRuntimeInfo,
} from '../src/mcp-app/wasmWorkerTypes.ts';
import { parseOffMesh } from '../src/shared/offParser.ts';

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

test('wasmEngine upgraded defaults and resolveMaxWorkers clamp environment values cleanly', () => {
  assert.equal(DEFAULT_CACHE_MAX_ENTRIES, 128);
  assert.equal(DEFAULT_CACHE_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_WORKERS, 3);

  assert.equal(resolveMaxWorkers({}), 3);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '1' }), 1);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '2' }), 2);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '3' }), 3);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '4' }), 4);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '0' }), 1);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '-5' }), 1);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: '99' }), 4);
  assert.equal(resolveMaxWorkers({ OPENSCAD_MAX_WORKERS: 'abc' }), 3);
});

test('wasmEngine log matchers, disjoint bbox check, and SVG viewBox helpers handle edge cases', () => {
  assert.equal(hasNonManifoldLog(['ERROR: [manifold] Input mesh is not closed!']), true);
  assert.equal(hasNonManifoldLog(['WARNING: PolySet -> Manifold conversion failed: NotManifold']), true);
  assert.equal(hasNonManifoldLog(['ERROR: Surface_mesh -> Manifold conversion failed: NotManifold']), true);
  assert.equal(hasNonManifoldLog(['ECHO: "healthy mesh"']), false);

  assert.equal(isEmpty3dBooleanLog(['Current top level object is empty.']), true);
  assert.equal(isEmpty3dBooleanLog(['Export failed, empty geometry.']), true);
  assert.equal(
    isEmpty3dBooleanLog([
      "ERROR: OFF File line 2, bad header importing file '/work/a.off'",
      'Current top level object is empty.',
    ]),
    false,
    'Fatal OFF import error must not be treated as a valid empty boolean'
  );
  assert.equal(hasFatalCsgErrorLog(["ERROR: OFF File line 2, bad header importing '/work/a.off'"]), true);
  assert.equal(hasFatalCsgErrorLog(['ECHO: "ok"']), false);
  assert.equal(
    isUnrecoveredNonManifoldPass({
      ok: true,
      data: new Uint8Array([79, 70, 70]),
      rawOutput: [
        'WARNING: PolySet -> Manifold conversion failed: NotManifold',
        'Trying to repair and reconstruct mesh..',
        '   Status:     NoError',
      ],
    }),
    false,
    'Self-repaired Manifold pass with Status: NoError and no ERROR lines must not abort as non_manifold'
  );
  assert.equal(
    isUnrecoveredNonManifoldPass({
      ok: true,
      data: new Uint8Array([79, 70, 70]),
      rawOutput: [
        'WARNING: PolySet -> Manifold conversion failed: NotManifold',
        'ERROR: [manifold] Input mesh is not closed!',
        'ERROR: [manifold] Surface_mesh -> Manifold conversion failed: NotManifold',
      ],
    }),
    true
  );
  assert.equal(isEmpty3dBooleanLog(['Current top level object is not a 2D object.']), false);
  assert.equal(isEmpty2dBooleanLog(['Current top level object is empty.']), true);
  assert.equal(isEmpty2dBooleanLog(['Export failed, empty geometry.']), true);
  assert.equal(isEmpty2dBooleanLog(['Current top level object is not a 2D object.']), true);
  assert.equal(isEmpty2dBooleanLog(['ECHO: "ok"']), false);

  const boxA = {
    min: [0, 0, 0] as [number, number, number],
    max: [10, 10, 10] as [number, number, number],
    size: [10, 10, 10] as [number, number, number],
    center: [5, 5, 5] as [number, number, number],
    radius: 8.66,
  };
  const boxSeparatedX = {
    ...boxA,
    min: [15, 0, 0] as [number, number, number],
    max: [25, 10, 10] as [number, number, number],
  };
  const boxTouchingX = {
    ...boxA,
    min: [10, 0, 0] as [number, number, number],
    max: [20, 10, 10] as [number, number, number],
  };
  const boxOverlap = {
    ...boxA,
    min: [5, 5, 5] as [number, number, number],
    max: [15, 15, 15] as [number, number, number],
  };
  assert.equal(areBoundingBoxesDisjoint(boxA, boxSeparatedX), true);
  assert.equal(areBoundingBoxesDisjoint(boxA, boxTouchingX), false);
  assert.equal(areBoundingBoxesDisjoint(boxA, boxOverlap), false);

  const svgA =
    '<svg width="22mm" height="22mm" viewBox="-1 -21 22 22" xmlns="http://www.w3.org/2000/svg"><path d="M 0,0 L 20,0 z" fill="none"/></svg>';
  const svgB =
    '<svg width="22mm" height="22mm" viewBox="-11 -26 22 22" xmlns="http://www.w3.org/2000/svg"><path d="M -10,-5 L 10,-5 z"/></svg>';
  const vbA = parseSvgViewBoxRect(svgA);
  const vbB = parseSvgViewBoxRect(svgB);
  assert.ok(vbA && vbB);
  assert.deepEqual(vbA, { x: -1, y: -21, w: 22, h: 22, hasMmDims: true });
  assert.deepEqual(vbB, { x: -11, y: -26, w: 22, h: 22, hasMmDims: true });

  const unionVb = computeUnionSvgViewBox(vbA, vbB);
  assert.deepEqual(unionVb, { x: -11, y: -26, w: 32, h: 27, hasMmDims: true });

  const rewritten = rewriteSvgRootViewBox(svgA, unionVb);
  assert.ok(rewritten.includes('width="32mm"'));
  assert.ok(rewritten.includes('height="27mm"'));
  assert.ok(rewritten.includes('viewBox="-11 -26 32 27"'));
  assert.ok(rewritten.includes('<path d="M 0,0 L 20,0 z" fill="none"/>'));
});

test('WasmWorkerPool multi-worker lifecycle: lazy spawn, 3-worker concurrency, queue ceiling, idle reaping, timeout isolation, cohort preemption, cancelAll, and zero-leak dispose', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live multi-worker pool test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const workerScriptPath = join(PLUGIN_DIR, 'scripts', 'wasm-worker.mjs');
  if (!existsSync(workerScriptPath)) {
    execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });
  }

  const pool3 = new WasmWorkerPool({
    wasmDir,
    workerScriptPath,
    fonts: [],
    fontsConfXml: '',
    defaultTimeoutMs: 15_000,
    maxWorkers: 3,
    idleWorkerTtlMs: 120,
  });

  const pool1 = new WasmWorkerPool({
    wasmDir,
    workerScriptPath,
    fonts: [],
    fontsConfXml: '',
    defaultTimeoutMs: 15_000,
    maxWorkers: 1,
  });

  const makeReq = (code: string, extra: Partial<WasmRenderRequest> = {}): WasmRenderRequest => ({
    files: [{ path: 'main.scad', content: code, encoding: 'utf8' as const }],
    entryFile: 'main.scad',
    backend: 'manifold' as const,
    args: ['--backend=manifold'],
    outputs: [{ path: '/out/model.off', exportFormat: 'off' as const }],
    bypassCache: true,
    ...extra,
  });

  try {
    // 1. Lazy spawn before first render
    assert.equal(pool3.maxWorkerCount, 3);
    assert.equal(pool3.liveWorkerCount, 0);
    assert.equal(pool3.activeJobCount, 0);
    assert.equal(pool3.idleWorkerCount, 0);

    // Warm compiled module on both pools
    assert.equal((await pool3.render(makeReq('cube(2);'))).ok, true);
    assert.equal((await pool1.render(makeReq('cube(2);'))).ok, true);

    // 2. Parallel execution: maxWorkers=3 runs 3 concurrent jobs; maxWorkers=1 queues 2
    const p3a = pool3.render(makeReq('sphere(r=5, $fn=24);'));
    const p3b = pool3.render(makeReq('cylinder(r=5, h=10, $fn=24);'));
    const p3c = pool3.render(makeReq('cube([5, 6, 7]);'));
    assert.equal(pool3.activeJobCount, 3);
    assert.equal(pool3.liveWorkerCount, 3);
    const res3 = await Promise.all([p3a, p3b, p3c]);
    assert.ok(res3.every((r) => r.ok));

    const p1a = pool1.render(makeReq('sphere(r=5, $fn=24);'));
    const p1b = pool1.render(makeReq('cube(4);'));
    const p1c = pool1.render(makeReq('cube(5);'));
    assert.equal(pool1.activeJobCount, 1);
    assert.equal(pool1.queuedJobCount, 2);
    const res1 = await Promise.all([p1a, p1b, p1c]);
    assert.ok(res1.every((r) => r.ok));

    // 3. Queue ceiling with 5 renders on maxWorkers=3
    const burst = [1, 2, 3, 4, 5].map((i) => pool3.render(makeReq(`cube([${i}, 4, 4]);`)));
    assert.ok(pool3.activeJobCount <= 3);
    assert.ok(pool3.liveWorkerCount <= 3);
    assert.equal(pool3.queuedJobCount, 2);
    assert.ok((await Promise.all(burst)).every((r) => r.ok));

    // 4. Surplus idle reaping keeps at most 1 warm standby after idleWorkerTtlMs
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(
      pool3.idleWorkerCount <= 1,
      `Expected <=1 idle worker after reaping, got ${pool3.idleWorkerCount}`
    );
    assert.ok(
      pool3.liveWorkerCount <= 1,
      `Expected <=1 live worker after reaping, got ${pool3.liveWorkerCount}`
    );

    // 5. Single-job timeout isolation: slow job times out while 2 sibling fast jobs succeed
    const slowIso = pool3.render(makeReq(HEAVY_SCAD, { timeoutMs: 150 }));
    const fastIso1 = pool3.render(makeReq('cube([6, 6, 6]);', { timeoutMs: 15_000 }));
    const fastIso2 = pool3.render(makeReq('cube([7, 7, 7]);', { timeoutMs: 15_000 }));
    const [slowIsoRes, fastIso1Res, fastIso2Res] = await Promise.all([
      slowIso,
      fastIso1,
      fastIso2,
    ]);
    assert.equal(slowIsoRes.ok, false);
    assert.equal(slowIsoRes.timedOut, true);
    assert.equal(fastIso1Res.ok, true);
    assert.equal(fastIso2Res.ok, true);

    // 6. supersedeGroupId cohort preemption: siblings run concurrently, newer cohort supersedes all 3
    const g1 = pool3.createSupersedeGroupId();
    const g1Jobs = [0, 1, 2].map(() =>
      pool3.render(
        makeReq(HEAVY_SCAD, {
          supersedeKey: 'diff:cohort',
          supersedeGroupId: g1,
          timeoutMs: 15_000,
        })
      )
    );
    assert.equal(pool3.activeJobCount, 3, 'Same supersedeGroupId siblings must not self-cancel');
    await new Promise((r) => setTimeout(r, 50));

    const g2 = pool3.createSupersedeGroupId();
    const g2Jobs = [1, 2, 3].map((sz) =>
      pool3.render(
        makeReq(`cube([${sz}, ${sz}, ${sz}]);`, {
          supersedeKey: 'diff:cohort',
          supersedeGroupId: g2,
          timeoutMs: 15_000,
        })
      )
    );
    const [g1Res, g2Res] = await Promise.all([Promise.all(g1Jobs), Promise.all(g2Jobs)]);
    assert.ok(g1Res.every((r) => !r.ok && r.cancelled && r.superseded));
    assert.ok(g2Res.every((r) => r.ok));

    // 7. cancelAll() / cancel() without key aborts all active renders and recovers cleanly
    const c1 = pool3.render(makeReq(HEAVY_SCAD, { timeoutMs: 15_000 }));
    const c2 = pool3.render(makeReq(HEAVY_SCAD, { timeoutMs: 15_000 }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pool3.cancel(), 2);
    const [c1Res, c2Res] = await Promise.all([c1, c2]);
    assert.equal(c1Res.cancelled, true);
    assert.equal(c2Res.cancelled, true);
    assert.equal((await pool3.render(makeReq('cube(3);'))).ok, true);

    // 8. Concurrent idempotent zero-leak dispose()
    await Promise.all([pool3.dispose(), pool3.dispose()]);
    assert.equal(pool3.liveWorkerCount, 0);
    assert.equal(pool3.activeJobCount, 0);
    assert.equal(pool3.idleWorkerCount, 0);
    assert.equal(pool3.queuedJobCount, 0);
    await assert.rejects(() => pool3.render(makeReq('cube(1);')), /disposed/i);
  } finally {
    await Promise.all([pool3.dispose(), pool1.dispose()]);
  }
});

test('computeThreeWayMeshDiff executes live 3-pass CSG (preserving internal cavities), caching, empty channels, fast-paths, non-manifold priority fallback, guards, timeout, and preemption', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live computeThreeWayMeshDiff test because antigravity-plugin/wasm/ is not populated');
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
    maxWorkers: 3,
  });

  const renderOff = async (code: string): Promise<string> => {
    const res = await pool.render({
      files: [{ path: 'main.scad', content: code, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
    });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.data);
    return Buffer.from(res.data).toString('utf8');
  };

  try {
    // 1. Solid + boss + enclosed internal cavity (proves 3 separate passes preserve internal cavity!)
    const baseCubeOff = await renderOff('cube(20);'); // 8000 mm^3
    const bossAndCavityOff = await renderOff(
      'difference() { union() { cube(20); translate([20, 5, 5]) cube(10); } translate([5, 5, 5]) cube(10); }'
    ); // 8000 + 1000 - 1000 = 8000 mm^3; unchanged=7000, added=1000, removed=1000

    const diffCavity = await computeThreeWayMeshDiff(pool, baseCubeOff, bossAndCavityOff);
    assert.equal(diffCavity.ok, true, diffCavity.error);
    assert.equal(diffCavity.computationMode, 'csg3');
    assert.equal(diffCavity.cacheHit, false);
    assert.ok(diffCavity.unchangedOff.includes('OFF'));
    assert.ok(diffCavity.addedOff.includes('OFF'));
    assert.ok(diffCavity.removedOff.includes('OFF'));
    assert.ok(diffCavity.diffStats);
    assert.ok(
      Math.abs((diffCavity.diffStats.unchangedVolumeMm3 ?? 0) - 7000) < 1,
      `Expected ~7000 mm^3 unchanged, got ${diffCavity.diffStats.unchangedVolumeMm3}`
    );
    assert.ok(
      Math.abs((diffCavity.diffStats.addedVolumeMm3 ?? 0) - 1000) < 1,
      `Expected ~1000 mm^3 added, got ${diffCavity.diffStats.addedVolumeMm3}`
    );
    assert.ok(
      Math.abs((diffCavity.diffStats.removedVolumeMm3 ?? 0) - 1000) < 1,
      `Expected ~1000 mm^3 removed, got ${diffCavity.diffStats.removedVolumeMm3}`
    );
    assert.ok(Math.abs(diffCavity.diffStats.netVolumeDeltaMm3 ?? 999) < 1);

    // 2. Diff LRU cache hit (<100 ms, well below a real 3-pass WASM CSG diff) & clone isolation
    const tHit = performance.now();
    const cachedHit = await computeThreeWayMeshDiff(pool, baseCubeOff, bossAndCavityOff);
    const hitMs = performance.now() - tHit;
    assert.equal(cachedHit.ok, true);
    assert.equal(cachedHit.cacheHit, true);
    assert.ok(hitMs < 100, `Expected <100 ms diff cache hit, got ${hitMs.toFixed(2)} ms`);
    assert.ok(cachedHit.diffStats);
    cachedHit.diffStats.currentSize[0] = -999;
    const cachedHit2 = await computeThreeWayMeshDiff(pool, baseCubeOff, bossAndCavityOff);
    assert.notEqual(cachedHit2.diffStats?.currentSize[0], -999);

    // 3. Empty channel (rc=1 -> valid "" removedOff, zero error logs) + cached empty-channel hit
    const cube10 = await renderOff('cube(10);');
    const cube20x10x10 = await renderOff('cube([20, 10, 10]);');
    const emptyRemoved = await computeThreeWayMeshDiff(pool, cube10, cube20x10x10);
    assert.equal(emptyRemoved.ok, true);
    assert.equal(emptyRemoved.computationMode, 'csg3');
    assert.equal(emptyRemoved.removedOff, '');
    assert.equal(emptyRemoved.diffStats?.removedTriangles, 0);
    assert.ok(Math.abs((emptyRemoved.diffStats?.addedVolumeMm3 ?? 0) - 1000) < 1);
    assert.ok(Math.abs((emptyRemoved.diffStats?.netVolumeDeltaMm3 ?? 0) - 1000) < 1);
    assert.equal(
      emptyRemoved.logs.some((l) => l.severity === 'error'),
      false,
      'Empty boolean channel must not emit console error logs'
    );
    const emptyRemovedCached = await computeThreeWayMeshDiff(pool, cube10, cube20x10x10);
    assert.equal(emptyRemovedCached.cacheHit, true);
    assert.equal(emptyRemovedCached.removedOff, '');

    // 4. Fast-paths: identical, disjoint, empty operand
    const identical = await computeThreeWayMeshDiff(pool, cube10, cube10);
    assert.equal(identical.fastPath, 'identical');
    assert.equal(identical.unchangedOff, cube10);
    assert.equal(identical.addedOff, '');
    assert.equal(identical.removedOff, '');

    const shiftedCube = await renderOff('translate([100, 0, 0]) cube(10);');
    const disjoint = await computeThreeWayMeshDiff(pool, cube10, shiftedCube);
    assert.equal(disjoint.fastPath, 'disjoint');
    assert.equal(disjoint.unchangedOff, '');
    assert.equal(disjoint.addedOff, shiftedCube);
    assert.equal(disjoint.removedOff, cube10);

    const emptyOp = await computeThreeWayMeshDiff(pool, '', cube10);
    assert.equal(emptyOp.fastPath, 'empty_operand');
    assert.equal(emptyOp.addedOff, cube10);
    assert.equal(emptyOp.removedOff, '');

    // 5. Non-manifold auto-fallback (both exitCode=0 open 5-face box AND exitCode=1 1-tri degenerate OFF)
    const openFiveFaceBoxOff = [
      'OFF',
      '8 5 0',
      '0 0 0',
      '10 0 0',
      '10 10 0',
      '0 10 0',
      '0 0 10',
      '10 0 10',
      '10 10 10',
      '0 10 10',
      '4 0 3 2 1',
      '4 0 1 5 4',
      '4 2 3 7 6',
      '4 1 2 6 5',
      '4 0 4 7 3',
      '',
    ].join('\n');
    const openFallback = await computeThreeWayMeshDiff(pool, openFiveFaceBoxOff, baseCubeOff);
    assert.equal(openFallback.ok, true);
    assert.equal(openFallback.computationMode, 'overlay');
    assert.equal(openFallback.fallbackReason, 'non_manifold');
    assert.equal(openFallback.unchangedOff, '');

    const singleTriOff = ['OFF', '3 1 0', '0 0 0', '10 0 0', '0 10 0', '3 0 1 2', ''].join('\n');
    const degFallback = await computeThreeWayMeshDiff(pool, singleTriOff, cube10);
    assert.equal(degFallback.ok, true);
    assert.equal(degFallback.computationMode, 'overlay');
    assert.equal(
      degFallback.fallbackReason,
      'non_manifold',
      'Non-manifold check must take priority over empty-object log on exitCode=1'
    );

    // 6. Complexity guard
    const tooComplex = await computeThreeWayMeshDiff(pool, cube10, baseCubeOff, {
      maxTriangles: 5,
    });
    assert.equal(tooComplex.ok, true);
    assert.equal(tooComplex.computationMode, 'overlay');
    assert.equal(tooComplex.fallbackReason, 'mesh_too_complex');

    // 7. Timeout fallback & recovery + external supersedeKey & requestKey cancellation
    const heavySphereA = await renderOff('sphere(r=12, $fn=84);');
    const heavySphereB = await renderOff('translate([4, 0, 0]) sphere(r=12, $fn=84);');

    const timedOutDiff = await computeThreeWayMeshDiff(pool, heavySphereA, heavySphereB, {
      timeoutMs: 50,
      bypassCache: true,
    });
    assert.equal(timedOutDiff.ok, true);
    assert.equal(timedOutDiff.computationMode, 'overlay');
    assert.equal(timedOutDiff.fallbackReason, 'csg_timeout');
    assert.equal(timedOutDiff.timedOut, true);

    const slowSuperseded = computeThreeWayMeshDiff(pool, heavySphereA, heavySphereB, {
      supersedeKey: 'diff:scrub',
      bypassCache: true,
      timeoutMs: 15_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    const fastWinner = computeThreeWayMeshDiff(pool, cube10, cube20x10x10, {
      supersedeKey: 'diff:scrub',
      bypassCache: true,
    });
    const [supRes, winRes] = await Promise.all([slowSuperseded, fastWinner]);
    assert.equal(supRes.ok, false);
    assert.equal(supRes.cancelled, true);
    assert.equal(supRes.superseded, true);
    assert.equal(winRes.ok, true);
    assert.equal(winRes.computationMode, 'csg3');

    const cancelDiffPromise = computeThreeWayMeshDiff(pool, heavySphereA, heavySphereB, {
      requestKey: 'diff_cancel_req',
      bypassCache: true,
      timeoutMs: 15_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(pool.cancel('diff_cancel_req') >= 1);
    const cancelledDiff = await cancelDiffPromise;
    assert.equal(cancelledDiff.ok, false);
    assert.equal(cancelledDiff.cancelled, true);
    assert.equal(cancelledDiff.superseded, false);
  } finally {
    await pool.dispose();
  }
});

test('computeTwoWaySvgDiff compensates viewBox shifts, normalizes union viewBox, handles 2D empty booleans, caches, and supports fast-paths', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live computeTwoWaySvgDiff test because antigravity-plugin/wasm/ is not populated');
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
    maxWorkers: 3,
  });

  const renderSvg = async (code: string): Promise<string> => {
    const res = await pool.render({
      files: [{ path: 'main.scad', content: code, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.svg', exportFormat: 'svg' }],
    });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.data);
    return Buffer.from(res.data).toString('utf8');
  };

  try {
    // 1. Shifted viewBox 2D diff: square([20,20]) vs translate([-10,5]) square([20,20])
    const sqA = await renderSvg('square([20, 20]);');
    const sqB = await renderSvg('translate([-10, 5]) square([20, 20]);');
    const shifted = await computeTwoWaySvgDiff(pool, sqA, sqB);
    assert.equal(shifted.ok, true, shifted.error);
    assert.equal(shifted.computationMode, 'csg3');
    assert.ok(shifted.unchangedSvg.includes('<path'), 'unchanged 2D channel must have geometry');
    assert.ok(shifted.addedSvg.includes('<path'), 'added 2D channel must have geometry');
    assert.ok(shifted.removedSvg.includes('<path'), 'removed 2D channel must have geometry');
    assert.ok(shifted.unchangedSvg.includes('viewBox="-11 -26 32 27"'));
    assert.ok(shifted.addedSvg.includes('viewBox="-11 -26 32 27"'));
    assert.ok(shifted.removedSvg.includes('viewBox="-11 -26 32 27"'));

    // 2. 2D hole + boss
    const sqBossHole = await renderSvg(
      'difference() { union() { square([20, 20]); translate([20, 5]) square([8, 10]); } translate([10, 10]) circle(r=4, $fn=24); }'
    );
    const bossHoleDiff = await computeTwoWaySvgDiff(pool, sqA, sqBossHole);
    assert.equal(bossHoleDiff.ok, true);
    assert.equal(bossHoleDiff.computationMode, 'csg3');
    assert.ok(bossHoleDiff.unchangedSvg.includes('<path'));
    assert.ok(bossHoleDiff.addedSvg.includes('<path'));
    assert.ok(bossHoleDiff.removedSvg.includes('<path'));

    // 3. Empty 2D boolean (OpenSCAD logs "Current top level object is not a 2D object." with rc=1) + diff cache hit
    const sq10 = await renderSvg('square(10);');
    const sq20 = await renderSvg('square(20);');
    const growDiff = await computeTwoWaySvgDiff(pool, sq10, sq20);
    assert.equal(growDiff.ok, true);
    assert.equal(growDiff.computationMode, 'csg3');
    assert.equal(growDiff.removedSvg, '');
    assert.ok(growDiff.unchangedSvg.includes('<path'));
    assert.ok(growDiff.addedSvg.includes('<path'));
    assert.equal(
      growDiff.logs.some((l) => l.severity === 'error'),
      false,
      'Valid empty 2D channel must not emit error logs'
    );
    const growDiffCached = await computeTwoWaySvgDiff(pool, sq10, sq20);
    assert.equal(growDiffCached.cacheHit, true);
    assert.equal(growDiffCached.removedSvg, '');

    // 4. Identical & disjoint 2D fast-paths
    const ident2d = await computeTwoWaySvgDiff(pool, sq10, sq10);
    assert.equal(ident2d.fastPath, 'identical');
    assert.equal(ident2d.unchangedSvg, sq10);
    assert.equal(ident2d.addedSvg, '');
    assert.equal(ident2d.removedSvg, '');

    const sqFar = await renderSvg('translate([100, 0]) square(10);');
    const disjoint2d = await computeTwoWaySvgDiff(pool, sq10, sqFar);
    assert.equal(disjoint2d.fastPath, 'disjoint');
    assert.equal(disjoint2d.unchangedSvg, '');
    assert.ok(disjoint2d.addedSvg.includes('<path'));
    assert.ok(disjoint2d.removedSvg.includes('<path'));
    const vbAdded = parseSvgViewBoxRect(disjoint2d.addedSvg);
    const vbRemoved = parseSvgViewBoxRect(disjoint2d.removedSvg);
    assert.deepEqual(vbAdded, vbRemoved);
  } finally {
    await pool.dispose();
  }
});

test('computeThreeWayMeshDiff succeeds on self-repaired polyhedra, purely additive colored flower boss edits, and 16-digit 3MF precision retry', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live CSG resilience test because antigravity-plugin/wasm/ is not populated');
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
    defaultTimeoutMs: 20_000,
    maxWorkers: 3,
  });

  const renderFormat = async (
    code: string,
    fmt: 'off' | '3mf',
    extraArgs: string[] = []
  ): Promise<Uint8Array> => {
    const res = await pool.render({
      files: [{ path: 'main.scad', content: code, encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold', ...extraArgs],
      outputs: [{ path: `/out/model.${fmt}`, exportFormat: fmt }],
      bypassCache: true,
    });
    assert.equal(res.ok, true, res.error || res.rawOutput.join('\n'));
    assert.ok(res.data);
    return res.data;
  };

  try {
    // 1. Self-repaired polyhedron (one face has flipped winding -> Manifold repairs to Status: NoError)
    const repairedA = Buffer.from(
      await renderFormat(
        `polyhedron(
          points=[[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]],
          faces=[[0,1,2,3],[4,5,6,7],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0]]
        );`,
        'off'
      )
    ).toString('utf8');
    const repairedB = Buffer.from(
      await renderFormat(
        `polyhedron(
          points=[[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,15],[10,0,15],[10,10,15],[0,10,15]],
          faces=[[0,1,2,3],[4,5,6,7],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0]]
        );`,
        'off'
      )
    ).toString('utf8');
    const repairedDiff = await computeThreeWayMeshDiff(pool, repairedA, repairedB, {
      bypassCache: true,
    });
    assert.equal(repairedDiff.ok, true);
    assert.equal(repairedDiff.computationMode, 'csg3');
    assert.ok(repairedDiff.unchangedOff.includes('OFF'));
    assert.ok(repairedDiff.addedOff.includes('OFF'));
    assert.equal(repairedDiff.removedOff, '');

    // 2. Colored 5-petal flower shell + purely additive raised chamfered center boss (v2 -> v3)
    const makeFlowerScad = (spacerH: number) => `
      $fn = 48;
      color([0.85, 0.80, 0.72]) {
        union() {
          linear_extrude(height = 2.4)
            polygon([for (i = [0 : 119]) let(a = i * 3, r = 86 + 14 * cos(5 * a)) [r * cos(a), r * sin(a)]]);
          linear_extrude(height = 49.9) difference() {
            polygon([for (i = [0 : 119]) let(a = i * 3, r = 86 + 14 * cos(5 * a)) [r * cos(a), r * sin(a)]]);
            offset(r = -3) polygon([for (i = [0 : 119]) let(a = i * 3, r = 86 + 14 * cos(5 * a)) [r * cos(a), r * sin(a)]]);
          }
          translate([0, 0, 2.4]) difference() {
            union() {
              cylinder(h = ${spacerH} - 1.5, r = 12);
              translate([0, 0, ${spacerH} - 1.5]) cylinder(h = 1.5, r1 = 12, r2 = 10.5);
            }
            translate([0, 0, -1]) cylinder(h = ${spacerH} + 2, r = 5);
            translate([0, 0, ${spacerH} - 1.5]) cylinder(h = 1.6, r1 = 5, r2 = 6.5);
          }
        }
      }
    `;
    const flowerAOff = Buffer.from(await renderFormat(makeFlowerScad(10), 'off')).toString('utf8');
    const flowerBOff = Buffer.from(await renderFormat(makeFlowerScad(15), 'off')).toString('utf8');
    const flowerDiff = await computeThreeWayMeshDiff(pool, flowerAOff, flowerBOff, {
      bypassCache: true,
    });
    assert.equal(flowerDiff.ok, true);
    assert.equal(flowerDiff.computationMode, 'csg3');
    assert.ok((flowerDiff.diffStats?.unchangedTriangles ?? 0) > 1000);
    assert.ok((flowerDiff.diffStats?.addedTriangles ?? 0) > 0);
    assert.ok((flowerDiff.diffStats?.addedVolumeMm3 ?? 0) > 1000);
    assert.equal(flowerDiff.removedOff, '');

    // 3. 16-digit 3MF high-precision 3-way CSG diff path
    const a3mf = Buffer.from(
      await renderFormat('cube([20, 20, 4]); cylinder(h = 10, r = 4, $fn = 32);', '3mf', [
        '-O',
        'export-3mf/decimal-precision=16',
      ])
    ).toString('base64');
    const b3mf = Buffer.from(
      await renderFormat('cube([20, 20, 4]); cylinder(h = 15, r = 4, $fn = 32);', '3mf', [
        '-O',
        'export-3mf/decimal-precision=16',
      ])
    ).toString('base64');
    const aOffForStats = Buffer.from(
      await renderFormat('cube([20, 20, 4]); cylinder(h = 10, r = 4, $fn = 32);', 'off')
    ).toString('utf8');
    const bOffForStats = Buffer.from(
      await renderFormat('cube([20, 20, 4]); cylinder(h = 15, r = 4, $fn = 32);', 'off')
    ).toString('utf8');
    const diff3mf = await computeThreeWay3mfMeshDiff(
      pool,
      a3mf,
      b3mf,
      parseOffMesh(aOffForStats),
      parseOffMesh(bOffForStats),
      { bypassCache: true }
    );
    assert.equal(diff3mf.ok, true);
    assert.equal(diff3mf.computationMode, 'csg3');
    assert.ok(diff3mf.unchangedOff.includes('OFF'));
    assert.ok(diff3mf.addedOff.includes('OFF'));
    assert.equal(diff3mf.removedOff, '');
    assert.ok((diff3mf.diffStats?.addedVolumeMm3 ?? 0) > 200);
  } finally {
    await pool.dispose();
  }
});

test('WasmWorkerPool and ensureValidProcessCwd recover automatically when process.cwd() is deleted or replaced (no ENOENT uv_cwd worker crash)', async (t) => {
  const wasmDir = join(PLUGIN_DIR, 'wasm');
  if (!existsSync(join(wasmDir, 'openscad.js')) || !existsSync(join(wasmDir, 'openscad.wasm'))) {
    t.skip('Skipping live dead-cwd worker test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const workerScriptPath = join(PLUGIN_DIR, 'scripts', 'wasm-worker.mjs');
  if (!existsSync(workerScriptPath)) {
    execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });
  }

  const origCwd = process.cwd();
  const pool = new WasmWorkerPool({
    wasmDir,
    workerScriptPath,
    fonts: [],
    fontsConfXml: '',
    defaultTimeoutMs: 15_000,
    maxWorkers: 3,
  });

  const tempDirs: string[] = [];
  try {
    // 1. Direct helper check on deleted working directory
    const dead1 = mkdtempSync(join(tmpdir(), 'openscad-dead-cwd-1-'));
    tempDirs.push(dead1);
    process.chdir(dead1);
    rmSync(dead1, { recursive: true, force: true });
    const recovered1 = ensureValidProcessCwd();
    assert.ok(recovered1 && existsSync(recovered1), 'ensureValidProcessCwd must heal deleted cwd');
    assert.equal(existsSync(process.cwd()), true);

    // 2. Live WasmWorkerPool render + 3-worker CSG diff after cwd is deleted AND recreated with a new inode
    const dead2 = mkdtempSync(join(tmpdir(), 'openscad-dead-cwd-2-'));
    tempDirs.push(dead2);
    process.chdir(dead2);
    rmSync(dead2, { recursive: true, force: true });
    mkdirSync(dead2, { recursive: true }); // simulates atomic plugin directory replacement!

    const renderA = await pool.render({
      files: [{ path: 'main.scad', content: 'cube(10);', encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      bypassCache: true,
    });
    assert.equal(renderA.ok, true, renderA.error);
    assert.ok(renderA.data);

    // Now delete cwd completely right before spawning additional parallel workers for 3-way CSG diff!
    const dead3 = mkdtempSync(join(tmpdir(), 'openscad-dead-cwd-3-'));
    tempDirs.push(dead3);
    process.chdir(dead3);
    rmSync(dead3, { recursive: true, force: true });

    const renderB = await pool.render({
      files: [{ path: 'main.scad', content: 'cube([20, 10, 10]);', encoding: 'utf8' }],
      entryFile: 'main.scad',
      backend: 'manifold',
      args: ['--backend=manifold'],
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      bypassCache: true,
    });
    assert.equal(renderB.ok, true, renderB.error);
    assert.ok(renderB.data);

    const diff = await computeThreeWayMeshDiff(
      pool,
      Buffer.from(renderA.data).toString('utf8'),
      Buffer.from(renderB.data).toString('utf8'),
      { bypassCache: true }
    );
    assert.equal(diff.ok, true, diff.error);
    assert.equal(diff.computationMode, 'csg3');
    assert.equal(diff.removedOff, '');
    assert.ok(diff.addedOff.includes('OFF'));
  } finally {
    await pool.dispose();
    process.chdir(origCwd);
    for (const d of tempDirs) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('detectNodeRuntimeInfo distinguishes Antigravity bundled Electron Node, system Node, and unsupported majors', () => {
  assert.equal(MIN_SUPPORTED_NODE_MAJOR, 22);

  // Antigravity Desktop bundled Electron Node v24.22.0
  const bundled = detectNodeRuntimeInfo({ node: '24.22.0', electron: '37.1.0' });
  assert.equal(bundled.nodeVersion, '24.22.0');
  assert.equal(bundled.nodeMajor, 24);
  assert.equal(bundled.electronVersion, '37.1.0');
  assert.equal(bundled.isBundledRuntime, true);
  assert.equal(bundled.isSupported, true);
  assert.equal(bundled.label, 'Node v24.22.0 (Antigravity bundled)');
  assert.equal(bundled.warning, undefined);

  // System Node v26.13.1
  const system = detectNodeRuntimeInfo({ node: 'v26.13.1' });
  assert.equal(system.nodeVersion, '26.13.1');
  assert.equal(system.nodeMajor, 26);
  assert.equal(system.electronVersion, undefined);
  assert.equal(system.isBundledRuntime, false);
  assert.equal(system.isSupported, true);
  assert.equal(system.label, 'Node v26.13.1 (system)');
  assert.equal(system.warning, undefined);

  // Unsupported older Node major (<22)
  const oldNode = detectNodeRuntimeInfo({ node: '20.18.0' });
  assert.equal(oldNode.nodeMajor, 20);
  assert.equal(oldNode.isSupported, false);
  assert.ok(oldNode.warning?.includes('>=22.0.0'));
  assert.ok(oldNode.warning?.includes('Node v20.18.0 (system)'));

  // Missing / unparseable version
  const unknown = detectNodeRuntimeInfo({});
  assert.equal(unknown.nodeVersion, 'unknown');
  assert.equal(unknown.nodeMajor, 0);
  assert.equal(unknown.isSupported, false);
  assert.equal(unknown.label, 'Node unknown (system)');
  assert.ok(unknown.warning);
});
