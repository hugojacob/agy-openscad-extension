// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  IterationStore,
  MAX_ITERATIONS_PER_MODEL,
  MAX_ITERATION_STORE_BYTES,
  computeModelKey,
  isValidIterationId,
  isValidModelKey,
  resolveIterationStoreDir,
  sanitizePersistedPins,
} from '../src/mcp-app/iterationStore.ts';
import {
  sanitizeSnapshotIterationLabel,
  saveSnapshotPng,
} from '../src/mcp-app/snapshotStore.ts';
import {
  STANDALONE_MAX_ITERATIONS,
  isDiffableIteration,
} from '../src/shared/iterationHistory.ts';
import type { BoundingBox, StandaloneTimelineEntry } from '../src/shared/protocol.ts';
import { MAX_SPATIAL_PINS, type SpatialPin } from '../src/shared/spatialPins.ts';

const SAMPLE_BOUNDS: BoundingBox = {
  min: [0, 0, 0],
  max: [20, 10, 5],
  size: [20, 10, 5],
  center: [10, 5, 2.5],
  radius: 11.456,
};

const SAMPLE_OFF = [
  'OFF',
  '8 6 0',
  '0 0 0',
  '10 0 0',
  '10 10 0',
  '0 10 0',
  '0 0 10',
  '10 0 10',
  '10 10 10',
  '0 10 10',
  '4 0 3 2 1',
  '4 4 5 6 7',
  '4 0 1 5 4',
  '4 2 3 7 6',
  '4 1 2 6 5',
  '4 0 4 7 3',
  '',
].join('\n');

const SAMPLE_SVG =
  '<svg width="20mm" height="20mm" viewBox="-1 -21 22 22" xmlns="http://www.w3.org/2000/svg"><path d="M 0,0 L 20,0 L 20,-20 L 0,-20 z"/></svg>';

function makeValidPngBase64(width = 640, height = 480): string {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]).toString('base64');
}

function makeIncompressibleOff(extraRandomBytes: number): string {
  // Embed high-entropy base64 comment lines so gzipped OFF stays large & predictable
  const raw = randomBytes(extraRandomBytes).toString('base64');
  const lines: string[] = ['OFF'];
  for (let i = 0; i < raw.length; i += 80) {
    lines.push(`# ${raw.slice(i, i + 80)}`);
  }
  lines.push(SAMPLE_OFF.replace(/^OFF\n/, ''));
  return lines.join('\n');
}

function makePin(num: number, extra: Partial<SpatialPin> = {}): SpatialPin {
  return {
    uid: `pin_${num}`,
    number: num,
    point: [num, num + 1, num + 2],
    normal: [0, 0, 1],
    faceLabel: '+Z top',
    boundsOffsets: {
      fromMinX: 1,
      fromMaxX: 9,
      fromMinY: 2,
      fromMaxY: 8,
      fromMinZ: 5,
      fromMaxZ: 0,
    },
    note: `Note #${num}`,
    priorTurn: false,
    ...extra,
  };
}

test('resolveIterationStoreDir enforces precedence and OS-specific non-repo fallbacks', () => {
  assert.equal(MAX_ITERATIONS_PER_MODEL, 50);
  assert.equal(MAX_ITERATION_STORE_BYTES, 100 * 1024 * 1024);

  const explicit = resolveIterationStoreDir(
    {
      OPENSCAD_ITERATIONS_DIR: '/custom/iters',
      PLUGIN_DATA: '/plugin/data',
      OPENSCAD_PLUGIN_DATA: '/plugin/alias',
      XDG_CACHE_HOME: '/xdg',
      HOME: '/home/tester',
    },
    'linux'
  );
  assert.equal(explicit, resolve('/custom/iters'));

  const pluginData = resolveIterationStoreDir(
    { PLUGIN_DATA: '/plugin/data', OPENSCAD_PLUGIN_DATA: '/plugin/alias', HOME: '/home/tester' },
    'linux'
  );
  assert.equal(pluginData, join(resolve('/plugin/data'), 'iterations'));

  const pluginAlias = resolveIterationStoreDir(
    { OPENSCAD_PLUGIN_DATA: '/plugin/alias', HOME: '/home/tester' },
    'linux'
  );
  assert.equal(pluginAlias, join(resolve('/plugin/alias'), 'iterations'));

  const linuxXdg = resolveIterationStoreDir(
    { XDG_CACHE_HOME: '/home/tester/.xdg-cache', HOME: '/home/tester' },
    'linux'
  );
  assert.equal(linuxXdg, join(resolve('/home/tester/.xdg-cache'), 'openscad-preview', 'iterations'));

  const linuxHome = resolveIterationStoreDir({ HOME: '/home/tester' }, 'linux');
  assert.equal(
    linuxHome,
    join(resolve('/home/tester'), '.cache', 'openscad-preview', 'iterations')
  );

  const macHome = resolveIterationStoreDir({ HOME: '/Users/tester' }, 'darwin');
  assert.equal(
    macHome,
    join(resolve('/Users/tester'), 'Library', 'Caches', 'openscad-preview', 'iterations')
  );

  const winLocal = resolveIterationStoreDir(
    { LOCALAPPDATA: '/win/AppData/Local', USERPROFILE: '/win/User' },
    'win32'
  );
  assert.equal(
    winLocal,
    join(resolve('/win/AppData/Local'), 'openscad-preview', 'iterations')
  );

  const winProfile = resolveIterationStoreDir({ USERPROFILE: '/win/User' }, 'win32');
  assert.equal(
    winProfile,
    join(resolve('/win/User'), 'AppData', 'Local', 'openscad-preview', 'iterations')
  );

  const emptyEnv = resolveIterationStoreDir({}, 'linux');
  assert.equal(emptyEnv, join(tmpdir(), 'openscad-iterations'));
  assert.ok(!emptyEnv.startsWith(process.cwd()), 'Fallback store must reside outside repo cwd');
});

