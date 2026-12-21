// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';

import {
  ADD_BIG,
  ADD_SMALL,
  assertApprox,
  BOX_BASE,
  BOX_BOSS_HOLE,
  createE2eSandbox,
  DENSE_DIFF_A,
  DENSE_DIFF_B,
  DISJOINT_B,
  extractStandaloneTimeline,
  fastIter,
  findGitHeadIterationId,
  getActiveIterationId,
  getComputationMode,
  getDiffStats,
  getFallbackReason,
  getHasGitHead,
  HEAVY_CSG,
  HEAVY_CSG_B,
  HIGH_POLY_SPHERE,
  inspectOffMesh,
  inspectSvgDocument,
  inspectViewerHtml,
  makeSpatialPin,
  makeValidPngBase64,
  MAX_INLINE_MESH_BYTES,
  MAX_ITERATIONS_PER_MODEL,
  OPEN_NON_MANIFOLD,
  parseStandalonePreviewHtml,
  readBuiltViewerHtml,
  requireDefined,
  requireIterations,
  requireModelKey,
  requireProjectId,
  requireString,
  sleep,
  STANDALONE_MAX_ITERATIONS,
  SYNTAX_ERR,
  TRAJECTORY_LIMIT_BYTES,
} from './e2eHarness.ts';
import type { SpatialPinPayload } from './e2eHarness.ts';

// ---------------------------------------------------------------------------
// Area 2A — Capacity, Retention & Eviction Boundaries (T2-B1..T2-B5)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2A: Capacity, Retention & Eviction Boundaries', () => {
  test('T2-B1: 12-iteration tracking retains v1..v12 and diffs v1 -> v12 accurately', async (t) => {
    const sandbox = createE2eSandbox('t2-b1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    let modelKey = '';
    for (let i = 1; i <= 12; i++) {
      const res = await mcp.previewOpenScad({ code: fastIter(i), displayName: 'twelve.scad' });
      assert.equal(res.isError, false, `iteration ${i} failed: ${res.text}`);
      modelKey = requireModelKey(res.structuredContent);
    }

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 12, true);
    assert.equal(iterations.length, 12, 'must track all 12 iterations');
    assert.equal(iterations[0].label, 'v1');
    assert.equal(iterations[11].label, 'v12');

    const v1Res = await mcp.renderScad({ action: 'get_iteration', modelKey, iterationId: iterations[0].id });
    assert.equal(v1Res.isError, false);
    const v1Off = inspectOffMesh(await mcp.resolveTextPayload(v1Res.structuredContent));
    assertApprox(v1Off.volumeMm3, 1100, 10, 'v1 cube([11,10,10]) volume');

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[11].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 1100, 15, 'v1->v12 unchanged');
    assertApprox(stats.addedVolumeMm3, 1100, 15, 'v1->v12 added');
    assert.equal(stats.removedTriangles, 0);
  });

  test('T2-B2: 50-iteration per-model FIFO rollover evicts v1 on 51st iteration', async (t) => {
    const sandbox = createE2eSandbox('t2-b2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const rFirst = await mcp.previewOpenScad({ code: fastIter(1), displayName: 'fifo50.scad' });
    assert.equal(rFirst.isError, false);
    const modelKey = requireModelKey(rFirst.structuredContent);
    const firstId = requireString(
      getActiveIterationId(rFirst.structuredContent),
      'activeIterationId must be present',
    );

    for (let i = 2; i <= 51; i++) {
      const res = await mcp.previewOpenScad({ code: fastIter(i), displayName: 'fifo50.scad' });
      assert.equal(res.isError, false, `iteration ${i} failed: ${res.text}`);
    }

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, MAX_ITERATIONS_PER_MODEL, true);
    assert.equal(
      iterations.length,
      MAX_ITERATIONS_PER_MODEL,
      `FIFO cap must hold exactly ${MAX_ITERATIONS_PER_MODEL} iterations`,
    );
    assert.equal(
      iterations.some((it) => it.id === firstId),
      false,
      'oldest v1 must be evicted once 51st iteration is recorded',
    );
    assert.equal(iterations[0].label, 'v2');
    assert.equal(iterations[49].label, 'v51');

    const evictedGet = await mcp.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: firstId,
    });
    assert.ok(
      evictedGet.isError || evictedGet.structuredContent.ok === false,
      'requesting evicted v1 must fail cleanly',
    );

    const newestGet = await mcp.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: iterations[49].id,
    });
    assert.equal(newestGet.isError, false);
    const newestOff = inspectOffMesh(await mcp.resolveTextPayload(newestGet.structuredContent));
    assertApprox(newestOff.volumeMm3, 6100, 15, 'v51 cube([61,10,10]) volume');
  });

  test('T2-B3: Opaque mesh artifact eviction + server restart triggers transparent on-demand WASM re-render', async (t) => {
    const sandbox = createE2eSandbox('t2-b3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    await mcp1.previewOpenScad({ code: BOX_BASE, displayName: 'evict_rerender.scad' });
    const r2 = await mcp1.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'evict_rerender.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    const v1 = iterations[0];
    const v2 = iterations[1];

    // Opaquely delete all persisted OFF/SVG mesh artifacts while preserving manifests + .scad bundles
    const evictedCount = sandbox.evictCachedMeshArtifacts();
    assert.ok(evictedCount >= 1, `expected at least 1 cached mesh artifact to evict, got ${evictedCount}`);

    // Restart server to flush in-memory RAM RenderLruCache
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });

    const getV1 = await mcp2.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: v1.id,
    });
    assert.equal(getV1.isError, false, `transparent re-render get_iteration(v1) failed: ${getV1.text}`);
    assert.equal(getV1.structuredContent.depsSha256, v1.depsSha256);
    const v1Off = inspectOffMesh(await mcp2.resolveTextPayload(getV1.structuredContent));
    assert.equal(v1Off.triangleCount, 12);
    assertApprox(v1Off.volumeMm3, 4000, 10, 're-rendered v1 volume');

    const diffRes = await mcp2.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: v1.id,
      toIterationId: v2.id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `diff after mesh eviction failed: ${diffRes.text}`);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 3840, 20, 're-rendered diff unchanged');
    assertApprox(stats.addedVolumeMm3, 384, 10, 're-rendered diff added');
    assertApprox(stats.removedVolumeMm3, 160, 10, 're-rendered diff removed');
  });

  test('T2-B4: Standalone CLI HTML caps embedded timeline strictly at <= 10 iterations when 15 exist', async (t) => {
    const sandbox = createE2eSandbox('t2-b4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    let lastRes = await mcp.previewOpenScad({ code: fastIter(1), displayName: 'cli_cap15.scad' });
    for (let i = 2; i <= 15; i++) {
      lastRes = await mcp.previewOpenScad({ code: fastIter(i), displayName: 'cli_cap15.scad' });
      assert.equal(lastRes.isError, false);
    }

    const modelKey = requireModelKey(lastRes.structuredContent);
    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(requireIterations(list.structuredContent, 15, true).length, 15);

    const htmlPath = requireString(lastRes.structuredContent.previewHtmlPath, 'previewHtmlPath must be present');
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(htmlPath);
    const embedded = extractStandaloneTimeline(parsed.payload);

    assert.ok(
      embedded.length <= STANDALONE_MAX_ITERATIONS,
      `standalone HTML timeline must be capped at <= ${STANDALONE_MAX_ITERATIONS}, got ${embedded.length}`,
    );
    assert.equal(embedded.length, STANDALONE_MAX_ITERATIONS, 'expected exactly 10 embedded iterations when 15 exist');
    assert.ok(
      embedded.some((entry) => entry.label === 'v15'),
      'standalone HTML timeline must retain latest iteration v15',
    );
  });

  test('T2-B5: Unset PLUGIN_DATA fallback stays strictly outside user Git repository', async (t) => {
    const sandbox = createE2eSandbox('t2-b5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('unset-plugin-data');
    const filePath = repo.writeFile('clean.scad', BOX_BASE);
    repo.commitAll('Initial clean.scad');

    const mcp = await sandbox.startServer({ hostMode: 'ui', pluginData: null });
    const r1 = await mcp.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const localIters = requireIterations(list.structuredContent, 1, true).filter(
      (it) => it.trigger !== 'git_head',
    );
    assert.equal(localIters.length, 1);

    // Git repo must have ZERO untracked files created by the server
    assert.equal(
      repo.statusPorcelain(),
      '',
      `unset PLUGIN_DATA fallback must never write inside user Git repo; status:\n${repo.statusPorcelain()}`,
    );
  });
});

