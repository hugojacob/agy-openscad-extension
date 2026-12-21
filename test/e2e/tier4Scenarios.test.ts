// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, test } from 'node:test';

import {
  assertApprox,
  createE2eSandbox,
  extractStandaloneTimeline,
  fastIter,
  findGitHeadIterationId,
  getActiveIterationId,
  getComputationMode,
  getDiffStats,
  getFallbackReason,
  getHasGitHead,
  inspectOffMesh,
  inspectSvgDocument,
  makeSpatialPin,
  makeValidPngBase64,
  MAX_ITERATIONS_PER_MODEL,
  OPEN_NON_MANIFOLD,
  parseStandalonePreviewHtml,
  requireDefined,
  requireIterations,
  requireModelKey,
  requireProjectId,
  requireString,
  STANDALONE_MAX_ITERATIONS,
} from './e2eHarness.ts';
import type { SpatialPinPayload } from './e2eHarness.ts';

describe('Tier 4 — Real-World Multi-Step CAD Design Scenarios (6 Scenarios)', () => {
  test('T4-S1: 12-Iteration Parametric Enclosure Evolution (Flagship E2E Journey)', async (t) => {
    const sandbox = createE2eSandbox('t4-s1-');
    t.after(async () => {
      await sandbox.dispose();
    });

    const v1Src = '/* [Enclosure] */\nwall = 2; // [1:1:6]\ncube([60, 40, 25]);\n';
    const v2Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'difference() {',
      '  cube([60, 40, 25]);',
      '  translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '}',
      '',
    ].join('\n');
    const v3Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'union() {',
      '  difference() {',
      '    cube([60, 40, 25]);',
      '    translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '  }',
      '  for (x = [4, 52], y = [4, 32]) translate([x, y, wall]) cube([4, 4, 20]);',
      '}',
      '',
    ].join('\n');
    const v4Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'difference() {',
      '  union() {',
      '    difference() {',
      '      cube([60, 40, 25]);',
      '      translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '    }',
      '    for (x = [4, 52], y = [4, 32]) translate([x, y, wall]) cube([4, 4, 20]);',
      '  }',
      '  for (x = [6, 54], y = [6, 34]) translate([x, y, 10]) cylinder(r=1.5, h=14, $fn=12);',
      '}',
      '',
    ].join('\n');
    const v5ErrSrc = '/* [Enclosure] */\nwall = 2;\ndifference() { cube([60, 40, 25]);\n';
    const v6Src = `${v4Src}// v6 verified bosses + M3 holes\n`;
    const v7Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'difference() {',
      '  union() {',
      '    difference() {',
      '      cube([60, 40, 25]);',
      '      translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '    }',
      '    for (x = [4, 52], y = [4, 32]) translate([x, y, wall]) cube([4, 4, 20]);',
      '  }',
      '  for (x = [6, 54], y = [6, 34]) translate([x, y, 10]) cylinder(r=1.5, h=14, $fn=12);',
      '  translate([1, 1, 23]) cube([58, 38, 3]);',
      '}',
      '',
    ].join('\n');
    const v8Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'union() {',
      '  difference() {',
      '    union() {',
      '      difference() {',
      '        cube([60, 40, 25]);',
      '        translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '      }',
      '      for (x = [4, 52], y = [4, 32]) translate([x, y, wall]) cube([4, 4, 20]);',
      '    }',
      '    for (x = [6, 54], y = [6, 34]) translate([x, y, 10]) cylinder(r=1.5, h=14, $fn=12);',
      '    translate([1, 1, 23]) cube([58, 38, 3]);',
      '  }',
      '  // Internal PCB baffle wall',
      '  translate([28, wall, wall]) cube([3, 40 - 2*wall, 16]);',
      '}',
      '',
    ].join('\n');
    const v9Src = [
      '/* [Enclosure] */',
      'wall = 2; // [1:1:6]',
      'difference() {',
      '  union() {',
      '    difference() {',
      '      cube([60, 40, 25]);',
      '      translate([wall, wall, wall]) cube([60 - 2*wall, 40 - 2*wall, 26]);',
      '    }',
      '    for (x = [4, 52], y = [4, 32]) translate([x, y, wall]) cube([4, 4, 20]);',
      '  }',
      '  for (x = [6, 54], y = [6, 34]) translate([x, y, 10]) cylinder(r=1.5, h=14, $fn=12);',
      '  translate([1, 1, 23]) cube([58, 38, 3]);',
      '  // Side USB cutout (baffle removed)',
      '  translate([-1, 14, 8]) cube([wall + 3, 12, 7]);',
      '}',
      '',
    ].join('\n');
    const v10Src = v9Src.replace('wall = 2;', 'wall = 3;');
    const v11Src = v10Src.replace(
      '  // Side USB cutout (baffle removed)',
      '  // Top vent slot + Side USB cutout',
    ).replace(
      '  translate([-1, 14, 8]) cube([wall + 3, 12, 7]);',
      '  translate([-1, 14, 8]) cube([wall + 3, 12, 7]);\n  translate([20, -1, 14]) cube([20, wall + 3, 4]);',
    );
    const v12Src = [
      'union() {',
      v11Src,
      '  translate([18, 18, 3]) cube([24, 3, 6]);',
      '}',
      '',
    ].join('\n');

    const filePath = sandbox.writeScadFile('enclosure.scad', v1Src);
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp1.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);

    const llmSteps: Array<{ src: string; expectError: boolean }> = [
      { src: v2Src, expectError: false },
      { src: v3Src, expectError: false },
      { src: v4Src, expectError: false },
      { src: v5ErrSrc, expectError: true },
      { src: v6Src, expectError: false },
      { src: v7Src, expectError: false },
      { src: v8Src, expectError: false },
      { src: v9Src, expectError: false },
    ];
    for (const step of llmSteps) {
      sandbox.writeScadFile('enclosure.scad', step.src);
      const res = await mcp1.previewOpenScad({ filePath });
      assert.equal(res.isError, step.expectError, `step expected isError=${String(step.expectError)}: ${res.text}`);
    }

    // v10: Customizer Save wall thickness tweak
    sandbox.writeScadFile('enclosure.scad', v10Src);
    const r10 = await mcp1.renderScad({
      action: 'render',
      projectId,
      modelKey,
      recordTrigger: 'customizer_save',
    });
    assert.equal(r10.isError, false);

    // v11: Manual Render vent slot
    sandbox.writeScadFile('enclosure.scad', v11Src);
    const r11 = await mcp1.renderScad({
      action: 'render',
      projectId,
      modelKey,
      recordTrigger: 'manual',
    });
    assert.equal(r11.isError, false);

    // v12: Final LLM rib tweak
    sandbox.writeScadFile('enclosure.scad', v12Src);
    const r12 = await mcp1.previewOpenScad({ filePath });
    assert.equal(r12.isError, false);

    const list1 = await mcp1.renderScad({ action: 'list_iterations', modelKey });
    const iters = requireIterations(list1.structuredContent, 12, true);
    assert.equal(iters.length, 12, 'expected all 12 enclosure iterations');
    assert.equal(iters[4].status, 'error', 'v5 syntax error must be marked status: error');
    assert.equal(iters[9].trigger, 'customizer_save');
    assert.equal(iters[10].trigger, 'manual');
    assert.equal(iters[11].trigger, 'llm');

    // (a) 3-way CSG v2 -> v11
    const diffV2V11 = await mcp1.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters[1].id,
      toIterationId: iters[10].id,
      mode: 'csg3',
    });
    assert.equal(diffV2V11.isError, false);
    assert.equal(getComputationMode(diffV2V11.structuredContent), 'csg3');
    const s211 = getDiffStats(diffV2V11.structuredContent);
    assert.ok((s211.unchangedTriangles ?? 0) > 0);
    assert.ok((s211.addedTriangles ?? 0) > 0);
    assert.ok((s211.removedTriangles ?? 0) > 0);

    // (b) 3-way CSG v8 -> v9 isolates removed internal PCB baffle
    const diffV8V9 = await mcp1.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters[7].id,
      toIterationId: iters[8].id,
      mode: 'csg3',
    });
    assert.equal(diffV8V9.isError, false);
    assert.equal(getComputationMode(diffV8V9.structuredContent), 'csg3');
    const removedBaffle = await mcp1.resolveDiffChannelPayload(diffV8V9.structuredContent, 'removed');
    const removedBaffleText = requireDefined(removedBaffle.text, 'v8->v9 removed baffle OFF must be returned');
    const baffleOff = inspectOffMesh(removedBaffleText);
    assert.ok(baffleOff.volumeMm3 > 1000, `expected removed baffle + USB cutout > 1000 mm3, got ${baffleOff.volumeMm3}`);

    // (c) Save unified pins (#1 [v2], #2 [v8->v9, removed]) + tagged snapshot + unified diff context
    const pins: SpatialPinPayload[] = [
      makeSpatialPin({
        number: 1,
        note: 'Revert to v2 thinner 2 mm wall here',
        point: [30, 0, 12],
        normal: [0, -1, 0],
        faceLabel: '-Y front',
        iterationId: iters[1].id,
        iterationIndex: iters[1].index,
        iterationLabel: 'v2',
      }),
      makeSpatialPin({
        number: 2,
        note: 'Restore half-height PCB baffle that was removed in v9',
        point: [29.5, 20, 10],
        normal: [1, 0, 0],
        faceLabel: '+X baffle',
        iterationId: iters[8].id,
        iterationIndex: iters[8].index,
        iterationLabel: 'v9',
        diffRangeLabel: 'v8→v9',
        diffRole: 'removed',
      }),
    ];
    const savePinRes = await mcp1.renderScad({ action: 'save_pins', modelKey, pins });
    assert.equal(savePinRes.isError, false);
    assert.equal(savePinRes.structuredContent.savedCount, 2);

    const snapRes = await mcp1.renderScad({
      action: 'save_snapshot',
      displayName: 'enclosure.scad',
      iterationLabel: 'v8-v9',
      pngBase64: makeValidPngBase64(800, 600),
    });
    assert.equal(snapRes.isError, false);
    assert.match(
      basename(requireString(snapRes.structuredContent.snapshotPath, 'snapshotPath must be present')),
      /v8-v9/i,
    );

    const ctxRes = await mcp1.renderScad({
      action: 'get_iteration_diff_context',
      modelKey,
      iterationIds: [iters[1].id, iters[7].id],
      targetIterationId: iters[11].id,
    });
    assert.equal(ctxRes.isError, false);
    const diffs = ctxRes.structuredContent.diffs as Array<{ unifiedDiff: string }>;
    assert.equal(diffs.length, 2);
    assert.match(diffs[0].unifiedDiff, /^@@ /m);
    assert.match(diffs[1].unifiedDiff, /^@@ /m);

    // (d) Full MCP server restart -> reload all 12 iterations + both pins
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const list2 = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(requireIterations(list2.structuredContent, 12, true).length, 12);
    const reloadedPins = list2.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(reloadedPins.length, 2);
    assert.equal(reloadedPins[0].iterationLabel, 'v2');
    assert.equal(reloadedPins[1].diffRole, 'removed');

    // (e) Re-authorize filePath in Process 2 to get active projectId, then restore v6 with drift guard
    const reAuth = await mcp2.previewOpenScad({ filePath });
    assert.equal(reAuth.isError, false);
    const projectId2 = requireProjectId(reAuth.structuredContent);

    const restoreV6 = await mcp2.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId: projectId2,
      iterationId: iters[5].id,
      expectedCurrentDepsSha256: iters[11].depsSha256,
    });
    assert.equal(restoreV6.isError, false, `restore v6 failed: ${restoreV6.text}`);
    assert.equal(restoreV6.structuredContent.restored, true);
    assert.equal(readFileSync(filePath, 'utf8'), v6Src);

    // (f) CLI mode standalone HTML export capped strictly at <= 10 iterations
    const mcpCli = await sandbox.restartServer(mcp2, { hostMode: 'cli' });
    const cliRes = await mcpCli.previewOpenScad({ filePath });
    assert.equal(cliRes.isError, false);
    const htmlPath = requireString(cliRes.structuredContent.previewHtmlPath, 'previewHtmlPath must be present');
    assert.ok(existsSync(htmlPath));
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(htmlPath);
    const embedded = extractStandaloneTimeline(parsed.payload);
    assert.equal(
      embedded.length,
      STANDALONE_MAX_ITERATIONS,
      `standalone HTML must cap 12+ iteration timeline at exactly ${STANDALONE_MAX_ITERATIONS}, got ${embedded.length}`,
    );
  });

  test('T4-S2: 2D Laser-Cut Mounting Bracket (6-Iteration 2D SVG Diff + Restart + CLI HTML)', async (t) => {
    const sandbox = createE2eSandbox('t4-s2-');
    t.after(async () => {
      await sandbox.dispose();
    });

    const steps2d = [
      'square([50, 30]);\n',
      'union() { square([50, 30]); translate([50, 5]) square([14, 20]); }\n',
      'difference() { union() { square([50, 30]); translate([50, 5]) square([14, 20]); } translate([10, 15]) circle(r=3, $fn=16); translate([57, 15]) circle(r=3, $fn=16); }\n',
      'difference() { union() { square([50, 30]); translate([50, 5]) square([14, 20]); } translate([10, 15]) circle(r=3, $fn=16); translate([57, 15]) circle(r=3, $fn=16); translate([20, 10]) square([18, 10]); }\n',
      'difference() { union() { square([50, 30]); translate([50, 8]) square([10, 14]); } translate([10, 15]) circle(r=3, $fn=16); translate([55, 15]) circle(r=2.5, $fn=16); translate([20, 10]) square([18, 10]); }\n',
      'difference() { union() { square([50, 30]); translate([50, 8]) square([10, 14]); translate([15, 30]) square([20, 6]); } translate([10, 15]) circle(r=3, $fn=16); translate([55, 15]) circle(r=2.5, $fn=16); translate([20, 10]) square([18, 10]); translate([-1, 12]) square([5, 6]); }\n',
    ];

    const filePath = sandbox.writeScadFile('bracket_2d.scad', steps2d[0]);
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    let modelKey = '';
    for (const src of steps2d) {
      sandbox.writeScadFile('bracket_2d.scad', src);
      const res = await mcp1.previewOpenScad({ filePath });
      assert.equal(res.isError, false);
      assert.equal(res.structuredContent.mode, '2d');
      modelKey = requireModelKey(res.structuredContent);
    }

    const list1 = await mcp1.renderScad({ action: 'list_iterations', modelKey });
    const iters = requireIterations(list1.structuredContent, 6, true);
    assert.equal(iters.length, 6);
    assert.ok(iters.every((it) => it.mode === '2d'));

    for (const [fromIdx, toIdx] of [
      [0, 3],
      [1, 5],
    ] as const) {
      const diff = await mcp1.renderScad({
        action: 'diff_iterations',
        modelKey,
        fromIterationId: iters[fromIdx].id,
        toIterationId: iters[toIdx].id,
        mode: 'csg3',
      });
      assert.equal(diff.isError, false);
      assert.equal(diff.structuredContent.mode, '2d');
      for (const role of ['unchanged', 'added', 'removed'] as const) {
        const ch = await mcp1.resolveDiffChannelPayload(diff.structuredContent, role);
        assert.ok(ch.text && inspectSvgDocument(ch.text).hasGeometry, `v${fromIdx + 1}->v${toIdx + 1} '${role}' SVG missing`);
      }
    }

    // Restart server & re-verify 2D persistence + diff + CLI standalone HTML
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'cli' });
    const list2 = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(requireIterations(list2.structuredContent, 6, true).length, 6);

    const cliRes = await mcp2.previewOpenScad({ filePath });
    assert.equal(cliRes.isError, false);
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(
      requireString(cliRes.structuredContent.previewHtmlPath, 'previewHtmlPath must be present'),
    );
    const embedded = extractStandaloneTimeline(parsed.payload);
    assert.equal(embedded.length, 6);
  });

  test('T4-S3: Multi-File include/use Project + Git HEAD Workflow + Evicted v1 Bundle Re-Render', async (t) => {
    const sandbox = createE2eSandbox('t4-s3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('multi-file-cad');

    repo.writeFile('common/params.scad', 'plate_w = 30;\nflange_h = 6;\n');
    repo.writeFile(
      'modules/flange.scad',
      'module flange_plate(w, h) { cube([w, 20, h]); }\n',
    );
    const assemblyPath = repo.writeFile(
      'assembly.scad',
      'include <common/params.scad>\nuse <modules/flange.scad>\nflange_plate(plate_w, flange_h);\n',
    );
    repo.commitAll('Initial multi-file HEAD');

    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    // v1: edit common/params.scad (34 x 20 x 10 = 6800 mm3)
    repo.writeFile('common/params.scad', 'plate_w = 34;\nflange_h = 10;\n');
    const r1 = await mcp1.previewOpenScad({ filePath: assemblyPath });
    assert.equal(r1.isError, false);
    assert.equal(getHasGitHead(r1.structuredContent), true);
    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);

    // v2: edit assembly.scad (add center bore hole)
    repo.writeFile(
      'assembly.scad',
      [
        'include <common/params.scad>',
        'use <modules/flange.scad>',
        'difference() {',
        '  flange_plate(plate_w, flange_h);',
        '  translate([15, 10, -1]) cylinder(r=4, h=flange_h + 2, $fn=16);',
        '}',
        '',
      ].join('\n'),
    );
    assert.equal((await mcp1.previewOpenScad({ filePath: assemblyPath })).isError, false);

    // v3: edit assembly.scad (add side boss)
    repo.writeFile(
      'assembly.scad',
      [
        'include <common/params.scad>',
        'use <modules/flange.scad>',
        'difference() {',
        '  union() {',
        '    flange_plate(plate_w, flange_h);',
        '    translate([0, 0, flange_h]) cube([8, 8, 6]);',
        '  }',
        '  translate([15, 10, -1]) cylinder(r=4, h=flange_h + 2, $fn=16);',
        '}',
        '',
      ].join('\n'),
    );
    assert.equal((await mcp1.previewOpenScad({ filePath: assemblyPath })).isError, false);

    // v4: syntax error in included common/params.scad (aborts compilation; OpenSCAD soft-ignores use<> errors if other geometry remains)
    repo.writeFile('common/params.scad', 'plate_w = 34;\nflange_h = [10\n');
    assert.equal((await mcp1.previewOpenScad({ filePath: assemblyPath })).isError, true);

    // v5: fix common/params.scad + increase flange height in modules/flange.scad
    repo.writeFile('common/params.scad', 'plate_w = 34;\nflange_h = 10;\n');
    repo.writeFile('modules/flange.scad', 'module flange_plate(w, h) { cube([w, 20, h + 2]); }\n');
    const r5 = await mcp1.previewOpenScad({ filePath: assemblyPath });
    assert.equal(r5.isError, false);

    const list = await mcp1.renderScad({ action: 'list_iterations', modelKey });
    const iters = requireIterations(list.structuredContent, 5, true);
    const localIters = iters.filter((it) => it.trigger !== 'git_head');
    assert.equal(localIters.length, 5);
    assert.equal(localIters[3].status, 'error');

    const headId = findGitHeadIterationId(iters);
    const iterHeadDiff = await mcp1.renderScad({
      action: 'diff_iterations',
      modelKey,
      projectId,
      fromIterationId: headId,
      toIterationId: localIters[4].id,
      mode: 'csg3',
    });
    const toolHeadDiff = await mcp1.diffOpenScad({ filePath: assemblyPath });
    assert.equal(iterHeadDiff.isError, false);
    assert.equal(toolHeadDiff.isError, false);
    assert.equal(getComputationMode(iterHeadDiff.structuredContent), 'csg3');
    assert.equal(getComputationMode(toolHeadDiff.structuredContent), 'csg3');

    // Evict cached mesh artifacts + restart server -> get_iteration(v1) MUST re-render archived v1 params (34x20x10)
    const evicted = sandbox.evictCachedMeshArtifacts();
    assert.ok(evicted >= 1);
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });

    const getV1 = await mcp2.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: localIters[0].id,
    });
    assert.equal(getV1.isError, false, `evicted v1 multi-file re-render failed: ${getV1.text}`);
    const v1Off = inspectOffMesh(await mcp2.resolveTextPayload(getV1.structuredContent));
    const v1Bounds = requireDefined(v1Off.bounds, 'archived v1 OFF must have bounds');
    assertApprox(v1Bounds.size[0], 34, 0.2, 'archived v1 plate_w');
    assertApprox(v1Bounds.size[2], 10, 0.2, 'archived v1 flange_h');
    assertApprox(v1Off.volumeMm3, 6800, 20, 'archived v1 volume');

    // Verify ZERO untracked plugin/iteration artifacts inside user Git repo
    const untracked = repo
      .statusPorcelain()
      .split('\n')
      .filter((line) => line.startsWith('??'));
    assert.deepEqual(untracked, [], `Git repo polluted with untracked files: ${untracked.join(', ')}`);
  });

  test('T4-S4: Non-Manifold Open Polyhedron Recovery & Hybrid Fallback Session', async (t) => {
    const sandbox = createE2eSandbox('t4-s4-');
    t.after(async () => {
      await sandbox.dispose();
    });

    const v1Closed = 'cube([10, 10, 10]);\n';
    const v2Open = OPEN_NON_MANIFOLD;
    const v3RepairedBoss = [
      'union() {',
      '  polyhedron(',
      '    points=[[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]],',
      '    faces=[[0,1,2,3],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0],[4,7,6,5]]',
      '  );',
      '  translate([2, 2, 10]) cube([6, 6, 4]);',
      '}',
      '',
    ].join('\n');

    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    await mcp.previewOpenScad({ code: v1Closed, displayName: 'poly_part.scad' });
    await mcp.previewOpenScad({ code: v2Open, displayName: 'poly_part.scad' });
    const r3 = await mcp.previewOpenScad({ code: v3RepairedBoss, displayName: 'poly_part.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iters = requireIterations(r3.structuredContent, 3);
    assert.equal(iters.length, 3);

    const d12 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters[0].id,
      toIterationId: iters[1].id,
      mode: 'csg3',
    });
    const d23 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters[1].id,
      toIterationId: iters[2].id,
      mode: 'csg3',
    });
    const d13 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iters[0].id,
      toIterationId: iters[2].id,
      mode: 'csg3',
    });

    assert.equal(d12.isError, false);
    assert.equal(getComputationMode(d12.structuredContent), 'overlay');
    assert.match(getFallbackReason(d12.structuredContent) ?? '', /non.?manifold|manifold/i);

    assert.equal(d23.isError, false);
    assert.equal(getComputationMode(d23.structuredContent), 'overlay');
    assert.match(getFallbackReason(d23.structuredContent) ?? '', /non.?manifold|manifold/i);

    assert.equal(d13.isError, false);
    assert.equal(getComputationMode(d13.structuredContent), 'csg3');
    const s13 = getDiffStats(d13.structuredContent);
    assertApprox(s13.unchangedVolumeMm3, 1000, 15, 'repaired polyhedron unchanged');
    assertApprox(s13.addedVolumeMm3, 144, 10, 'repaired polyhedron added boss');
    assert.equal(s13.removedTriangles, 0);
  });

  test('T4-S5: Concurrent Dual-Model Assembly (box.scad & lid.scad) + Inline Scratchpad Isolation', async (t) => {
    const sandbox = createE2eSandbox('t4-s5-');
    t.after(async () => {
      await sandbox.dispose();
    });

    const boxPath = sandbox.writeScadFile('box.scad', 'cube([40, 30, 15]);\n');
    const lidPath = sandbox.writeScadFile('lid.scad', 'cube([40, 30, 4]);\n');
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    // Interleaved edits across box, lid, and unnamed inline scratchpad
    const b1 = await mcp1.previewOpenScad({ filePath: boxPath });
    const l1 = await mcp1.previewOpenScad({ filePath: lidPath });
    const s1 = await mcp1.previewOpenScad({ code: 'cube([5, 5, 5]);\n' });

    sandbox.writeScadFile('box.scad', 'cube([42, 30, 15]);\n');
    await mcp1.previewOpenScad({ filePath: boxPath });
    sandbox.writeScadFile('lid.scad', 'cube([42, 30, 5]);\n');
    await mcp1.previewOpenScad({ filePath: lidPath });
    const s2 = await mcp1.previewOpenScad({ code: 'cube([8, 8, 8]);\n' });

    sandbox.writeScadFile('box.scad', 'cube([44, 32, 16]);\n');
    await mcp1.previewOpenScad({ filePath: boxPath });
    sandbox.writeScadFile('lid.scad', 'cube([44, 32, 6]);\n');
    const l3 = await mcp1.previewOpenScad({ filePath: lidPath });
    sandbox.writeScadFile('box.scad', 'cube([46, 32, 18]);\n');
    const b4 = await mcp1.previewOpenScad({ filePath: boxPath });

    const boxKey = requireModelKey(b4.structuredContent);
    const lidKey = requireModelKey(l3.structuredContent);
    const scratchKey = requireModelKey(s2.structuredContent);
    assert.equal(new Set([boxKey, lidKey, scratchKey]).size, 3);
    assert.equal(requireModelKey(b1.structuredContent), boxKey);
    assert.equal(requireModelKey(l1.structuredContent), lidKey);
    assert.equal(requireModelKey(s1.structuredContent), scratchKey);

    await mcp1.renderScad({
      action: 'save_pins',
      modelKey: boxKey,
      pins: [
        makeSpatialPin({ number: 1, note: 'Box corner radius', iterationLabel: 'v1' }),
        makeSpatialPin({ number: 2, note: 'Box mount flange', iterationLabel: 'v4' }),
      ],
    });
    await mcp1.renderScad({
      action: 'save_pins',
      modelKey: lidKey,
      pins: [makeSpatialPin({ number: 1, note: 'Lid snap lip', iterationLabel: 'v3' })],
    });

    // Clear ONLY unnamed scratchpad
    const clr = await mcp1.renderScad({ action: 'clear_iterations', modelKey: scratchKey });
    assert.equal(clr.isError, false);
    assert.equal(clr.structuredContent.cleared, true);

    // Restart server & assert strict isolation across all 3 models
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const listBox = await mcp2.renderScad({ action: 'list_iterations', modelKey: boxKey });
    const listLid = await mcp2.renderScad({ action: 'list_iterations', modelKey: lidKey });
    const listScratch = await mcp2.renderScad({ action: 'list_iterations', modelKey: scratchKey });

    assert.equal(requireIterations(listBox.structuredContent, 4, true).length, 4);
    assert.equal(requireIterations(listLid.structuredContent, 3, true).length, 3);
    assert.deepEqual(listScratch.structuredContent.iterations, []);

    const boxPins = listBox.structuredContent.persistedPins as SpatialPinPayload[];
    const lidPins = listLid.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(boxPins.length, 2);
    assert.equal(boxPins[0].note, 'Box corner radius');
    assert.equal(lidPins.length, 1);
    assert.equal(lidPins[0].note, 'Lid snap lip');
  });

  test('T4-S6: 55-Iteration Parametric Design Sweep (FIFO-50 + Pins + Restart + <=10 Standalone Export)', async (t) => {
    const sandbox = createE2eSandbox('t4-s6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    let modelKey = '';
    const recordedIds = new Map<number, string>();

    for (let i = 1; i <= 55; i++) {
      const res = await mcp1.previewOpenScad({ code: fastIter(i), displayName: 'sweep55.scad' });
      assert.equal(res.isError, false, `sweep iteration ${i} failed: ${res.text}`);
      modelKey = requireModelKey(res.structuredContent);
      recordedIds.set(
        i,
        requireString(getActiveIterationId(res.structuredContent), `activeIterationId missing at i=${i}`),
      );
    }

    const v1Id = requireDefined(recordedIds.get(1), 'missing v1 id');
    const v6Id = requireDefined(recordedIds.get(6), 'missing v6 id');
    const v20Id = requireDefined(recordedIds.get(20), 'missing v20 id');
    const v50Id = requireDefined(recordedIds.get(50), 'missing v50 id');
    const v55Id = requireDefined(recordedIds.get(55), 'missing v55 id');

    // Pin v20 and v50
    const pinRes = await mcp1.renderScad({
      action: 'save_pins',
      modelKey,
      pins: [
        makeSpatialPin({
          number: 1,
          note: 'Reference width from v20',
          iterationId: v20Id,
          iterationLabel: 'v20',
        }),
        makeSpatialPin({
          number: 2,
          note: 'Check overhang at v50',
          iterationId: v50Id,
          iterationLabel: 'v50',
        }),
      ],
    });
    assert.equal(pinRes.isError, false);
    assert.equal(pinRes.structuredContent.savedCount, 2);

    const list1 = await mcp1.renderScad({ action: 'list_iterations', modelKey });
    const iters1 = requireIterations(list1.structuredContent, MAX_ITERATIONS_PER_MODEL, true);
    assert.equal(iters1.length, MAX_ITERATIONS_PER_MODEL);
    assert.equal(iters1[0].label, 'v6');
    assert.equal(iters1[49].label, 'v55');

    // v1..v5 evicted
    const evicted = await mcp1.renderScad({ action: 'get_iteration', modelKey, iterationId: v1Id });
    assert.ok(evicted.isError || evicted.structuredContent.ok === false);

    // 3-way CSG diff v6 (16x10x10 = 1600 mm3) -> v55 (65x10x10 = 6500 mm3)
    const diff655 = await mcp1.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: v6Id,
      toIterationId: v55Id,
      mode: 'csg3',
    });
    assert.equal(diff655.isError, false);
    assert.equal(getComputationMode(diff655.structuredContent), 'csg3');
    const s655 = getDiffStats(diff655.structuredContent);
    assertApprox(s655.unchangedVolumeMm3, 1600, 15, 'v6->v55 unchanged');
    assertApprox(s655.addedVolumeMm3, 4900, 20, 'v6->v55 added');
    assert.equal(s655.removedTriangles, 0);

    // Full server restart in CLI mode: preserves v6..v55 + both pins, and standalone HTML caps at <= 10
    const mcpCli = await sandbox.restartServer(mcp1, { hostMode: 'cli' });
    const list2 = await mcpCli.renderScad({ action: 'list_iterations', modelKey });
    const iters2 = requireIterations(list2.structuredContent, MAX_ITERATIONS_PER_MODEL, true);
    assert.equal(iters2.length, MAX_ITERATIONS_PER_MODEL);
    assert.equal(iters2[0].label, 'v6');
    assert.equal(iters2[49].label, 'v55');
    const pins2 = list2.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(pins2.length, 2);
    assert.equal(pins2[0].iterationLabel, 'v20');
    assert.equal(pins2[1].iterationLabel, 'v50');

    const cliExport = await mcpCli.previewOpenScad({ code: fastIter(55), displayName: 'sweep55.scad' });
    assert.equal(cliExport.isError, false);
    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(
      requireString(cliExport.structuredContent.previewHtmlPath, 'previewHtmlPath must be present'),
    );
    const embedded = extractStandaloneTimeline(parsed.payload);
    assert.ok(
      embedded.length <= STANDALONE_MAX_ITERATIONS,
      `standalone CLI HTML must cap 50-iter timeline at <= ${STANDALONE_MAX_ITERATIONS}, got ${embedded.length}`,
    );
    assert.equal(embedded.length, STANDALONE_MAX_ITERATIONS);
  });
});