test('computeModelKey canonicalizes file symlinks and isolates file vs inline models', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openscad-iter-key-'));
  try {
    const realFile = join(tmp, 'bracket.scad');
    const linkFile = join(tmp, 'bracket_link.scad');
    writeFileSync(realFile, 'cube(10);\n', 'utf8');
    symlinkSync(realFile, linkFile);

    const kReal = computeModelKey({ filePath: realFile });
    const kLink = computeModelKey({ filePath: linkFile });
    assert.equal(isValidModelKey(kReal.modelKey), true);
    assert.equal(kReal.modelKey, kLink.modelKey, 'Symlink and target must share one timeline');
    assert.equal(kReal.isInline, false);
    assert.equal(kReal.isUnnamedInline, false);

    const kInlineSameName = computeModelKey({ displayName: 'bracket.scad' });
    assert.notEqual(
      kInlineSameName.modelKey,
      kReal.modelKey,
      'Inline snippet and disk file with same name must not collide'
    );
    assert.equal(kInlineSameName.isInline, true);
    assert.equal(kInlineSameName.isUnnamedInline, false);

    const kInlineCase = computeModelKey({ displayName: '  BRACKET.SCAD  ' });
    assert.equal(kInlineCase.modelKey, kInlineSameName.modelKey);

    const kInlineOther = computeModelKey({ displayName: 'gear.scad' });
    assert.notEqual(kInlineOther.modelKey, kInlineSameName.modelKey);

    const kUnnamedA = computeModelKey({});
    const kUnnamedB = computeModelKey({ displayName: '   ' });
    const kUnnamedC = computeModelKey({ displayName: 'model.scad' });
    assert.equal(kUnnamedA.modelKey, kUnnamedB.modelKey);
    assert.equal(kUnnamedB.modelKey, kUnnamedC.modelKey);
    assert.equal(kUnnamedA.isInline, true);
    assert.equal(kUnnamedA.isUnnamedInline, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('IterationStore persists gzipped 3D/2D iterations atomically and reloads cleanly across restarts', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-persist-'));
  try {
    const store1 = new IterationStore({ rootDir });

    const r1 = store1.recordIteration({
      displayName: 'assembly.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'assembly.scad',
      sourceCode: 'include <dims.scad>\ncube([w, 10, 5]);\n',
      files: [
        { path: 'assembly.scad', content: 'include <dims.scad>\ncube([w, 10, 5]);\n', encoding: 'utf8' },
        { path: 'dims.scad', content: 'w = 20;\n', encoding: 'utf8' },
      ],
      overrides: { w: 25 },
      logs: [{ severity: 'echo', message: 'ECHO: "ok"' }],
      triangleCount: 12,
      bounds: SAMPLE_BOUNDS,
      dataText: SAMPLE_OFF,
    });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.iteration.index, 1);
    assert.equal(r1.iteration.label, 'v1');
    assert.equal(r1.iteration.hasCachedMesh, true);
    assert.equal(isValidIterationId(r1.iteration.id), true);

    const r2 = store1.recordIteration({
      displayName: 'assembly.scad',
      trigger: 'manual',
      status: 'ok',
      mode: '2d',
      format: 'svg',
      backend: 'manifold',
      depsSha256: 'b'.repeat(64),
      entryFile: 'assembly.scad',
      sourceCode: 'square([20, 20]);\n',
      files: [{ path: 'assembly.scad', content: 'square([20, 20]);\n', encoding: 'utf8' }],
      dataText: SAMPLE_SVG,
    });
    assert.equal(r2.iteration.index, 2);
    assert.equal(r2.iteration.trigger, 'manual');

    const r3 = store1.recordIteration({
      displayName: 'assembly.scad',
      trigger: 'customizer_save',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'cgal',
      depsSha256: 'c'.repeat(64),
      entryFile: 'assembly.scad',
      sourceCode: 'w = 30; // [10:50]\ncube([w, 10, 5]);\n',
      files: [{ path: 'assembly.scad', content: 'w = 30; // [10:50]\ncube([w, 10, 5]);\n', encoding: 'utf8' }],
      overrides: { w: 30 },
      triangleCount: 12,
      bounds: SAMPLE_BOUNDS,
      dataText: SAMPLE_OFF,
    });
    assert.equal(r3.iteration.index, 3);
    assert.equal(r3.iteration.trigger, 'customizer_save');

    // Verify compressed files on disk and zero leftover .tmp. files
    const modelDir = join(rootDir, r1.modelKey);
    const itemsDir = join(modelDir, 'items');
    const modelFiles = readdirSync(modelDir);
    const itemFiles = readdirSync(itemsDir);
    assert.ok(modelFiles.includes('manifest.json'));
    assert.equal(
      modelFiles.some((f) => f.includes('.tmp.')),
      false,
      'No leftover temp files in model dir'
    );
    assert.equal(
      itemFiles.some((f) => f.includes('.tmp.')),
      false,
      'No leftover temp files in items dir'
    );
    assert.ok(itemFiles.includes(`${r1.iteration.id}.bundle.json.gz`));
    assert.ok(itemFiles.includes(`${r1.iteration.id}.off.gz`));
    assert.ok(itemFiles.includes(`${r2.iteration.id}.svg.gz`));

    // Simulate process restart with fresh IterationStore instance
    const store2 = new IterationStore({ rootDir });
    const listed = store2.listIterations(r1.modelKey);
    assert.equal(listed.length, 3);
    assert.deepEqual(
      listed.map((it) => it.label),
      ['v1', 'v2', 'v3']
    );

    const loaded1 = store2.getIteration(r1.modelKey, r1.iteration.id);
    assert.ok(loaded1);
    assert.equal(loaded1.needsRerender, false);
    assert.equal(loaded1.dataText, SAMPLE_OFF);
    assert.equal(loaded1.files.length, 2);
    assert.deepEqual(loaded1.overrides, { w: 25 });
    assert.equal(loaded1.logs[0]?.message, 'ECHO: "ok"');

    const loaded2 = store2.getIteration(r1.modelKey, r2.iteration.id);
    assert.ok(loaded2);
    assert.equal(loaded2.format, 'svg');
    assert.equal(loaded2.dataText, SAMPLE_SVG);

    const loaded3 = store2.getIteration(r1.modelKey, r3.iteration.id);
    assert.ok(loaded3);
    assert.equal(loaded3.backend, 'cgal');
    assert.ok(loaded3.parameters.some((p) => p.name === 'w'));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore handles consecutive dedup, distinct errorSummary recording, non-consecutive reverts, and evicted re-caching', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-dedup-'));
  try {
    const store = new IterationStore({ rootDir });
    const baseInput = {
      displayName: 'dedup.scad',
      trigger: 'llm' as const,
      mode: '3d' as const,
      format: 'off' as const,
      backend: 'manifold' as const,
      entryFile: 'dedup.scad',
    };

    const v1 = store.recordIteration({
      ...baseInput,
      status: 'ok',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(v1.deduplicated, false);

    // Consecutive identical (depsSha256, 'ok') deduplicates
    const dupOk = store.recordIteration({
      ...baseInput,
      status: 'ok',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(dupOk.deduplicated, true);
    assert.equal(dupOk.iteration.id, v1.iteration.id);
    assert.equal(dupOk.iterations.length, 1);

    // Manually delete cached mesh to verify dedup re-caches fresh dataText
    rmSync(join(rootDir, v1.modelKey, 'items', `${v1.iteration.id}.off.gz`), { force: true });
    assert.equal(store.listIterations(v1.modelKey)[0].hasCachedMesh, false);
    const recached = store.recordIteration({
      ...baseInput,
      status: 'ok',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(recached.deduplicated, true);
    assert.equal(recached.iteration.hasCachedMesh, true);

    // Status flip ok -> error with same depsSha256 records distinctly
    const err1 = store.recordIteration({
      ...baseInput,
      status: 'error',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      errorSummary: 'Parser error line 1',
    });
    assert.equal(err1.deduplicated, false);
    assert.equal(err1.iteration.label, 'v2');

    // Identical consecutive error (same depsSha256 + status + errorSummary) deduplicates
    const errDup = store.recordIteration({
      ...baseInput,
      status: 'error',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      errorSummary: 'Parser error line 1',
    });
    assert.equal(errDup.deduplicated, true);
    assert.equal(errDup.iteration.id, err1.iteration.id);

    // Consecutive error with same depsSha256 but DIFFERENT errorSummary records distinctly!
    const errDiffSummary = store.recordIteration({
      ...baseInput,
      status: 'error',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      errorSummary: 'Render timed out after 500 ms',
    });
    assert.equal(errDiffSummary.deduplicated, false);
    assert.equal(errDiffSummary.iteration.label, 'v3');

    // Non-consecutive revert back to A ('1' * 64, ok) records v4
    const revertA = store.recordIteration({
      ...baseInput,
      status: 'ok',
      depsSha256: '1'.repeat(64),
      sourceCode: 'cube(10);',
      files: [{ path: 'dedup.scad', content: 'cube(10);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(revertA.deduplicated, false);
    assert.equal(revertA.iteration.label, 'v4');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore records non-diffable error ticks without mesh files and exposes diagnostics', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-err-'));
  try {
    const store = new IterationStore({ rootDir });
    const rec = store.recordIteration({
      displayName: 'broken.scad',
      trigger: 'llm',
      status: 'error',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'e'.repeat(64),
      entryFile: 'broken.scad',
      sourceCode: 'cube([10, 10, 10]',
      files: [{ path: 'broken.scad', content: 'cube([10, 10, 10]', encoding: 'utf8' }],
      logs: [{ severity: 'error', message: 'ERROR: Parser error in file broken.scad, line 1', line: 1 }],
      errorSummary: 'ERROR: Parser error in file broken.scad, line 1',
    });

    assert.equal(rec.iteration.status, 'error');
    assert.equal(rec.iteration.hasCachedMesh, false);
    assert.equal(isDiffableIteration(rec.iteration), false);
    assert.equal(
      existsSync(join(rootDir, rec.modelKey, 'items', `${rec.iteration.id}.off.gz`)),
      false
    );

    const loaded = store.getIteration(rec.modelKey, rec.iteration.id);
    assert.ok(loaded);
    assert.equal(loaded.needsRerender, false);
    assert.equal(loaded.dataText, undefined);
    assert.equal(loaded.sourceCode, 'cube([10, 10, 10]');
    assert.equal(loaded.logs.length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore enforces FIFO-50 per-model rollover with strictly monotonic indices across restarts', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-fifo50-'));
  try {
    const store1 = new IterationStore({ rootDir });
    const ids: string[] = [];
    let modelKey = '';

    for (let i = 1; i <= 55; i++) {
      const res = store1.recordIteration({
        displayName: 'many.scad',
        trigger: 'llm',
        status: 'ok',
        mode: '3d',
        format: 'off',
        backend: 'manifold',
        depsSha256: String(i).padStart(64, '0'),
        entryFile: 'many.scad',
        sourceCode: `cube(${i});`,
        files: [{ path: 'many.scad', content: `cube(${i});`, encoding: 'utf8' }],
        dataText: SAMPLE_OFF,
      });
      modelKey = res.modelKey;
      ids.push(res.iteration.id);
    }

    const remaining = store1.listIterations(modelKey);
    assert.equal(remaining.length, 50);
    assert.equal(remaining[0].index, 6);
    assert.equal(remaining[0].label, 'v6');
    assert.equal(remaining[49].index, 55);
    assert.equal(remaining[49].label, 'v55');

    // Rolled-off v1..v5 artifacts deleted from items/
    const itemsDir = join(rootDir, modelKey, 'items');
    for (let i = 0; i < 5; i++) {
      assert.equal(existsSync(join(itemsDir, `${ids[i]}.bundle.json.gz`)), false);
      assert.equal(existsSync(join(itemsDir, `${ids[i]}.off.gz`)), false);
    }
    assert.equal(existsSync(join(itemsDir, `${ids[5]}.bundle.json.gz`)), true);

    // Fresh instance after restart assigns v56 (never resets numbering)
    const store2 = new IterationStore({ rootDir });
    const r56 = store2.recordIteration({
      displayName: 'many.scad',
      trigger: 'manual',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '56'.padStart(64, '0'),
      entryFile: 'many.scad',
      sourceCode: 'cube(56);',
      files: [{ path: 'many.scad', content: 'cube(56);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(r56.iteration.index, 56);
    assert.equal(r56.iteration.label, 'v56');
    assert.equal(r56.iterations.length, 50);
    assert.equal(r56.iterations[0].index, 7);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore enforces global FIFO disk quota (Phase 1 mesh eviction + cacheIterationMesh + Phase 2 whole-entry fallback)', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-quota-'));
  try {
    // Tight 25 KiB quota using incompressible OFF payloads (~9 KiB gzipped each)
    const store = new IterationStore({ rootDir, maxTotalBytes: 25 * 1024 });

    const a1 = store.recordIteration({
      displayName: 'model_a.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a1'.padStart(64, '0'),
      entryFile: 'model_a.scad',
      sourceCode: 'cube(11);',
      files: [{ path: 'model_a.scad', content: 'cube(11);', encoding: 'utf8' }],
      overrides: { sz: 11 },
      dataText: makeIncompressibleOff(9000),
      timestamp: 1000,
    });

    const a2 = store.recordIteration({
      displayName: 'model_a.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a2'.padStart(64, '0'),
      entryFile: 'model_a.scad',
      sourceCode: 'cube(12);',
      files: [{ path: 'model_a.scad', content: 'cube(12);', encoding: 'utf8' }],
      dataText: makeIncompressibleOff(9000),
      timestamp: 2000,
    });

    const b1 = store.recordIteration({
      displayName: 'model_b.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'b1'.padStart(64, '0'),
      entryFile: 'model_b.scad',
      sourceCode: 'sphere(10);',
      files: [{ path: 'model_b.scad', content: 'sphere(10);', encoding: 'utf8' }],
      dataText: makeIncompressibleOff(9000),
      timestamp: 3000,
    });

    assert.ok(b1.evictedMeshes >= 1, 'Phase 1 should evict oldest Model A mesh first');
    assert.ok(
      store.getDiskUsageBytes() <= 25 * 1024,
      `Expected disk usage <= 25 KiB, got ${store.getDiskUsageBytes()}`
    );

    // Model A's v1 mesh was evicted, but its .scad bundle & overrides remain intact for transparent re-render!
    const loadedA1 = store.getIteration(a1.modelKey, a1.iteration.id);
    assert.ok(loadedA1);
    assert.equal(loadedA1.summary.hasCachedMesh, false);
    assert.equal(loadedA1.needsRerender, true);
    assert.equal(loadedA1.dataText, undefined);
    assert.equal(loadedA1.sourceCode, 'cube(11);');
    assert.deepEqual(loadedA1.overrides, { sz: 11 });
    assert.equal(a2.iteration.label, 'v2');

    // Re-caching re-rendered mesh restores hasCachedMesh: true
    assert.equal(
      store.cacheIterationMesh(a1.modelKey, a1.iteration.id, {
        mode: '3d',
        format: 'off',
        dataText: SAMPLE_OFF,
        triangleCount: 12,
        bounds: SAMPLE_BOUNDS,
      }),
      true
    );
    const reloadedA1 = store.getIteration(a1.modelKey, a1.iteration.id);
    assert.ok(reloadedA1);
    assert.equal(reloadedA1.needsRerender, false);
    assert.equal(reloadedA1.summary.hasCachedMesh, true);
    assert.equal(reloadedA1.dataText, SAMPLE_OFF);

    // Phase 2: Ultra-tight quota where bundles alone exceed cap triggers whole-iteration eviction
    const rootDir2 = mkdtempSync(join(tmpdir(), 'openscad-iter-quota-p2-'));
    try {
      const tinyStore = new IterationStore({ rootDir: rootDir2, maxTotalBytes: 6000 });
      const bigBundleSource = `// ${randomBytes(2600).toString('base64')}\ncube(1);`;
      const m1 = tinyStore.recordIteration({
        displayName: 'old_bundle.scad',
        trigger: 'llm',
        status: 'error',
        mode: '3d',
        format: 'off',
        backend: 'manifold',
        depsSha256: 'f1'.padStart(64, '0'),
        entryFile: 'old_bundle.scad',
        sourceCode: bigBundleSource,
        files: [{ path: 'old_bundle.scad', content: bigBundleSource, encoding: 'utf8' }],
        errorSummary: 'err 1',
        timestamp: 1000,
      });
      const m2 = tinyStore.recordIteration({
        displayName: 'new_bundle.scad',
        trigger: 'llm',
        status: 'error',
        mode: '3d',
        format: 'off',
        backend: 'manifold',
        depsSha256: 'f2'.padStart(64, '0'),
        entryFile: 'new_bundle.scad',
        sourceCode: bigBundleSource,
        files: [{ path: 'new_bundle.scad', content: bigBundleSource, encoding: 'utf8' }],
        errorSummary: 'err 2',
        timestamp: 2000,
      });
      assert.ok(m2.evictedIterations >= 1, 'Phase 2 should evict oldest whole iteration');
      assert.equal(tinyStore.listIterations(m1.modelKey).length, 0);
      assert.equal(tinyStore.listIterations(m2.modelKey).length, 1);
      assert.ok(tinyStore.getDiskUsageBytes() <= 6000);
    } finally {
      rmSync(rootDir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore persists and sanitizes unified cross-iteration SpatialPin[] across restarts', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-pins-'));
  try {
    const store1 = new IterationStore({ rootDir });
    const { modelKey } = computeModelKey({ displayName: 'pinned.scad' });

    const rawPins = [
      makePin(1, {
        iterationId: 'iter_0002_abcdef12',
        iterationIndex: 2,
        iterationLabel: 'v2',
        capturedSnapshotId: 'snap_001',
      }),
      makePin(2, {
        iterationId: 'git_head',
        iterationIndex: 0,
        iterationLabel: 'HEAD',
        diffRangeLabel: 'HEAD→v5',
        diffRole: 'removed',
      }),
      // Invalid diffRole gets stripped while keeping valid pin
      { ...makePin(3), diffRole: 'bogus_role' },
      // Malformed coords & prototype-pollution iterationIds are rejected
      { ...makePin(4), point: [Number.NaN, 1, 2] },
      { ...makePin(5), normal: [0, 1] },
      { ...makePin(6), iterationId: '__proto__' },
      { ...makePin(7), iterationId: 'constructor' },
      { ...makePin(8), iterationId: 'prototype' },
    ];

    const saved = store1.savePins(modelKey, rawPins);
    assert.equal(saved.length, 3);
    assert.equal(saved[0].iterationId, 'iter_0002_abcdef12');
    assert.equal(saved[0].capturedSnapshotId, 'snap_001');
    assert.equal(saved[1].diffRangeLabel, 'HEAD→v5');
    assert.equal(saved[1].diffRole, 'removed');
    assert.equal(saved[2].diffRole, undefined);

    // Reload across fresh instance
    const store2 = new IterationStore({ rootDir });
    const loaded = store2.getPins(modelKey);
    assert.deepEqual(loaded, saved);

    // Cap at MAX_SPATIAL_PINS (8)
    const many = Array.from({ length: 12 }, (_, idx) => makePin(idx + 1));
    assert.equal(sanitizePersistedPins(many).length, MAX_SPATIAL_PINS);

    // Saving [] clears pins
    store2.savePins(modelKey, []);
    assert.deepEqual(store2.getPins(modelKey), []);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore.clearModel isolates deletion to target model only', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-clear-'));
  try {
    const store = new IterationStore({ rootDir });
    const a = store.recordIteration({
      displayName: 'alpha.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'alpha.scad',
      sourceCode: 'cube(10);',
      files: [{ path: 'alpha.scad', content: 'cube(10);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    const b = store.recordIteration({
      displayName: 'beta.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'b'.repeat(64),
      entryFile: 'beta.scad',
      sourceCode: 'sphere(8);',
      files: [{ path: 'beta.scad', content: 'sphere(8);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    store.savePins(a.modelKey, [makePin(1)]);
    store.savePins(b.modelKey, [makePin(1)]);

    assert.equal(store.clearModel(a.modelKey), true);
    assert.equal(store.clearModel(a.modelKey), false);
    assert.deepEqual(store.listIterations(a.modelKey), []);
    assert.deepEqual(store.getPins(a.modelKey), []);

    // Sibling model remains untouched
    assert.equal(store.listIterations(b.modelKey).length, 1);
    assert.equal(store.getPins(b.modelKey).length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore.getDiffContext and getStandaloneEntries enforce unified diffs and <=10 standalone cap', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-ctx-'));
  try {
    const store = new IterationStore({ rootDir });
    const recordedIds: string[] = [];
    let modelKey = '';

    for (let i = 1; i <= 20; i++) {
      const res = store.recordIteration({
        displayName: 'part.scad',
        trigger: 'llm',
        status: 'ok',
        mode: '3d',
        format: 'off',
        backend: 'manifold',
        depsSha256: String(i).padStart(64, '0'),
        entryFile: 'part.scad',
        sourceCode: `width = ${i * 5};\ncube([width, 10, 10]);\n`,
        files: [
          { path: 'part.scad', content: `width = ${i * 5};\ncube([width, 10, 10]);\n`, encoding: 'utf8' },
        ],
        dataText: SAMPLE_OFF,
      });
      modelKey = res.modelKey;
      recordedIds.push(res.iteration.id);
    }

    // getDiffContext against latest (v20), plus external git_head, skipping self-diff & invalid IDs
    const diffs = store.getDiffContext(
      modelKey,
      [recordedIds[0], 'git_head', recordedIds[19], 'iter_9999_deadbeef', '../bad'],
      {
        externalSources: {
          git_head: { label: 'HEAD', sourceCode: 'width = 1;\ncube([width, 10, 10]);\n' },
        },
      }
    );
    assert.equal(diffs.length, 2);
    assert.equal(diffs[0].iterationLabel, 'v1');
    assert.equal(diffs[0].targetLabel, 'v20');
    assert.ok(diffs[0].unifiedDiff.includes('--- v1'));
    assert.ok(diffs[0].unifiedDiff.includes('+++ v20'));
    assert.ok(diffs[0].unifiedDiff.includes('-width = 5;'));
    assert.ok(diffs[0].unifiedDiff.includes('+width = 100;'));
    assert.equal(diffs[1].iterationLabel, 'HEAD');

    // Explicit targetIterationId
    const customTarget = store.getDiffContext(modelKey, [recordedIds[0]], {
      targetIterationId: recordedIds[2],
    });
    assert.equal(customTarget.length, 1);
    assert.equal(customTarget[0].targetLabel, 'v3');

    // getStandaloneEntries caps 20+1 to <= STANDALONE_MAX_ITERATIONS (10) while preserving activeIds
    const gitHeadEntry: StandaloneTimelineEntry = {
      id: 'git_head',
      index: 0,
      label: 'HEAD',
      timestamp: 0,
      trigger: 'git_head',
      status: 'ok',
      mode: '3d',
      depsSha256: '0'.repeat(64),
      displayName: 'part.scad',
      hasCachedMesh: true,
      dataText: SAMPLE_OFF,
      sourceCode: 'width = 1;\n',
    };
    const standalone = store.getStandaloneEntries(modelKey, {
      activeIds: ['git_head', recordedIds[2]],
      prependEntry: gitHeadEntry,
    });
    assert.equal(standalone.length, STANDALONE_MAX_ITERATIONS);
    assert.equal(standalone[0].id, 'git_head');
    assert.ok(standalone.some((e) => e.id === recordedIds[2]));
    assert.equal(standalone[standalone.length - 1].id, recordedIds[19]);
    assert.ok(standalone[standalone.length - 1].dataText?.includes('OFF'));
    assert.ok(standalone[standalone.length - 1].sourceCode?.includes('width = 100'));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore enforces traversal/symlink containment and recovers cleanly from corrupt files', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-sec-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-iter-outside-'));
  try {
    const store = new IterationStore({ rootDir });

    // Path traversal & malformed keys rejected immediately
    assert.throws(() => store.listIterations('../escape'), /Invalid modelKey/i);
    assert.throws(() => store.listIterations('/etc/passwd'), /Invalid modelKey/i);
    assert.throws(() => store.listIterations('short'), /Invalid modelKey/i);
    const validKey = 'a'.repeat(64);
    assert.throws(() => store.getIteration(validKey, '../evil'), /Invalid iterationId/i);

    // Symlink planted at <rootDir>/<modelKey> is refused
    const symlinkKey = 'b'.repeat(64);
    symlinkSync(outsideDir, join(rootDir, symlinkKey));
    assert.throws(() => store.savePins(symlinkKey, [makePin(1)]), /symlink/i);
    assert.throws(() => store.clearModel(symlinkKey), /symlink/i);

    // Corrupt manifest.json recovers to [] and heals on next recordIteration
    const { modelKey: healKey } = computeModelKey({ displayName: 'heal.scad' });
    mkdirSync(join(rootDir, healKey), { recursive: true });
    writeFileSync(join(rootDir, healKey, 'manifest.json'), '{not-valid-json', 'utf8');
    writeFileSync(join(rootDir, healKey, 'pins.json'), '{corrupt-pins', 'utf8');
    assert.deepEqual(store.listIterations(healKey), []);
    assert.deepEqual(store.getPins(healKey), []);

    const healed = store.recordIteration({
      displayName: 'heal.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'c'.repeat(64),
      entryFile: 'heal.scad',
      sourceCode: 'cube(5);',
      files: [{ path: 'heal.scad', content: 'cube(5);', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    assert.equal(healed.iteration.label, 'v1');
    assert.equal(store.listIterations(healKey).length, 1);

    // Corrupt .off.gz heals manifest hasCachedMesh=false and signals needsRerender=true
    const meshPath = join(rootDir, healKey, 'items', `${healed.iteration.id}.off.gz`);
    writeFileSync(meshPath, Buffer.from('not-gzip-bytes'));
    const loadedCorrupt = store.getIteration(healKey, healed.iteration.id);
    assert.ok(loadedCorrupt);
    assert.equal(loadedCorrupt.needsRerender, true);
    assert.equal(loadedCorrupt.dataText, undefined);
    assert.equal(loadedCorrupt.summary.hasCachedMesh, false);
    assert.equal(existsSync(meshPath), false, 'Corrupt mesh file should be unlinked');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('snapshotStore optional iterationLabel tags filenames safely while preserving legacy compatibility and FIFO-20', () => {
  assert.equal(sanitizeSnapshotIterationLabel(undefined), '');
  assert.equal(sanitizeSnapshotIterationLabel('   '), '');
  assert.equal(sanitizeSnapshotIterationLabel('...'), '');
  assert.equal(sanitizeSnapshotIterationLabel('v2'), 'v2');
  assert.equal(sanitizeSnapshotIterationLabel('HEAD'), 'HEAD');
  assert.equal(sanitizeSnapshotIterationLabel('v3→v8'), 'v3-to-v8');
  assert.equal(sanitizeSnapshotIterationLabel('HEAD->v12'), 'HEAD-to-v12');
  assert.equal(sanitizeSnapshotIterationLabel('../../etc/passwd'), 'etc_passwd');

  const snapDir = mkdtempSync(join(tmpdir(), 'openscad-snap-iter-'));
  try {
    const pngB64 = makeValidPngBase64(320, 240);

    const legacy = saveSnapshotPng({
      pngBase64: pngB64,
      displayName: 'box.scad',
      snapshotDir: snapDir,
    });
    assert.match(basename(legacy.path), /^snap-\d+-\d{4}-box\.png$/);

    const taggedV2 = saveSnapshotPng({
      pngBase64: pngB64,
      displayName: 'box.scad',
      iterationLabel: 'v2',
      snapshotDir: snapDir,
    });
    assert.match(basename(taggedV2.path), /^snap-\d+-\d{4}-box-v2\.png$/);

    const taggedRange = saveSnapshotPng({
      pngBase64: pngB64,
      displayName: 'box.scad',
      iterationLabel: 'v3→v8',
      snapshotDir: snapDir,
    });
    assert.match(basename(taggedRange.path), /^snap-\d+-\d{4}-box-v3-to-v8\.png$/);

    const traversal = saveSnapshotPng({
      pngBase64: pngB64,
      displayName: 'box.scad',
      iterationLabel: '../../etc/passwd',
      snapshotDir: snapDir,
    });
    assert.ok(traversal.path.startsWith(snapDir));
    assert.ok(!basename(traversal.path).includes('..'));

    // Mix tagged + untagged writes past FIFO-20 limit
    for (let i = 0; i < 20; i++) {
      saveSnapshotPng({
        pngBase64: pngB64,
        displayName: `mix_${i}.scad`,
        iterationLabel: i % 2 === 0 ? `v${i + 1}` : undefined,
        snapshotDir: snapDir,
      });
    }
    const remaining = readdirSync(snapDir).filter((f) => f.endsWith('.png'));
    assert.equal(remaining.length, 20);
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }
});

test('IterationStore.findModelByDisplayName resolves file-backed history by source match, filename, and recency while rejecting symlinks', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-find-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-iter-find-out-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'openscad-iter-ws-'));
  try {
    const store = new IterationStore({ rootDir });

    // Empty / whitespace displayName returns null
    assert.equal(store.findModelByDisplayName(''), null);
    assert.equal(store.findModelByDisplayName('   '), null);
    assert.equal(store.findModelByDisplayName('flower_abajour.scad'), null);

    // Two distinct folders with the SAME filename flower_abajour.scad
    const dirA = join(workspaceDir, 'proj_a');
    const dirB = join(workspaceDir, 'proj_b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const fileA = join(dirA, 'flower_abajour.scad');
    const fileB = join(dirB, 'flower_abajour.scad');
    writeFileSync(fileA, 'cylinder(h=40, r=20);\n', 'utf8');
    writeFileSync(fileB, 'sphere(r=50);\n', 'utf8');

    const recA = store.recordIteration({
      filePath: fileA,
      displayName: 'flower_abajour.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'flower_abajour.scad',
      sourceCode: 'cylinder(h=40, r=20);\n',
      files: [{ path: 'flower_abajour.scad', content: 'cylinder(h=40, r=20);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 1000,
    });

    const recB = store.recordIteration({
      filePath: fileB,
      displayName: 'flower_abajour.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'b'.repeat(64),
      entryFile: 'flower_abajour.scad',
      sourceCode: 'sphere(r=50);\n',
      files: [{ path: 'flower_abajour.scad', content: 'sphere(r=50);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 2000,
    });

    // Inline model with same displayName (newer timestamp, should still lose to exact source match & file-backed models)
    const recInline = store.recordIteration({
      displayName: 'flower_abajour.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'c'.repeat(64),
      entryFile: 'flower_abajour.scad',
      sourceCode: 'cube(99);\n',
      files: [{ path: 'flower_abajour.scad', content: 'cube(99);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 3000,
    });

    // Exact source disambiguates proj_a even though proj_b and inline are newer
    const matchedA = store.findModelByDisplayName(
      'flower_abajour.scad',
      'cylinder(h=40, r=20);\r\n'
    );
    assert.ok(matchedA);
    assert.equal(matchedA.modelKey, recA.modelKey);
    assert.equal(matchedA.isInline, false);

    // Exact source disambiguates proj_b
    const matchedB = store.findModelByDisplayName('flower_abajour.scad', 'sphere(r=50);\n');
    assert.ok(matchedB);
    assert.equal(matchedB.modelKey, recB.modelKey);

    // Unrecognized edited source still prefers most-recent file-backed model (proj_b) over inline
    const matchedEdited = store.findModelByDisplayName(
      'flower_abajour.scad',
      'sphere(r=55);\n'
    );
    assert.ok(matchedEdited);
    assert.equal(matchedEdited.modelKey, recB.modelKey);

    // Case-insensitive filename match works when only inline matches
    const recOnlyInline = store.recordIteration({
      displayName: 'Custom_Part.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'd'.repeat(64),
      entryFile: 'Custom_Part.scad',
      sourceCode: 'cube(12);\n',
      files: [{ path: 'Custom_Part.scad', content: 'cube(12);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 4000,
    });
    const matchedCaseInsensitive = store.findModelByDisplayName('custom_part.scad');
    assert.ok(matchedCaseInsensitive);
    assert.equal(matchedCaseInsensitive.modelKey, recOnlyInline.modelKey);
    assert.equal(matchedCaseInsensitive.isInline, true);

    // Exact source match can also match inline model explicitly when source matches
    const matchedInlineSource = store.findModelByDisplayName('flower_abajour.scad', 'cube(99);\n');
    assert.ok(matchedInlineSource);
    assert.equal(matchedInlineSource.modelKey, recInline.modelKey);

    // Symlinked directory planted inside rootDir is safely skipped without throwing
    const rogueKey = 'f'.repeat(64);
    writeFileSync(
      join(outsideDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        modelKey: rogueKey,
        displayName: 'rogue.scad',
        isInline: false,
        nextIndex: 2,
        updatedAt: 9999999,
        iterations: [
          {
            id: 'iter_0001_aaaaaaaa',
            index: 1,
            label: 'v1',
            timestamp: 9999999,
            trigger: 'llm',
            status: 'ok',
            mode: '3d',
            depsSha256: 'f'.repeat(64),
            displayName: 'rogue.scad',
            hasCachedMesh: false,
          },
        ],
      }),
      'utf8'
    );
    symlinkSync(outsideDir, join(rootDir, rogueKey));
    assert.equal(store.findModelByDisplayName('rogue.scad'), null);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('IterationStore persists explicit (<= 200 char) and auto-generated fallback descriptions with legacy manifest compatibility', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-desc-'));
  try {
    const store1 = new IterationStore({ rootDir });

    // v1: explicit description
    const v1 = store1.recordIteration({
      displayName: 'knob.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '1'.repeat(64),
      entryFile: 'knob.scad',
      sourceCode: 'radius = 12;\nheight = 10;\ncylinder(h=height, r=radius);\n',
      files: [
        {
          path: 'knob.scad',
          content: 'radius = 12;\nheight = 10;\ncylinder(h=height, r=radius);\n',
          encoding: 'utf8',
        },
      ],
      description: 'Base knurled knob with 12 mm radius',
      dataText: SAMPLE_OFF,
      timestamp: 1000,
    });
    assert.equal(v1.iteration.description, 'Base knurled knob with 12 mm radius');

    // v2: oversized (> 200 char) explicit description strictly clamped <= 200 chars
    const hugeDesc = `Increased boss height ${'with extra flange detail '.repeat(12)}`;
    assert.ok(hugeDesc.length > 200);
    const v2 = store1.recordIteration({
      displayName: 'knob.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '2'.repeat(64),
      entryFile: 'knob.scad',
      sourceCode: 'radius = 12;\nheight = 16;\ncylinder(h=height, r=radius);\n',
      files: [
        {
          path: 'knob.scad',
          content: 'radius = 12;\nheight = 16;\ncylinder(h=height, r=radius);\n',
          encoding: 'utf8',
        },
      ],
      description: hugeDesc,
      dataText: SAMPLE_OFF,
      timestamp: 2000,
    });
    assert.ok(v2.iteration.description);
    assert.ok(v2.iteration.description.length <= 200);
    assert.ok(v2.iteration.description.endsWith('…'));

    // v3: omitted description -> auto-generated fallback by comparing against v2's stored sourceCode
    const v3 = store1.recordIteration({
      displayName: 'knob.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '3'.repeat(64),
      entryFile: 'knob.scad',
      sourceCode: 'radius = 15;\nheight = 16;\ncylinder(h=height, r=radius);\n',
      files: [
        {
          path: 'knob.scad',
          content: 'radius = 15;\nheight = 16;\ncylinder(h=height, r=radius);\n',
          encoding: 'utf8',
        },
      ],
      dataText: SAMPLE_OFF,
      timestamp: 3000,
    });
    assert.equal(v3.iteration.description, 'Updated radius (12 → 15)');

    // v4: error tick without description -> fallback error summary
    const v4 = store1.recordIteration({
      displayName: 'knob.scad',
      trigger: 'llm',
      status: 'error',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '4'.repeat(64),
      entryFile: 'knob.scad',
      sourceCode: 'radius = 15;\ncylinder(h=16',
      files: [{ path: 'knob.scad', content: 'radius = 15;\ncylinder(h=16', encoding: 'utf8' }],
      errorSummary: 'Parser error in knob.scad line 2',
      timestamp: 4000,
    });
    assert.equal(v4.iteration.description, 'Render error: Parser error in knob.scad line 2');

    // Cold reload preserves all descriptions in manifest & bundles
    const store2 = new IterationStore({ rootDir });
    const reloaded = store2.listIterations(v1.modelKey);
    assert.equal(reloaded.length, 4);
    assert.equal(reloaded[0].description, 'Base knurled knob with 12 mm radius');
    assert.equal(reloaded[1].description, v2.iteration.description);
    assert.equal(reloaded[2].description, 'Updated radius (12 → 15)');
    assert.equal(reloaded[3].description, 'Render error: Parser error in knob.scad line 2');

    const loadedV3 = store2.getIteration(v1.modelKey, v3.iteration.id);
    assert.ok(loadedV3);
    assert.equal(loadedV3.summary.description, 'Updated radius (12 → 15)');

    // Legacy manifest (v1.4.0 without description field) loads cleanly and allows dedup backfill
    const legacyRec = store1.recordIteration({
      displayName: 'legacy.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '9'.repeat(64),
      entryFile: 'legacy.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'legacy.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 500,
    });
    const legacyManifestPath = join(rootDir, legacyRec.modelKey, 'manifest.json');
    const rawLegacyManifest = JSON.parse(readFileSync(legacyManifestPath, 'utf8')) as {
      iterations: Array<Record<string, unknown>>;
    };
    delete rawLegacyManifest.iterations[0].description;
    writeFileSync(legacyManifestPath, JSON.stringify(rawLegacyManifest), 'utf8');

    const store3 = new IterationStore({ rootDir });
    const legacyList = store3.listIterations(legacyRec.modelKey);
    assert.equal(legacyList.length, 1);
    assert.equal(legacyList[0].description, undefined);

    // Consecutive dedup with an explicit description backfills the legacy description-less entry without adding v2
    const backfilled = store3.recordIteration({
      displayName: 'legacy.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '9'.repeat(64),
      entryFile: 'legacy.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'legacy.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      description: 'Backfilled legacy description',
      dataText: SAMPLE_OFF,
      timestamp: 600,
    });
    assert.equal(backfilled.deduplicated, true);
    assert.equal(backfilled.iterations.length, 1);
    assert.equal(backfilled.iteration.description, 'Backfilled legacy description');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore persists complete per-iteration parameterState (added/removed/changed variables & overrides) and backfills legacy bundles', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-params-'));
  try {
    const store1 = new IterationStore({ rootDir });

    const v1Source = [
      '/* [Layout] */',
      'view = "assembly"; // [assembly, base, lid]',
      '/* [Dimensions] */',
      'width = 40; // [20:100]',
      'old_hole_d = 6;',
      'cube([width, 20, 10]);',
    ].join('\n');

    const v2Source = [
      '/* [Layout] */',
      'view = "assembly"; // [assembly, base, lid]',
      '/* [Dimensions] */',
      'width = 55; // [20:100]',
      'chamfer = 2.5;',
      'enable_ribs = true;',
      'cube([width, 20, 10]);',
    ].join('\n');

    const v1 = store1.recordIteration({
      displayName: 'enclosure.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'enclosure.scad',
      sourceCode: v1Source,
      files: [{ path: 'enclosure.scad', content: v1Source, encoding: 'utf8' }],
      overrides: { view: 'base' },
      dataText: SAMPLE_OFF,
      timestamp: 1000,
    });

    assert.equal(v1.iteration.parameterCount, 3);
    assert.deepEqual(v1.iteration.parameterState, {
      view: 'base',
      width: 40,
      old_hole_d: 6,
    });

    const v2 = store1.recordIteration({
      displayName: 'enclosure.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'b'.repeat(64),
      entryFile: 'enclosure.scad',
      sourceCode: v2Source,
      files: [{ path: 'enclosure.scad', content: v2Source, encoding: 'utf8' }],
      overrides: { view: 'lid', width: 64 },
      dataText: SAMPLE_OFF,
      timestamp: 2000,
    });

    assert.equal(v2.iteration.parameterCount, 4);
    assert.deepEqual(v2.iteration.parameterState, {
      view: 'lid',
      width: 64,
      chamfer: 2.5,
      enable_ribs: true,
    });

    // Reload from disk in a fresh IterationStore instance
    const store2 = new IterationStore({ rootDir });
    const listed = store2.listIterations(v1.modelKey);
    assert.equal(listed.length, 2);
    assert.deepEqual(listed[0].parameterState, { view: 'base', width: 40, old_hole_d: 6 });
    assert.deepEqual(listed[1].parameterState, {
      view: 'lid',
      width: 64,
      chamfer: 2.5,
      enable_ribs: true,
    });

    const loadedV1 = store2.getIteration(v1.modelKey, v1.iteration.id);
    const loadedV2 = store2.getIteration(v1.modelKey, v2.iteration.id);
    assert.ok(loadedV1 && loadedV2);
    assert.deepEqual(loadedV1.overrides, { view: 'base' });
    assert.deepEqual(loadedV1.parameterState, { view: 'base', width: 40, old_hole_d: 6 });
    assert.equal(loadedV1.parameters.length, 3);
    assert.deepEqual(loadedV2.overrides, { view: 'lid', width: 64 });
    assert.deepEqual(loadedV2.parameterState, {
      view: 'lid',
      width: 64,
      chamfer: 2.5,
      enable_ribs: true,
    });
    assert.equal(loadedV2.parameters.length, 4);

    // Simulate legacy v1.8.0 manifest/bundle without parameterState -> getIteration backfills from parameters + overrides
    const manifestPath = join(rootDir, v1.modelKey, 'manifest.json');
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      iterations: Array<Record<string, unknown>>;
    };
    delete rawManifest.iterations[0].parameterState;
    delete rawManifest.iterations[0].parameterCount;
    writeFileSync(manifestPath, JSON.stringify(rawManifest), 'utf8');

    const store3 = new IterationStore({ rootDir });
    const backfilledV1 = store3.getIteration(v1.modelKey, v1.iteration.id);
    assert.ok(backfilledV1);
    assert.deepEqual(backfilledV1.parameterState, { view: 'base', width: 40, old_hole_d: 6 });
    assert.equal(backfilledV1.summary.parameterCount, 3);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('IterationStore.migrateLegacyParameterMetadata migrates pre-1.9.0 entries asynchronously and marks unrecoverable entries as parameterMetadataMissing', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'openscad-iter-migrate-'));
  try {
    const store1 = new IterationStore({ rootDir });
    const v1 = store1.recordIteration({
      displayName: 'legacy_ws.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '1'.repeat(64),
      entryFile: 'legacy_ws.scad',
      sourceCode: 'view = "base"; // [base, lid]\nwidth = 48;\ncube([width, 20, 10]);\n',
      files: [{ path: 'legacy_ws.scad', content: 'view = "base";\nwidth = 48;\ncube([width, 20, 10]);\n', encoding: 'utf8' }],
      overrides: { view: 'lid' },
      dataText: SAMPLE_OFF,
      timestamp: 1000,
    });
    const v2 = store1.recordIteration({
      displayName: 'legacy_ws.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '2'.repeat(64),
      entryFile: 'legacy_ws.scad',
      sourceCode: 'width = 60;\ncube([width, 20, 10]);\n',
      files: [{ path: 'legacy_ws.scad', content: 'width = 60;\ncube([width, 20, 10]);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 2000,
    });

    // Simulate pre-1.9.0 workspace: strip parameterState/parameterCount from manifest,
    // strip parameters/parameterState from v1 bundle (retaining sourceCode+overrides),
    // and strip sourceCode/parameters/parameterState/overrides from v2 bundle (no metadata at all).
    const manifestPath = join(rootDir, v1.modelKey, 'manifest.json');
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      iterations: Array<Record<string, unknown>>;
    };
    for (const it of rawManifest.iterations) {
      delete it.parameterState;
      delete it.parameterCount;
      delete it.parameterMetadataMissing;
    }
    writeFileSync(manifestPath, JSON.stringify(rawManifest), 'utf8');

    const v1BundlePath = join(rootDir, v1.modelKey, 'items', `${v1.iteration.id}.bundle.json.gz`);
    const v1Bundle = JSON.parse(gunzipSync(readFileSync(v1BundlePath)).toString('utf8')) as Record<string, unknown>;
    delete v1Bundle.parameters;
    delete v1Bundle.parameterState;
    writeFileSync(v1BundlePath, gzipSync(Buffer.from(JSON.stringify(v1Bundle), 'utf8')));

    const v2BundlePath = join(rootDir, v1.modelKey, 'items', `${v2.iteration.id}.bundle.json.gz`);
    const v2Bundle = JSON.parse(gunzipSync(readFileSync(v2BundlePath)).toString('utf8')) as Record<string, unknown>;
    v2Bundle.sourceCode = '';
    delete v2Bundle.parameters;
    delete v2Bundle.parameterState;
    v2Bundle.overrides = {};
    writeFileSync(v2BundlePath, gzipSync(Buffer.from(JSON.stringify(v2Bundle), 'utf8')));

    const store2 = new IterationStore({ rootDir });
    assert.equal(store2.countPendingLegacyParameterMigration(v1.modelKey), 2);

    const mig = await store2.migrateLegacyParameterMetadata(v1.modelKey);
    assert.equal(mig.migratedCount, 1);
    assert.equal(mig.missingCount, 1);
    assert.equal(mig.totalCount, 2);
    assert.deepEqual(mig.iterations[0].parameterState, { view: 'lid', width: 48 });
    assert.equal(mig.iterations[0].parameterCount, 2);
    assert.equal(mig.iterations[0].parameterMetadataMissing, undefined);
    assert.equal(mig.iterations[1].parameterMetadataMissing, true);
    assert.equal(mig.iterations[1].parameterState, undefined);

    // Persisted cleanly to manifest: subsequent reloads report 0 pending migrations
    const store3 = new IterationStore({ rootDir });
    assert.equal(store3.countPendingLegacyParameterMigration(v1.modelKey), 0);
    const listed = store3.listIterations(v1.modelKey);
    assert.deepEqual(listed[0].parameterState, { view: 'lid', width: 48 });
    assert.equal(listed[1].parameterMetadataMissing, true);

    const loadedMissing = store3.getIteration(v1.modelKey, v2.iteration.id);
    assert.ok(loadedMissing);
    assert.equal(loadedMissing.parameterMetadataMissing, true);
    assert.equal(loadedMissing.summary.parameterMetadataMissing, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});