// ---------------------------------------------------------------------------
// Area 2B — Empty, Degenerate & Non-Manifold CSG Boundaries (T2-B6..T2-B11)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2B: Empty, Degenerate & Non-Manifold CSG Boundaries', () => {
  test('T2-B6: Distinct iterations with identical 3D geometry handle dual rc=1 empty booleans cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-b6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const v1Code = 'cube([20, 20, 10]);\n';
    const v2Code = 'union() { cube([10, 20, 10]); translate([10, 0, 0]) cube([10, 20, 10]); }\n';
    const r1 = await mcp.previewOpenScad({ code: v1Code, displayName: 'identical.scad' });
    const r2 = await mcp.previewOpenScad({ code: v2Code, displayName: 'identical.scad' });
    assert.equal(r1.isError, false, `v1 setup failed: ${r1.text}`);
    assert.equal(r2.isError, false, `v2 setup failed: ${r2.text}`);

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    assert.equal(iterations.length, 2);
    assert.notEqual(iterations[0].id, iterations[1].id);
    assert.notEqual(iterations[0].depsSha256, iterations[1].depsSha256);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `identical-geometry diff should not fail: ${diffRes.text}`);
    assert.equal(diffRes.structuredContent.ok, true);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assert.ok(
      (stats.unchangedTriangles ?? 0) >= 12,
      `expected unchangedTriangles >= 12, got ${String(stats.unchangedTriangles)}`,
    );
    assertApprox(stats.unchangedVolumeMm3, 4000, 15, 'identical unchangedVolumeMm3');
    assert.equal(stats.addedTriangles, 0);
    assert.equal(stats.removedTriangles, 0);
    assertApprox(stats.netVolumeDeltaMm3, 0, 1, 'identical netVolumeDeltaMm3');
  });

  test('T2-B7: Purely additive (A subset B) handles empty removed (rc=1) cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-b7-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'additive.scad' });
    const r2 = await mcp.previewOpenScad({ code: ADD_BIG, displayName: 'additive.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 1000, 15, 'A subset B unchanged');
    assertApprox(stats.addedVolumeMm3, 1000, 15, 'A subset B added');
    assert.equal(stats.removedTriangles, 0);
    assertApprox(stats.removedVolumeMm3 ?? 0, 0, 1, 'A subset B removed volume');
    assertApprox(stats.netVolumeDeltaMm3, 1000, 15, 'A subset B net delta');
  });

  test('T2-B8: Purely subtractive (B subset A) handles empty added (rc=1) cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-b8-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: ADD_BIG, displayName: 'subtractive.scad' });
    const r2 = await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'subtractive.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 1000, 15, 'B subset A unchanged');
    assert.equal(stats.addedTriangles, 0);
    assertApprox(stats.removedVolumeMm3, 1000, 15, 'B subset A removed');
    assertApprox(stats.netVolumeDeltaMm3, -1000, 15, 'B subset A net delta');
  });

  test('T2-B9: Completely disjoint shapes (A intersect B = empty) handle empty unchanged (rc=1)', async (t) => {
    const sandbox = createE2eSandbox('t2-b9-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'disjoint.scad' });
    const r2 = await mcp.previewOpenScad({ code: DISJOINT_B, displayName: 'disjoint.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assert.equal(stats.unchangedTriangles, 0);
    assert.equal(stats.addedTriangles, 12);
    assert.equal(stats.removedTriangles, 12);
    assertApprox(stats.addedVolumeMm3, 1000, 15, 'disjoint added');
    assertApprox(stats.removedVolumeMm3, 1000, 15, 'disjoint removed');
  });

  test('T2-B10: Non-manifold 5-face open polyhedron triggers rc=0 log-scan fallback to overlay', async (t) => {
    const sandbox = createE2eSandbox('t2-b10-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: OPEN_NON_MANIFOLD, displayName: 'non_manifold.scad' });
    const r2 = await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'non_manifold.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const iterDiff = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    const toolDiff = await mcp.diffOpenScad({
      beforeCode: OPEN_NON_MANIFOLD,
      afterCode: ADD_SMALL,
      displayName: 'non_manifold_tool.scad',
    });

    for (const [label, res] of [
      ['diff_iterations', iterDiff],
      ['diff_openscad', toolDiff],
    ] as const) {
      assert.equal(res.isError, false, `${label} must degrade to overlay rather than failing: ${res.text}`);
      assert.equal(res.structuredContent.ok, true);
      assert.equal(
        getComputationMode(res.structuredContent),
        'overlay',
        `${label} must auto-fallback to computationMode: overlay on non-manifold mesh`,
      );
      const reason = getFallbackReason(res.structuredContent);
      assert.ok(
        typeof reason === 'string' && /non.?manifold|manifold/i.test(reason),
        `${label} must populate non-manifold fallbackReason, got '${String(reason)}'`,
      );
      const curText = await mcp.resolveTextPayload(res.structuredContent, 'dataText', 'deferredMeshId');
      const headText = await mcp.resolveTextPayload(res.structuredContent, 'headDataText', 'deferredHeadMeshId');
      assert.ok(inspectOffMesh(curText).triangleCount > 0);
      assert.ok(inspectOffMesh(headText).triangleCount > 0);
    }
  });

  test('T2-B11: Mixed 2D -> 3D dimension switch between iterations degrades gracefully without crash', async (t) => {
    const sandbox = createE2eSandbox('t2-b11-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: 'square([10, 10]);\n', displayName: 'dim_switch.scad' });
    const r2 = await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'dim_switch.scad' });
    assert.equal(r1.structuredContent.mode, '2d');
    assert.equal(r2.structuredContent.mode, '3d');

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.ok(
      diffRes.isError || diffRes.structuredContent.ok === false,
      'diffing a 2D iteration against a 3D iteration must return a clean structured error',
    );

    // Server must stay healthy and responsive afterward
    const pingMs = await mcp.ping();
    assert.ok(pingMs < 2_000);
    const nextOk = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'dim_switch.scad' });
    assert.equal(nextOk.isError, false);
    assert.equal(nextOk.structuredContent.ok, true);
  });
});

