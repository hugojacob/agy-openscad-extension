// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, test } from 'node:test';

import {
  assertApprox,
  assertBuiltPluginPresent,
  BOX_BASE,
  BOX_BOSS_HOLE,
  BRACKET_2D_V1,
  BRACKET_2D_V2,
  CAVITY_HOLLOW,
  CAVITY_SOLID,
  createE2eSandbox,
  extractBalancedMethodBody,
  extractElementMarkupById,
  extractStandaloneTimeline,
  fastIter,
  findGitHeadIterationId,
  getComputationMode,
  getDiffStats,
  getFallbackReason,
  hasXRayPinOcclusionBypass,
  HEAVY_CSG,
  HEAVY_CSG_B,
  inspectOffMesh,
  inspectSvgDocument,
  inspectViewerHtml,
  makeSpatialPin,
  makeValidPngBase64,
  OPEN_NON_MANIFOLD,
  paramBox,
  parseStandalonePreviewHtml,
  readBuiltViewerHtml,
  REQUIRED_THEME_TOKENS,
  requireDefined,
  requireIterations,
  requireModelKey,
  requireProjectId,
  requireString,
  sleep,
  STANDALONE_MAX_ITERATIONS,
  SYNTAX_ERR,
  VIEWER_HTML_MAX_BYTES,
} from './e2eHarness.ts';
import type { SpatialPinPayload } from './e2eHarness.ts';