// ---------------------------------------------------------------------------
// Area 2C — Error Ticks, Restore Drift Guard & Recovery (T2-B12..T2-B16)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2C: Error Ticks, Restore Drift Guard & Recovery', () => {
  test('T2-B12: Error tick rejected cleanly as diff operand (from or to) while skipping over it succeeds', async (t) => {
    const sandbox = createE2eSandbox('t2-b12-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'err_operand.scad' });
    await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'err_operand.scad' });
    const r3 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'err_operand.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);
    assert.equal(iterations.length, 3);
    assert.equal(iterations[1].status, 'error');

    const diffToErr = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    const diffFromErr = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[1].id,
      toIterationId: iterations[2].id,
      mode: 'csg3',
    });
    assert.ok(diffToErr.isError || diffToErr.structuredContent.ok === false, 'error toIterationId must be rejected');
    assert.ok(diffFromErr.isError || diffFromErr.structuredContent.ok === false, 'error fromIterationId must be rejected');

    const diffValid = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[2].id,
      mode: 'csg3',
    });
    assert.equal(diffValid.isError, false);
    assert.equal(getComputationMode(diffValid.structuredContent), 'csg3');
  });

  test('T2-B13: Consecutive identical syntax errors deduplicate and recovery restores diffable tick', async (t) => {
    const sandbox = createE2eSandbox('t2-b13-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'err_dedup.scad' });
    const modelKey = requireModelKey(r1.structuredContent);

    const e1 = await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'err_dedup.scad' });
    const e2 = await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'err_dedup.scad' });
    assert.equal(e1.isError, true);
    assert.equal(e2.isError, true);

    const listAfterDupErr = await mcp.renderScad({ action: 'list_iterations', modelKey });
    const itersAfterErr = requireIterations(listAfterDupErr.structuredContent, 2, true);
    assert.equal(itersAfterErr.length, 2, 'consecutive identical syntax error must not spam duplicate error ticks');
    assert.equal(itersAfterErr[1].status, 'error');

    const rRecovered = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'err_dedup.scad' });
    assert.equal(rRecovered.isError, false);
    const listRecovered = await mcp.renderScad({ action: 'list_iterations', modelKey });
    const itersFinal = requireIterations(listRecovered.structuredContent, 3, true);
    assert.equal(itersFinal.length, 3);
    assert.equal(itersFinal[2].status, 'ok');
  });

  test('T2-B14: restore_iteration drift guard refuses stale overwrite until force: true', async (t) => {
    const sandbox = createE2eSandbox('t2-b14-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('drift_part.scad', BOX_BASE);
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ filePath });
    sandbox.writeScadFile('drift_part.scad', BOX_BOSS_HOLE);
    const r2 = await mcp.previewOpenScad({ filePath });

    const modelKey = requireModelKey(r2.structuredContent);
    const projectId = requireProjectId(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    const v1 = iterations[0];
    const v2 = iterations[1];

    // External modification on disk AFTER v2
    const externalSource = '// External hand edit\ncube([99, 99, 99]);\n';
    sandbox.writeScadFile('drift_part.scad', externalSource);

    // Attempt restore with stale expectedCurrentDepsSha256 and without force
    const refused = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: v1.id,
      expectedCurrentDepsSha256: v2.depsSha256,
    });
    assert.equal(refused.structuredContent.driftDetected, true, 'must detect external disk drift');
    assert.notEqual(refused.structuredContent.restored, true, 'must refuse overwrite on drift');
    assert.equal(typeof refused.structuredContent.currentDepsSha256, 'string');
    assert.notEqual(refused.structuredContent.currentDepsSha256, v2.depsSha256);
    assert.equal(
      readFileSync(filePath, 'utf8'),
      externalSource,
      'external edit on disk must remain untouched when drift is detected',
    );

    // Retry with force: true -> must overwrite cleanly
    const forced = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: v1.id,
      expectedCurrentDepsSha256: v2.depsSha256,
      force: true,
    });
    assert.equal(forced.isError, false, `forced restore failed: ${forced.text}`);
    assert.equal(forced.structuredContent.ok, true);
    assert.equal(forced.structuredContent.restored, true);
    assert.equal(readFileSync(filePath, 'utf8'), BOX_BASE, 'forced restore must write v1 source to disk');
  });

  test('T2-B15: restore_iteration rejects unknown iterationId, synthetic HEAD and unknown modelKey without touching disk', async (t) => {
    const sandbox = createE2eSandbox('t2-b15-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('restore-guard');
    const filePath = repo.writeFile('restore_guard.scad', BOX_BASE);
    repo.commitAll('Initial BOX_BASE');
    repo.writeFile('restore_guard.scad', BOX_BOSS_HOLE);

    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    const r1 = await mcp.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    assert.equal(getHasGitHead(r1.structuredContent), true);

    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);
    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 1, true);
    const headId = findGitHeadIterationId(iterations);
    const validLocal = requireDefined(
      iterations.find((it) => it.trigger !== 'git_head'),
      'expected at least one local iteration',
    );

    const restoreMissing = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: 'iter_nonexistent_999',
      force: true,
    });
    assert.ok(
      restoreMissing.isError ||
        restoreMissing.structuredContent.ok === false ||
        restoreMissing.structuredContent.restored !== true,
      'must reject nonexistent iterationId',
    );

    const restoreUnknownModel = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey: '0'.repeat(64),
      projectId,
      iterationId: validLocal.id,
      force: true,
    });
    assert.ok(
      restoreUnknownModel.isError ||
        restoreUnknownModel.structuredContent.ok === false ||
        restoreUnknownModel.structuredContent.restored !== true,
      'must reject unknown/unauthorized modelKey',
    );

    // Inline models must reject git_head restore cleanly
    const inlinePreview = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'inline_no_git.scad' });
    assert.equal(inlinePreview.isError, false);
    const inlineModelKey = requireModelKey(inlinePreview.structuredContent);
    const restoreInlineHead = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey: inlineModelKey,
      iterationId: 'git_head',
      force: true,
    });
    assert.ok(
      restoreInlineHead.isError ||
        restoreInlineHead.structuredContent.ok === false ||
        restoreInlineHead.structuredContent.restored !== true,
      'must reject git_head restore for inline models',
    );

    assert.equal(readFileSync(filePath, 'utf8'), BOX_BOSS_HOLE, 'disk file must remain untouched after rejected restores');

    // Authorized Git-tracked model supports restoring documented HEAD tick back to committed content
    const restoreHead = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: headId,
      force: true,
    });
    assert.equal(restoreHead.isError, false, `git_head restore failed: ${restoreHead.text}`);
    assert.equal(restoreHead.structuredContent.restored, true);
    assert.equal(readFileSync(filePath, 'utf8'), BOX_BASE, 'git_head restore must write committed HEAD source');
  });

  test('T2-B16: Empty-geometry render handles failure cleanly without manifest corruption', async (t) => {
    const sandbox = createE2eSandbox('t2-b16-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'empty_geom.scad' });
    const modelKey = requireModelKey(r1.structuredContent);

    const rEmpty = await mcp.previewOpenScad({
      code: '// comment only, zero geometry\n',
      displayName: 'empty_geom.scad',
    });
    assert.equal(rEmpty.isError, true);
    assert.equal(rEmpty.structuredContent.ok, false);

    // Manifest remains valid and subsequent render succeeds
    const rValid = await mcp.previewOpenScad({ code: ADD_SMALL, displayName: 'empty_geom.scad' });
    assert.equal(rValid.isError, false);
    assert.equal(rValid.structuredContent.ok, true);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 2, true);
    assert.ok(iterations.length >= 2);
    assert.equal(iterations.at(-1)?.status, 'ok');
  });
});

// ---------------------------------------------------------------------------
// Area 2D — Security, Path Traversal & Input Validation (T2-S1..T2-S6)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2D: Security, Path Traversal & Input Validation', () => {
  test('T2-S1: Path traversal in modelKey rejected across all iteration RPCs', async (t) => {
    const sandbox = createE2eSandbox('t2-s1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    // Create a legitimate snapshot to confirm traversal cannot touch sibling dirs
    await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'guard.scad',
      pngBase64: makeValidPngBase64(16, 16),
    });
    const snapshotCountBefore = sandbox.listFilesRecursive(sandbox.snapshotsDir).length;

    const badKeys = ['../../etc', '../snapshots', 'a/b', 'bad\0key', '..'];
    for (const badKey of badKeys) {
      const rList = await mcp.renderScad({ action: 'list_iterations', modelKey: badKey });
      const rGet = await mcp.renderScad({ action: 'get_iteration', modelKey: badKey, iterationId: 'v1' });
      const rClear = await mcp.renderScad({ action: 'clear_iterations', modelKey: badKey });
      const rPins = await mcp.renderScad({ action: 'save_pins', modelKey: badKey, pins: [] });
      const rRestore = await mcp.renderScad({
        action: 'restore_iteration',
        modelKey: badKey,
        iterationId: 'v1',
      });
      for (const res of [rList, rGet, rClear, rPins, rRestore]) {
        assert.ok(
          res.isError || res.structuredContent.ok === false,
          `malicious modelKey '${badKey}' must be rejected`,
        );
      }
    }

    assert.equal(
      sandbox.listFilesRecursive(sandbox.snapshotsDir).length,
      snapshotCountBefore,
      'path traversal in modelKey must never affect sibling snapshots directory',
    );
  });

  test('T2-S2: Path traversal in iterationId rejected cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-s2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'iter_id_sec.scad' });
    const modelKey = requireModelKey(r1.structuredContent);
    const validId = requireString(
      getActiveIterationId(r1.structuredContent),
      'activeIterationId must be present',
    );

    for (const badId of ['../../passwd', '../manifest.json', 'sub/iter', 'bad\0id']) {
      const rGet = await mcp.renderScad({ action: 'get_iteration', modelKey, iterationId: badId });
      const rDiff = await mcp.renderScad({
        action: 'diff_iterations',
        modelKey,
        fromIterationId: badId,
        toIterationId: validId,
      });
      const rRestore = await mcp.renderScad({
        action: 'restore_iteration',
        modelKey,
        iterationId: badId,
      });
      for (const res of [rGet, rDiff, rRestore]) {
        assert.ok(
          res.isError || res.structuredContent.ok === false,
          `malicious iterationId '${badId}' must be rejected`,
        );
      }
    }
  });

  test('T2-S3: Unauthorized restore_iteration (bogus projectId) and raw filePath via render_scad refused', async (t) => {
    const sandbox = createE2eSandbox('t2-s3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('protected.scad', BOX_BASE);
    const otherFile = sandbox.writeScadFile('secret.scad', '// DO NOT OVERWRITE\ncube([5,5,5]);\n');
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ filePath });
    sandbox.writeScadFile('protected.scad', BOX_BOSS_HOLE);
    const r2 = await mcp.previewOpenScad({ filePath });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    // Fake projectId must be refused
    const bogusRestore = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId: 'proj_999999',
      iterationId: iterations[0].id,
      force: true,
    });
    assert.ok(
      bogusRestore.isError || bogusRestore.structuredContent.ok === false || bogusRestore.structuredContent.restored !== true,
      'restore_iteration with bogus projectId must be refused',
    );
    assert.equal(readFileSync(filePath, 'utf8'), BOX_BOSS_HOLE, 'protected.scad must not be overwritten');

    // Passing raw filePath to render_scad must never read/write arbitrary disk paths
    const rawPathAttempt = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      filePath: otherFile,
      iterationId: iterations[0].id,
      force: true,
    });
    assert.ok(
      rawPathAttempt.isError || rawPathAttempt.structuredContent.ok === false || rawPathAttempt.structuredContent.restored !== true,
      'restore_iteration with raw filePath (no authorized projectId) must be refused',
    );
    assert.equal(
      readFileSync(otherFile, 'utf8'),
      '// DO NOT OVERWRITE\ncube([5,5,5]);\n',
      'arbitrary filePath must never be overwritten from iframe RPC',
    );
  });

  test('T2-S4: Invalid Git ref injection rejected on diff_openscad', async (t) => {
    const sandbox = createE2eSandbox('t2-s4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('git-ref-sec');
    const filePath = repo.writeFile('model.scad', BOX_BASE);
    repo.commitAll('Initial');
    repo.writeFile('model.scad', BOX_BOSS_HOLE);

    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    for (const badRef of ['--output=/tmp/pwn', '--exec=id', 'HEAD..main', 'HEAD@{0}']) {
      const res = await mcp.diffOpenScad({ filePath, ref: badRef });
      assert.equal(res.isError, true, `invalid Git ref '${badRef}' must return isError: true`);
      assert.equal(res.structuredContent.ok, false);
      assert.match(res.text, /invalid git ref/i, `error text for '${badRef}' must mention invalid Git ref`);
    }
  });

  test('T2-S5: XSS </script> breakout escaped in standalone HTML & SVG forbidden tags sanitized in viewer', async (t) => {
    const sandbox = createE2eSandbox('t2-s5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    const xssCode = '// </script><img src=x onerror=alert(1)>\ncube([15, 15, 10]);\n';
    const res = await mcp.previewOpenScad({
      code: xssCode,
      displayName: 'xss_test.scad',
    });
    assert.equal(res.isError, false);
    const htmlPath = requireString(res.structuredContent.previewHtmlPath, 'CLI mode must emit previewHtmlPath');
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(htmlPath);
    assert.equal(parsed.hasUnescapedClosingScriptInPreload, false);
    assert.equal(
      parsed.html.includes('</script><img src=x onerror=alert(1)>'),
      false,
      'standalone HTML must never emit unescaped </script><img breakout',
    );
    assert.equal(parsed.payload.sourceCode, xssCode);

    // Verify viewer.html SVG sanitization list remains intact
    const viewer = inspectViewerHtml(readBuiltViewerHtml());
    for (const forbidden of ['foreignobject', 'iframe', 'DOMParser']) {
      assert.ok(
        viewer.strippedScriptBlock.includes(forbidden),
        `viewer.html missing SVG sanitizer token '${forbidden}'`,
      );
    }
  });

  test('T2-S6: Malformed/oversized save_pins & save_snapshot rejected or sanitized cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-s6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'pin_sec.scad' });
    const modelKey = requireModelKey(r1.structuredContent);

    // 1. >8 pins (12 pins) must be clamped to <= 8 or rejected cleanly
    const tooManyPins: SpatialPinPayload[] = Array.from({ length: 12 }, (_, idx) =>
      makeSpatialPin({ number: idx + 1, note: `Pin ${idx + 1}` }),
    );
    const overRes = await mcp.renderScad({ action: 'save_pins', modelKey, pins: tooManyPins });
    if (!overRes.isError && overRes.structuredContent.ok === true) {
      assert.ok(
        (overRes.structuredContent.savedCount as number) <= 8,
        'save_pins must cap persisted pins at <= 8',
      );
      const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
      assert.ok((list.structuredContent.persistedPins as unknown[]).length <= 8);
    } else {
      assert.equal(overRes.structuredContent.ok, false);
    }

    // 2. Non-array pins must be rejected cleanly
    const badPinsRes = await mcp.renderScad({
      action: 'save_pins',
      modelKey,
      pins: 'not-an-array',
    });
    assert.ok(badPinsRes.isError || badPinsRes.structuredContent.ok === false);

    // 3. Bad PNG magic rejected
    const badMagic = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'bad.scad',
      pngBase64: Buffer.from('NOT A PNG FILE AT ALL 12345678901234567890').toString('base64'),
    });
    assert.equal(badMagic.isError, true);
    assert.equal(badMagic.structuredContent.ok, false);

    // 4. Oversized (> 1 MiB) PNG rejected
    const hugePng = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'huge.scad',
      pngBase64: makeValidPngBase64(100, 100, 1_100_000),
    });
    assert.equal(hugePng.isError, true);
    assert.equal(hugePng.structuredContent.ok, false);

    // 5. Path traversal iterationLabel sanitized — must stay strictly under PLUGIN_DATA/snapshots
    const traversalLabel = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'safe.scad',
      iterationLabel: '../../escape_attempt',
      pngBase64: makeValidPngBase64(64, 64),
    });
    if (!traversalLabel.isError && traversalLabel.structuredContent.ok === true) {
      const snapPath = resolve(
        requireString(traversalLabel.structuredContent.snapshotPath, 'snapshotPath must be present'),
      );
      const expectedRoot = resolve(sandbox.snapshotsDir);
      assert.ok(
        dirname(snapPath) === expectedRoot,
        `snapshot with traversal iterationLabel must stay inside ${expectedRoot}, got ${snapPath}`,
      );
    } else {
      assert.ok(
        traversalLabel.isError || traversalLabel.structuredContent.ok === false,
        'traversal iterationLabel must either sanitize within snapshotsDir or fail cleanly',
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Area 2E — Large Payloads, Deferred Meshes & Resilience (T2-M1..T2-M5)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2E: Large Payloads, Deferred Meshes & Resilience', () => {
  test('T2-M1: High-poly sphere exceeds 750 KiB -> meshDeferred + deferredMeshId resolves cleanly', async (t) => {
    const sandbox = createE2eSandbox('t2-m1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const res = await mcp.previewOpenScad({ code: HIGH_POLY_SPHERE, displayName: 'dense_sphere.scad' });
    assert.equal(res.isError, false, `high-poly sphere failed: ${res.text}`);
    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.meshDeferred, true, 'high-poly sphere >750 KiB must defer inline mesh');
    assert.equal(sc.dataText, undefined, 'deferred mesh must omit inline dataText');
    const deferredId = requireString(sc.deferredMeshId, 'deferredMeshId must be present');
    assert.ok(
      Buffer.byteLength(JSON.stringify(sc), 'utf8') < MAX_INLINE_MESH_BYTES,
      'deferred structuredContent must stay strictly below 750 KiB',
    );

    const resolved = await mcp.resolveDeferredMesh(deferredId);
    const off = inspectOffMesh(resolved.dataText);
    assert.ok(off.triangleCount > 10_000, `expected >10000 tris, got ${off.triangleCount}`);
    const bounds = requireDefined(off.bounds, 'deferred sphere OFF must have bounds');
    assertApprox(bounds.size[0], 40, 0.5, 'sphere diameter X');
  });

  test('T2-M2: Large 3-way CSG diff stays under 1 MiB trajectory cap & resolves every deferred mesh ID', async (t) => {
    const sandbox = createE2eSandbox('t2-m2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: DENSE_DIFF_A, displayName: 'dense_diff.scad' });
    const r2 = await mcp.previewOpenScad({ code: DENSE_DIFF_B, displayName: 'dense_diff.scad' });
    assert.equal(r1.isError, false, `DENSE_DIFF_A setup failed: ${r1.text}`);
    assert.equal(r2.isError, false, `DENSE_DIFF_B setup failed: ${r2.text}`);
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad(
      {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: iterations[0].id,
        toIterationId: iterations[1].id,
        mode: 'csg3',
      },
      45_000,
    );
    assert.equal(diffRes.isError, false, `dense 3-way diff failed: ${diffRes.text}`);
    const sc = diffRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(getComputationMode(sc), 'csg3');
    assert.ok(
      Buffer.byteLength(JSON.stringify(sc), 'utf8') < TRAJECTORY_LIMIT_BYTES,
      'large 3-way diff structuredContent must stay under 1 MiB trajectory step limit',
    );

    // Every channel & primary/head mesh must resolve cleanly (catching deferredMeshCache eviction bugs!)
    const curOff = inspectOffMesh(await mcp.resolveTextPayload(sc, 'dataText', 'deferredMeshId'));
    const headOff = inspectOffMesh(await mcp.resolveTextPayload(sc, 'headDataText', 'deferredHeadMeshId'));
    assert.ok(curOff.triangleCount > 2_000);
    assert.ok(headOff.triangleCount > 2_000);

    let deferredChannelCount = 0;
    for (const role of ['unchanged', 'added', 'removed'] as const) {
      const ch = await mcp.resolveDiffChannelPayload(sc, role);
      if (ch.wasDeferred) {
        deferredChannelCount++;
      }
      const chText = requireDefined(ch.text, `dense 3-way diff missing resolvable '${role}' channel`);
      const parsed = inspectOffMesh(chText);
      assert.ok(parsed.triangleCount > 100, `dense diff '${role}' must have >100 tris`);
    }

    const primaryDeferred =
      sc.meshDeferred === true ||
      sc.headMeshDeferred === true ||
      (typeof sc.deferredMeshId === 'string' && sc.deferredMeshId.length > 0) ||
      (typeof sc.deferredHeadMeshId === 'string' && sc.deferredHeadMeshId.length > 0);
    assert.ok(
      primaryDeferred || deferredChannelCount > 0,
      `large 3-way diff (>1.3 MiB across 5 channels) must defer at least one mesh or channel (deferredChannelCount=${deferredChannelCount})`,
    );
  });

  test('T2-M3: Expired/missing deferredMeshId returns clean isError: true', async (t) => {
    const sandbox = createE2eSandbox('t2-m3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const res = await mcp.renderScad({ deferredMeshId: 'mesh_nonexistent_9999' });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.ok, false);
  });

  test('T2-M4: Compact unified .scad diff respects truncation budget on large 300-line file edits', async (t) => {
    const sandbox = createE2eSandbox('t2-m4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const makeLargeScad = (tag: string, size: number): string => {
      const lines: string[] = [];
      for (let i = 1; i <= 300; i++) {
        if (i % 2 === 0) {
          lines.push(`// line ${i} variant ${tag} padding_${'x'.repeat(40)}`);
        } else {
          lines.push(`// shared line ${i}`);
        }
      }
      lines.push(`cube([${size}, 10, 10]);`);
      return `${lines.join('\n')}\n`;
    };

    await mcp.previewOpenScad({ code: makeLargeScad('OLD', 10), displayName: 'large_diff.scad' });
    const r2 = await mcp.previewOpenScad({ code: makeLargeScad('NEW', 20), displayName: 'large_diff.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const ctxRes = await mcp.renderScad({
      action: 'get_iteration_diff_context',
      modelKey,
      iterationIds: [iterations[0].id],
      targetIterationId: iterations[1].id,
    });
    assert.equal(ctxRes.isError, false);
    const diffs = ctxRes.structuredContent.diffs as Array<{ unifiedDiff: string }>;
    assert.equal(diffs.length, 1);
    const unifiedDiff = diffs[0].unifiedDiff;
    assert.ok(unifiedDiff.length > 50, 'unifiedDiff must be non-empty');
    assert.ok(
      unifiedDiff.length <= 16_000,
      `compact unifiedDiff must respect bounded char budget (got ${unifiedDiff.length} chars)`,
    );
    assert.match(
      unifiedDiff,
      /truncated|omitted|\.\.\.|\u2026/i,
      'clipped large diff should include truncation marker',
    );
  });

  test('T2-M5: Corrupted/truncated disk manifest recovers gracefully on server restart', async (t) => {
    const sandbox = createE2eSandbox('t2-m5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp1.previewOpenScad({ code: BOX_BASE, displayName: 'corrupt_manifest.scad' });
    const modelKey = requireModelKey(r1.structuredContent);
    const manifests = sandbox.findManifestFiles();
    assert.ok(manifests.length >= 1, 'expected at least 1 persisted manifest file under PLUGIN_DATA/iterations');

    // Corrupt every manifest file with invalid truncated JSON
    for (const mPath of manifests) {
      writeFileSync(mPath, '{"version":1,"iterations":[{"id":"broken', 'utf8');
    }

    // Restart server — must recover without crashing
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const listRes = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listRes.isError, false, `server should recover gracefully on corrupt manifest: ${listRes.text}`);

    const rNew = await mcp2.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'corrupt_manifest.scad' });
    assert.equal(rNew.isError, false);
    assert.equal(rNew.structuredContent.ok, true);
    const listAfter = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listAfter.isError, false);
    assert.ok(requireIterations(listAfter.structuredContent, 1, true).length >= 1);
  });
});