describe('Tier 3 — Cross-Feature Pairwise Combinations (14 Tests)', () => {
  test('T3-P1: Timeline + Error tick + Recovery + 3-way CSG skip', async (t) => {
    const sandbox = createE2eSandbox('t3-p1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'p1_skip.scad' });
    const rErr = await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'p1_skip.scad' });
    const r3 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'p1_skip.scad' });
    assert.equal(rErr.isError, true);
    assert.equal(r3.isError, false);

    const modelKey = requireModelKey(r3.structuredContent);
    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    const iterations = requireIterations(list.structuredContent, 3, true);
    assert.deepEqual(
      iterations.map((it) => it.status),
      ['ok', 'error', 'ok'],
    );

    const badDiff = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.ok(badDiff.isError || badDiff.structuredContent.ok === false);

    const goodDiff = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[2].id,
      mode: 'csg3',
    });
    assert.equal(goodDiff.isError, false);
    assert.equal(getComputationMode(goodDiff.structuredContent), 'csg3');
    const stats = getDiffStats(goodDiff.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 3840, 20, 'skip-error unchanged');
    assertApprox(stats.addedVolumeMm3, 384, 10, 'skip-error added');
    assertApprox(stats.removedVolumeMm3, 160, 10, 'skip-error removed');
  });

  test('T3-P2: Git HEAD baseline + local v1..v3 + parity between diff_iterations(HEAD, v3) and diff_openscad', async (t) => {
    const sandbox = createE2eSandbox('t3-p2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('p2-git-parity');
    const filePath = repo.writeFile('housing.scad', BOX_BASE);
    repo.commitAll('Commit v0 BOX_BASE');

    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    repo.writeFile('housing.scad', 'cube([22, 20, 10]);\n');
    await mcp.previewOpenScad({ filePath });
    repo.writeFile('housing.scad', 'cube([24, 20, 10]);\n');
    await mcp.previewOpenScad({ filePath });
    repo.writeFile('housing.scad', BOX_BOSS_HOLE);
    const r3 = await mcp.previewOpenScad({ filePath });

    const modelKey = requireModelKey(r3.structuredContent);
    const projectId = requireProjectId(r3.structuredContent);
    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.structuredContent.hasGitHead, true);
    const iterations = requireIterations(list.structuredContent, 1, true);
    const headId = findGitHeadIterationId(iterations);
    const v3 = requireDefined(
      iterations.filter((it) => it.trigger !== 'git_head').at(-1),
      'must have recorded local v3 iteration',
    );

    const iterDiff = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      projectId,
      fromIterationId: headId,
      toIterationId: v3.id,
      mode: 'csg3',
    });
    const toolDiff = await mcp.diffOpenScad({ filePath });

    assert.equal(iterDiff.isError, false);
    assert.equal(toolDiff.isError, false);
    assert.equal(getComputationMode(iterDiff.structuredContent), 'csg3');
    assert.equal(getComputationMode(toolDiff.structuredContent), 'csg3');

    const sIter = getDiffStats(iterDiff.structuredContent);
    const sTool = getDiffStats(toolDiff.structuredContent);
    assert.equal(sIter.unchangedTriangles, sTool.unchangedTriangles);
    assert.equal(sIter.addedTriangles, sTool.addedTriangles);
    assert.equal(sIter.removedTriangles, sTool.removedTriangles);
    assertApprox(sIter.unchangedVolumeMm3, sTool.unchangedVolumeMm3 ?? -1, 5, 'HEAD parity unchanged');
    assertApprox(sIter.addedVolumeMm3, sTool.addedVolumeMm3 ?? -1, 5, 'HEAD parity added');
    assertApprox(sIter.removedVolumeMm3, sTool.removedVolumeMm3 ?? -1, 5, 'HEAD parity removed');
  });

  test('T3-P3: Parallel 3-worker pool + supersedeKey preemption + 3-way CSG LRU cache hit', async (t) => {
    const sandbox = createE2eSandbox('t3-p3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({
      hostMode: 'ui',
      extraEnv: { OPENSCAD_MAX_WORKERS: '3' },
    });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'p3_pool.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'p3_pool.scad' });
    const rHeavyA = await mcp.previewOpenScad({ code: HEAVY_CSG, displayName: 'p3_pool.scad' }, 45_000);
    const rHeavyB = await mcp.previewOpenScad({ code: HEAVY_CSG_B, displayName: 'p3_pool.scad' }, 45_000);
    assert.equal(r1.isError, false, `BOX_BASE setup failed: ${r1.text}`);
    assert.equal(r2.isError, false, `BOX_BOSS_HOLE setup failed: ${r2.text}`);
    assert.equal(rHeavyA.isError, false, `HEAVY_CSG setup failed: ${rHeavyA.text}`);
    assert.equal(rHeavyB.isError, false, `HEAVY_CSG_B setup failed: ${rHeavyB.text}`);
    const modelKey = requireModelKey(rHeavyB.structuredContent);
    const iterations = requireIterations(rHeavyB.structuredContent, 4);

    const slow = mcp.callToolAsync(
      'render_scad',
      {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: iterations[2].id,
        toIterationId: iterations[3].id,
        mode: 'csg3',
        supersedeKey: 'p3_scrub',
      },
      45_000,
    );
    await sleep(40);
    const fast = mcp.callToolAsync('render_scad', {
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
      supersedeKey: 'p3_scrub',
    });

    const [slowRes, fastRes] = await Promise.all([slow.promise, fast.promise]);
    assert.ok(slowRes.structuredContent.superseded === true || slowRes.structuredContent.cancelled === true);
    assert.equal(fastRes.isError, false);
    assert.equal(getComputationMode(fastRes.structuredContent), 'csg3');

    // Immediate repeat must hit 3-way CSG LRU cache
    const cached = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(cached.isError, false);
    assert.equal(cached.structuredContent.cacheHit, true, 'repeat 3-way CSG diff must hit LRU cache');

    const closed = await mcp.close(3_000);
    assert.equal(closed.exitCode, 0);
  });

  test('T3-P4: Old-iteration pin + diff-surface removed pin + server restart + unified diff context', async (t) => {
    const sandbox = createE2eSandbox('t3-p4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    await mcp1.previewOpenScad({ code: paramBox(20, 10), displayName: 'p4_pins.scad' });
    await mcp1.previewOpenScad({ code: paramBox(28, 12), displayName: 'p4_pins.scad' });
    await mcp1.previewOpenScad({ code: paramBox(34, 15), displayName: 'p4_pins.scad' });
    const r4 = await mcp1.previewOpenScad({ code: paramBox(42, 20), displayName: 'p4_pins.scad' });
    const modelKey = requireModelKey(r4.structuredContent);
    const iterations = requireIterations(r4.structuredContent, 4);

    const pins: SpatialPinPayload[] = [
      makeSpatialPin({
        number: 1,
        note: 'Keep v1 side wall flush',
        iterationId: iterations[0].id,
        iterationIndex: iterations[0].index,
        iterationLabel: 'v1',
      }),
      makeSpatialPin({
        number: 2,
        note: 'Inspect removed step between v1 and v4',
        point: [18, 7, 5],
        iterationId: iterations[3].id,
        iterationIndex: iterations[3].index,
        iterationLabel: 'v4',
        diffRangeLabel: 'v1→v4',
        diffRole: 'removed',
      }),
    ];
    const saved = await mcp1.renderScad({ action: 'save_pins', modelKey, pins });
    assert.equal(saved.isError, false);
    assert.equal(saved.structuredContent.savedCount, 2);

    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const list = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    const reloadedPins = list.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(reloadedPins.length, 2);
    assert.equal(reloadedPins[0].iterationLabel, 'v1');
    assert.equal(reloadedPins[1].diffRole, 'removed');

    const ctx = await mcp2.renderScad({
      action: 'get_iteration_diff_context',
      modelKey,
      iterationIds: [iterations[0].id],
      targetIterationId: iterations[3].id,
    });
    assert.equal(ctx.isError, false);
    const diffs = ctx.structuredContent.diffs as Array<{
      iterationLabel: string;
      targetLabel: string;
      unifiedDiff: string;
    }>;
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].iterationLabel, 'v1');
    assert.equal(diffs[0].targetLabel, 'v4');
    assert.match(diffs[0].unifiedDiff, /^-width = 20;/m);
    assert.match(diffs[0].unifiedDiff, /^\+width = 42;/m);
  });

  test('T3-P5: Enclosed internal cavity removed pin + save_snapshot(iterationLabel) + X-Ray bypass contract', async (t) => {
    assertBuiltPluginPresent();
    const sandbox = createE2eSandbox('t3-p5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: CAVITY_SOLID, displayName: 'p5_cavity.scad' });
    const r2 = await mcp.previewOpenScad({ code: CAVITY_HOLLOW, displayName: 'p5_cavity.scad' });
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
    assertApprox(getDiffStats(diffRes.structuredContent).removedVolumeMm3, 1000, 15, 'internal cavity removed');

    const interiorPin = makeSpatialPin({
      number: 1,
      note: 'Internal red cavity wall needs +1 mm clearance',
      point: [0, 0, 5],
      normal: [0, 0, -1],
      faceLabel: '-Z inner ceiling',
      iterationId: iterations[1].id,
      iterationIndex: iterations[1].index,
      iterationLabel: 'v2',
      diffRangeLabel: 'v1→v2',
      diffRole: 'removed',
    });
    const savePinRes = await mcp.renderScad({ action: 'save_pins', modelKey, pins: [interiorPin] });
    assert.equal(savePinRes.isError, false);
    assert.equal(savePinRes.structuredContent.savedCount, 1);

    const snapRes = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'p5_cavity.scad',
      iterationLabel: 'v1-v2',
      pngBase64: makeValidPngBase64(800, 600),
    });
    assert.equal(snapRes.isError, false);
    const snapPath = requireString(snapRes.structuredContent.snapshotPath, 'snapshotPath must be present');
    assert.ok(existsSync(snapPath));
    assert.match(basename(snapPath), /v1-v2/i);

    // Cross-check viewer.html non-vacuous X-Ray pin callout bypass, X-Ray diff & depthMask(false)
    const viewer = inspectViewerHtml(readBuiltViewerHtml());
    const xrayBody = requireDefined(
      extractBalancedMethodBody(viewer.scriptBlock, 'isXRayActive'),
      'viewer.html must preserve Renderer3D.isXRayActive() method',
    );
    assert.doesNotMatch(
      xrayBody,
      /diff/i,
      'isXRayActive() must remain active in Diff mode',
    );
    assert.ok(
      hasXRayPinOcclusionBypass(viewer.scriptBlock),
      'viewer.html must bypass pin occlusion when X-Ray is active (in Renderer3D.isPointOccluded or pin-callout collector)',
    );
    assert.ok(viewer.strippedScriptBlock.includes('setThreeWayDiffMeshes'));
    assert.match(viewer.strippedScriptBlock, /depthMask\(\s*(?:false|!1)\s*\)/);
  });

  test('T3-P6: Customizer live slider drags excluded + customizer_save recorded + manual render recorded', async (t) => {
    const sandbox = createE2eSandbox('t3-p6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('p6_param.scad', paramBox(20, 10));
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ filePath });
    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);

    // 3 noisy live slider drags (no recordTrigger) -> must NOT record
    for (const width of [25, 30, 35]) {
      const drag = await mcp.renderScad({
        action: 'render',
        projectId,
        modelKey,
        overrides: { width },
      });
      assert.equal(drag.isError, false);
    }

    // Customizer Save to file -> MUST record
    sandbox.writeScadFile('p6_param.scad', paramBox(35, 10));
    const saved = await mcp.renderScad({
      action: 'render',
      projectId,
      modelKey,
      recordTrigger: 'customizer_save',
    });
    assert.equal(saved.isError, false);

    // Manual Render -> MUST record
    sandbox.writeScadFile('p6_param.scad', paramBox(35, 18));
    const manual = await mcp.renderScad({
      action: 'render',
      projectId,
      modelKey,
      recordTrigger: 'manual',
    });
    assert.equal(manual.isError, false);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    const iterations = requireIterations(list.structuredContent, 3, true);
    assert.equal(iterations.length, 3, 'live slider drags must not pollute timeline');
    assert.deepEqual(
      iterations.map((it) => it.trigger),
      ['llm', 'customizer_save', 'manual'],
    );
  });

  test('T3-P7: restore_iteration(v1) + preview_openscad records v4 with zero geometric delta vs v1', async (t) => {
    const sandbox = createE2eSandbox('t3-p7-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('p7_restore.scad', BOX_BASE);
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ filePath });
    sandbox.writeScadFile('p7_restore.scad', BOX_BOSS_HOLE);
    await mcp.previewOpenScad({ filePath });
    sandbox.writeScadFile('p7_restore.scad', CAVITY_HOLLOW);
    const r3 = await mcp.previewOpenScad({ filePath });

    const modelKey = requireModelKey(r3.structuredContent);
    const projectId = requireProjectId(r3.structuredContent);
    const iters3 = requireIterations(r3.structuredContent, 3);
    assert.equal(iters3.length, 3);

    const restore = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: iters3[0].id,
      expectedCurrentDepsSha256: iters3[2].depsSha256,
    });
    assert.equal(restore.isError, false);
    assert.equal(restore.structuredContent.restored, true);
    assert.equal(readFileSync(filePath, 'utf8'), BOX_BASE);

    const r4 = await mcp.previewOpenScad({ filePath });
    assert.equal(r4.isError, false);
    const iters4 = requireIterations(r4.structuredContent, 4);
    assert.equal(iters4.length, 4);

    const diffV1V4 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters4[0].id,
      toIterationId: iters4[3].id,
      mode: 'csg3',
    });
    assert.equal(diffV1V4.isError, false);
    const stats = getDiffStats(diffV1V4.structuredContent);
    assert.equal(stats.addedTriangles, 0);
    assert.equal(stats.removedTriangles, 0);
    assertApprox(stats.netVolumeDeltaMm3, 0, 1, 'restored v4 vs v1 zero delta');
  });

  test('T3-P8: Multi-file include <dims.scad> edit + depsSha256 change + mesh eviction re-renders archived v1 deps', async (t) => {
    const sandbox = createE2eSandbox('t3-p8-');
    t.after(async () => {
      await sandbox.dispose();
    });
    sandbox.writeScadFile('dims.scad', 'box_h = 10;\n');
    const mainPath = sandbox.writeScadFile(
      'main.scad',
      'include <dims.scad>\ncube([20, 20, box_h]);\n',
    );

    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });
    const r1 = await mcp1.previewOpenScad({ filePath: mainPath });
    assert.equal(r1.isError, false);

    // Modify ONLY the included file dims.scad
    sandbox.writeScadFile('dims.scad', 'box_h = 25;\n');
    const r2 = await mcp1.previewOpenScad({ filePath: mainPath });
    assert.equal(r2.isError, false);

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    assert.equal(iterations.length, 2, 'editing included dims.scad must produce new depsSha256 and v2');
    assert.notEqual(iterations[0].depsSha256, iterations[1].depsSha256);

    // Evict cached mesh artifacts and restart server so RAM LRU is empty
    const evicted = sandbox.evictCachedMeshArtifacts();
    assert.ok(evicted >= 1);
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });

    // Re-rendering v1 MUST use v1's archived dims.scad (box_h = 10 -> 4000 mm3), NOT disk (box_h = 25 -> 10000 mm3)!
    const getV1 = await mcp2.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: iterations[0].id,
    });
    assert.equal(getV1.isError, false, `re-render v1 from archived multi-file bundle failed: ${getV1.text}`);
    const v1Off = inspectOffMesh(await mcp2.resolveTextPayload(getV1.structuredContent));
    const v1Bounds = requireDefined(v1Off.bounds, 'archived v1 OFF must have bounds');
    assertApprox(v1Bounds.size[2], 10, 0.2, 'archived v1 box_h must be 10 (not disk 25)');
    assertApprox(v1Off.volumeMm3, 4000, 15, 'archived v1 volume');
  });

  test('T3-P9: 2D SVG timeline persists across server restart and computes 2D green/red diff', async (t) => {
    const sandbox = createE2eSandbox('t3-p9-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    await mcp1.previewOpenScad({ code: BRACKET_2D_V1, displayName: 'p9_2d.scad' });
    const r2 = await mcp1.previewOpenScad({ code: BRACKET_2D_V2, displayName: 'p9_2d.scad' });
    const modelKey = requireModelKey(r2.structuredContent);

    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const list = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    const iterations = requireIterations(list.structuredContent, 2, true);
    assert.equal(iterations.length, 2);
    assert.equal(iterations[0].mode, '2d');
    assert.equal(iterations[1].mode, '2d');

    const diffRes = await mcp2.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false);
    assert.equal(diffRes.structuredContent.mode, '2d');
    for (const role of ['unchanged', 'added', 'removed'] as const) {
      const ch = await mcp2.resolveDiffChannelPayload(diffRes.structuredContent, role);
      assert.ok(ch.text && inspectSvgDocument(ch.text).hasGeometry, `2D '${role}' SVG missing after restart`);
    }
  });

  test('T3-P10: Non-manifold fallback (v1->v2 overlay) + manifold repair (v1->v3 csg3) on same timeline', async (t) => {
    const sandbox = createE2eSandbox('t3-p10-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'p10_repair.scad' });
    await mcp.previewOpenScad({ code: OPEN_NON_MANIFOLD, displayName: 'p10_repair.scad' });
    const r3 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'p10_repair.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);

    const diffBroken = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffBroken.isError, false);
    assert.equal(getComputationMode(diffBroken.structuredContent), 'overlay');
    assert.match(getFallbackReason(diffBroken.structuredContent) ?? '', /non.?manifold|manifold/i);

    const diffFixed = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[2].id,
      mode: 'csg3',
    });
    assert.equal(diffFixed.isError, false);
    assert.equal(getComputationMode(diffFixed.structuredContent), 'csg3');
    const stats = getDiffStats(diffFixed.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 3840, 20, 'repaired unchanged');
    assertApprox(stats.addedVolumeMm3, 384, 10, 'repaired added');
    assertApprox(stats.removedVolumeMm3, 160, 10, 'repaired removed');
  });

  test('T3-P11: Standalone CLI HTML + 11 iterations with error tick + <= 10 cap', async (t) => {
    const sandbox = createE2eSandbox('t3-p11-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    let lastRes = await mcp.previewOpenScad({ code: fastIter(1), displayName: 'p11_cli.scad' });
    for (let i = 2; i <= 11; i++) {
      if (i === 5) {
        const errRes = await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'p11_cli.scad' });
        assert.equal(errRes.isError, true);
      } else {
        lastRes = await mcp.previewOpenScad({ code: fastIter(i), displayName: 'p11_cli.scad' });
        assert.equal(lastRes.isError, false);
      }
    }

    const htmlPath = requireString(lastRes.structuredContent.previewHtmlPath, 'previewHtmlPath must be present');
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(htmlPath);
    assert.equal(parsed.payload.meshDeferred, false);
    const embedded = extractStandaloneTimeline(parsed.payload);
    assert.ok(
      embedded.length <= STANDALONE_MAX_ITERATIONS,
      `standalone CLI HTML must cap timeline at <= ${STANDALONE_MAX_ITERATIONS}, got ${embedded.length}`,
    );
    assert.ok(embedded.length >= 1);
    assert.ok(embedded.some((entry) => entry.label === 'v11'));
  });

  test('T3-P12: Dual-model timeline & pin isolation + clear_iterations on Model A leaves Model B intact', async (t) => {
    const sandbox = createE2eSandbox('t3-p12-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const fileB = sandbox.writeScadFile('model_b.scad', BOX_BASE);
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    // Model A (inline): 3 iters + 2 pins
    await mcp1.previewOpenScad({ code: fastIter(1), displayName: 'model_a.scad' });
    await mcp1.previewOpenScad({ code: fastIter(2), displayName: 'model_a.scad' });
    const rA3 = await mcp1.previewOpenScad({ code: fastIter(3), displayName: 'model_a.scad' });
    const keyA = requireModelKey(rA3.structuredContent);
    await mcp1.renderScad({
      action: 'save_pins',
      modelKey: keyA,
      pins: [
        makeSpatialPin({ number: 1, note: 'Pin A1', iterationLabel: 'v1' }),
        makeSpatialPin({ number: 2, note: 'Pin A2', iterationLabel: 'v3' }),
      ],
    });

    // Model B (file): 2 iters + 1 pin
    await mcp1.previewOpenScad({ filePath: fileB });
    sandbox.writeScadFile('model_b.scad', BOX_BOSS_HOLE);
    const rB2 = await mcp1.previewOpenScad({ filePath: fileB });
    const keyB = requireModelKey(rB2.structuredContent);
    await mcp1.renderScad({
      action: 'save_pins',
      modelKey: keyB,
      pins: [makeSpatialPin({ number: 1, note: 'Pin B1', iterationLabel: 'v2' })],
    });

    // Clear ONLY Model A
    const clr = await mcp1.renderScad({ action: 'clear_iterations', modelKey: keyA });
    assert.equal(clr.isError, false);
    assert.equal(clr.structuredContent.cleared, true);

    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const listA = await mcp2.renderScad({ action: 'list_iterations', modelKey: keyA });
    const listB = await mcp2.renderScad({ action: 'list_iterations', modelKey: keyB });

    assert.deepEqual(listA.structuredContent.iterations, []);
    assert.equal(requireIterations(listB.structuredContent, 2, true).length, 2);
    const pinsB = listB.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(pinsB.length, 1);
    assert.equal(pinsB[0].note, 'Pin B1');
  });

  test('T3-P13: Built viewer.html holistic cross-feature coherence via live resources/read', async (t) => {
    assertBuiltPluginPresent();
    const sandbox = createE2eSandbox('t3-p13-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const contents = await mcp.readResource('ui://openscad/viewer.html');
    const html = contents[0]?.text ?? '';
    const v = inspectViewerHtml(html);

    assert.ok(v.byteLength < VIEWER_HTML_MAX_BYTES);
    assert.equal(v.hasInnerCspMeta, false);
    assert.equal(v.hasLicenseHeader, true);

    // Docked right-side scrollable #history-drawer inside #workspace + solid range bar + Split Wipe
    const workspaceIdx = v.getElementIndex('workspace');
    const historyIdx = v.getElementIndex('history-drawer');
    const mainEnd = v.markupHtml.indexOf('</main>');
    const consoleIdx = v.getElementIndex('console-drawer');
    assert.ok(
      workspaceIdx >= 0 && historyIdx > workspaceIdx && mainEnd > historyIdx && consoleIdx > mainEnd,
      `#history-drawer (${historyIdx}) must be docked inside #workspace (${workspaceIdx}..${mainEnd}) ahead of #console-drawer (${consoleIdx})`,
    );
    assert.match(v.timelineCss, /overflow-y\s*:\s*(?:auto|scroll)\b/);
    const tickCssTarget = v.timelineTickCss.length > 0 ? v.timelineTickCss : v.timelineCss;
    assert.match(
      tickCssTarget,
      /(?<![A-Za-z0-9_-])min-height\s*:\s*(?:4[4-9]|[5-9]\d|\d{3,})(?:\.\d+)?px/,
      'History drawer cards must enforce ergonomic min-height >= 44px',
    );
    const rangeBarMatch = v.styleBlock.match(/#timeline-range-bar[^{]*\{([^}]*)\}/);
    assert.ok(rangeBarMatch && !/linear-gradient/i.test(rangeBarMatch[1]));

    // X-Ray + Diff + Split Wipe + Edges + 3-channel + 2D + Camera + Historical Customizer + Smart Follow + Pins
    assert.doesNotMatch(v.strippedScriptBlock, /uXRayMode\s*!=\s*0\s*&&\s*uPassMode\s*==\s*0/);
    assert.doesNotMatch(v.strippedScriptBlock, /uPassMode\s*==\s*0\s*&&\s*uXRayMode\s*!=\s*0/);
    assert.match(v.strippedScriptBlock, /depthMask\(\s*(?:false|!1)\s*\)/);
    assert.ok(v.strippedScriptBlock.includes('POLYGON_OFFSET_FILL'));
    assert.ok(v.strippedScriptBlock.includes('SCISSOR_TEST'));
    const xrayBody = requireDefined(
      extractBalancedMethodBody(v.scriptBlock, 'isXRayActive'),
      'viewer.html must preserve Renderer3D.isXRayActive() method',
    );
    assert.doesNotMatch(
      xrayBody,
      /diff/i,
      'isXRayActive() must remain active in Diff mode',
    );
    assert.ok(
      hasXRayPinOcclusionBypass(v.scriptBlock),
      'holistic viewer.html must bypass pin occlusion when X-Ray is active (in Renderer3D.isPointOccluded or pin-callout collector)',
    );
    const customizerSurface = `${extractElementMarkupById(v.markupHtml, 'customizer-drawer')}\n${v.strippedScriptBlock}`;
    assert.match(
      customizerSurface,
      /read-?only|switch to latest|latest iteration|customizer[^;"'\n]{0,40}\b(?:read-?only|locked)\b|(?:historical|viewing|old)[^;"'\n]{0,40}customizer[^;"'\n]{0,40}\bdisabled\b/i,
      'holistic viewer.html must guard historical Customizer as read-only',
    );
    for (const token of REQUIRED_THEME_TOKENS) {
      assert.ok(v.html.includes(token), `holistic viewer.html check missing theme token '${token}'`);
    }
    for (const token of [
      'setThreeWayDiffMeshes',
      'setDiffLayerVisibility',
      'setSplitWipeMode',
      'setDiffSvgs',
      'reframePreservingOrientation',
      'diffRole',
      'save_pins',
      'get_iteration_diff_context',
      'ui/update-model-context',
      'follow_single',
      'slide_diff',
      'stay_notify',
    ]) {
      assert.ok(
        v.strippedScriptBlock.includes(token),
        `holistic viewer.html check missing script token '${token}'`,
      );
    }
  });

  test('T3-P14: Bundled DejaVu text() fontconfig works inside 3-way CSG iteration diff', async (t) => {
    const sandbox = createE2eSandbox('t3-p14-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({
      code: 'linear_extrude(4) text("A", size=10);\n',
      displayName: 'text_diff.scad',
    });
    const r2 = await mcp.previewOpenScad({
      code: 'linear_extrude(4) text("AB", size=10);\n',
      displayName: 'text_diff.scad',
    });
    assert.equal(r1.isError, false, `text("A") failed: ${r1.text}`);
    assert.equal(r2.isError, false, `text("AB") failed: ${r2.text}`);

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `text() 3-way CSG diff failed: ${diffRes.text}`);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');
    const stats = getDiffStats(diffRes.structuredContent);
    assert.ok((stats.unchangedTriangles ?? 0) > 20, 'text("A") should remain in unchanged channel');
    assert.ok((stats.addedTriangles ?? 0) > 20, 'added "B" glyph must appear in added channel');
    assert.ok((stats.addedVolumeMm3 ?? 0) > 10, 'added "B" glyph must have positive volume');
  });
});