// ---------------------------------------------------------------------------
// Area 2F — Concurrency, Cancellation & Symmetry (T2-X1..T2-X5)
// ---------------------------------------------------------------------------

describe('Tier 2 — Area 2F: Concurrency, Cancellation & Symmetry', () => {
  test('T2-X1: Reverse slider order (v2 -> v1) swaps added and removed symmetrically with invariant unchanged', async (t) => {
    const sandbox = createE2eSandbox('t2-x1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'symmetry.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'symmetry.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const fwd = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    const rev = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[1].id,
      toIterationId: iterations[0].id,
      mode: 'csg3',
    });

    assert.equal(fwd.isError, false);
    assert.equal(rev.isError, false);
    const sFwd = getDiffStats(fwd.structuredContent);
    const sRev = getDiffStats(rev.structuredContent);

    assertApprox(sFwd.unchangedVolumeMm3, sRev.unchangedVolumeMm3 ?? -1, 10, 'unchanged symmetric');
    assertApprox(sFwd.addedVolumeMm3, sRev.removedVolumeMm3 ?? -1, 10, 'fwd.added == rev.removed');
    assertApprox(sFwd.removedVolumeMm3, sRev.addedVolumeMm3 ?? -1, 10, 'fwd.removed == rev.added');
    assertApprox(sFwd.netVolumeDeltaMm3, -(sRev.netVolumeDeltaMm3 ?? 0), 10, 'net delta negated');
  });

  test('T2-X2: Rapid diff_iterations scrubbing with shared supersedeKey preempts older slow job', async (t) => {
    const sandbox = createE2eSandbox('t2-x2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'supersede.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'supersede.scad' });
    const rHeavyA = await mcp.previewOpenScad({ code: HEAVY_CSG, displayName: 'supersede.scad' }, 45_000);
    const rHeavyB = await mcp.previewOpenScad({ code: HEAVY_CSG_B, displayName: 'supersede.scad' }, 45_000);
    assert.equal(r1.isError, false, `BOX_BASE setup failed: ${r1.text}`);
    assert.equal(r2.isError, false, `BOX_BOSS_HOLE setup failed: ${r2.text}`);
    assert.equal(rHeavyA.isError, false, `HEAVY_CSG setup failed: ${rHeavyA.text}`);
    assert.equal(rHeavyB.isError, false, `HEAVY_CSG_B setup failed: ${rHeavyB.text}`);
    const modelKey = requireModelKey(rHeavyB.structuredContent);
    const iterations = requireIterations(rHeavyB.structuredContent, 4);

    // Fire heavy diff on supersedeKey 'scrub_m1', wait briefly, then fire fast v1->v2 on same supersedeKey
    const slowJob = mcp.callToolAsync(
      'render_scad',
      {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: iterations[2].id,
        toIterationId: iterations[3].id,
        mode: 'csg3',
        supersedeKey: 'scrub_m1',
      },
      45_000,
    );
    await sleep(40);
    const fastJob = mcp.callToolAsync('render_scad', {
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
      supersedeKey: 'scrub_m1',
    });

    const [slowRes, fastRes] = await Promise.all([slowJob.promise, fastJob.promise]);
    assert.equal(fastRes.isError, false, `newer fast diff failed: ${fastRes.text}`);
    assert.equal(fastRes.structuredContent.ok, true);
    assert.equal(getComputationMode(fastRes.structuredContent), 'csg3');
    assert.ok(
      slowRes.structuredContent.superseded === true || slowRes.structuredContent.cancelled === true,
      `older slow diff with same supersedeKey must be preempted (got ${JSON.stringify(slowRes.structuredContent)})`,
    );
  });

  test('T2-X3: Non-blocking ping resolves under 250 ms while heavy 3-way CSG diff is running', async (t) => {
    const sandbox = createE2eSandbox('t2-x3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const rHeavyA = await mcp.previewOpenScad({ code: HEAVY_CSG, displayName: 'ping_heavy.scad' }, 45_000);
    const rHeavyB = await mcp.previewOpenScad({ code: HEAVY_CSG_B, displayName: 'ping_heavy.scad' }, 45_000);
    assert.equal(rHeavyA.isError, false, `HEAVY_CSG setup failed: ${rHeavyA.text}`);
    assert.equal(rHeavyB.isError, false, `HEAVY_CSG_B setup failed: ${rHeavyB.text}`);
    const modelKey = requireModelKey(rHeavyB.structuredContent);
    const iterations = requireIterations(rHeavyB.structuredContent, 2);

    const heavyCall = mcp.callToolAsync(
      'render_scad',
      {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: iterations[0].id,
        toIterationId: iterations[1].id,
        mode: 'csg3',
      },
      45_000,
    );

    const pingMs = await mcp.ping(2_000);
    assert.ok(pingMs < 250, `ping during active 3-way CSG diff must stay non-blocking (<250 ms), got ${pingMs.toFixed(1)} ms`);

    // Cancel the heavy diff cleanly so test finishes quickly
    mcp.cancelRpc(heavyCall.rpcId);
    const heavyRes = await heavyCall.promise;
    assert.ok(
      heavyRes.structuredContent.cancelled === true || heavyRes.structuredContent.ok === true,
      'heavy diff must either cancel cleanly or finish cleanly',
    );
  });

  test('T2-X4: 2D SVG diff handles purely additive and distinct identical-geometry 2D shapes (rc=1 empty SVG pass)', async (t) => {
    const sandbox = createE2eSandbox('t2-x4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: 'square([10, 10]);\n', displayName: 'svg_edge.scad' });
    const r2 = await mcp.previewOpenScad({ code: 'square([20, 10]);\n', displayName: 'svg_edge.scad' });
    const r3 = await mcp.previewOpenScad({
      code: 'union() { square([5, 10]); translate([5, 0]) square([5, 10]); }\n',
      displayName: 'svg_edge.scad',
    });
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r3.isError, false);

    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);
    assert.equal(iterations.length, 3);
    assert.notEqual(iterations[0].id, iterations[2].id);
    assert.notEqual(iterations[0].depsSha256, iterations[2].depsSha256);

    // Purely additive 2D (v1 -> v2): unchanged + added non-empty, removed is empty (rc=1)
    const addRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(addRes.isError, false, `purely additive 2D diff failed: ${addRes.text}`);
    assert.equal(addRes.structuredContent.ok, true);
    assert.equal(addRes.structuredContent.mode, '2d');
    const unchangedSvg = await mcp.resolveDiffChannelPayload(addRes.structuredContent, 'unchanged');
    const addedSvg = await mcp.resolveDiffChannelPayload(addRes.structuredContent, 'added');
    const removedSvg = await mcp.resolveDiffChannelPayload(addRes.structuredContent, 'removed');
    assert.ok(unchangedSvg.text && inspectSvgDocument(unchangedSvg.text).hasGeometry);
    assert.ok(addedSvg.text && inspectSvgDocument(addedSvg.text).hasGeometry);
    if (removedSvg.text) {
      assert.equal(inspectSvgDocument(removedSvg.text).hasGeometry, false);
    }

    // Distinct iterations with identical 2D geometry (v1 -> v3): dual rc=1 empty added & removed
    const identRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[2].id,
      mode: 'csg3',
    });
    assert.equal(identRes.isError, false, `identical-geometry 2D diff failed: ${identRes.text}`);
    assert.equal(identRes.structuredContent.ok, true);
    assert.equal(identRes.structuredContent.mode, '2d');
    const identUnchanged = await mcp.resolveDiffChannelPayload(identRes.structuredContent, 'unchanged');
    const identAdded = await mcp.resolveDiffChannelPayload(identRes.structuredContent, 'added');
    const identRemoved = await mcp.resolveDiffChannelPayload(identRes.structuredContent, 'removed');
    assert.ok(identUnchanged.text && inspectSvgDocument(identUnchanged.text).hasGeometry);
    if (identAdded.text) {
      assert.equal(inspectSvgDocument(identAdded.text).hasGeometry, false);
    }
    if (identRemoved.text) {
      assert.equal(inspectSvgDocument(identRemoved.text).hasGeometry, false);
    }
  });

  test('T2-X5: Untracked files (in Git repo and non-Git dir) report hasGitHead: false and reject HEAD diff', async (t) => {
    const sandbox = createE2eSandbox('t2-x5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('untracked-repo');
    repo.writeFile('committed.scad', BOX_BASE);
    repo.commitAll('Committed file');
    const untrackedInGit = repo.writeFile('untracked.scad', BOX_BOSS_HOLE);
    const nonGitFile = sandbox.writeScadFile(join('outside', 'plain.scad'), BOX_BASE);

    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    for (const filePath of [untrackedInGit, nonGitFile]) {
      const res = await mcp.previewOpenScad({ filePath });
      assert.equal(res.isError, false);
      assert.equal(getHasGitHead(res.structuredContent), false, `${filePath} must have hasGitHead: false`);

      const modelKey = requireModelKey(res.structuredContent);
      const projectId = requireProjectId(res.structuredContent);
      const v1 = requireIterations(res.structuredContent, 1)[0];

      const headDiff = await mcp.renderScad({
        action: 'diff_iterations',
        modelKey,
        projectId,
        fromIterationId: 'HEAD',
        toIterationId: v1.id,
        mode: 'csg3',
      });
      assert.ok(
        headDiff.isError || headDiff.structuredContent.ok === false,
        `HEAD diff on untracked file ${filePath} must fail cleanly`,
      );
      assert.ok(existsSync(filePath));
    }
  });
});
