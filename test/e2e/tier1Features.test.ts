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
  EXPECTED_CONSOLIDATED_ACTIONS,
  extractBalancedMethodBody,
  extractElementMarkupById,
  extractStandaloneTimeline,
  findGitHeadIterationId,
  getActiveIterationId,
  getComputationMode,
  getDiffStats,
  getHasGitHead,
  hasXRayPinOcclusionBypass,
  inspectOffMesh,
  inspectSvgDocument,
  inspectViewerHtml,
  LAUNCHER_SH_PATH,
  makeSpatialPin,
  makeValidPngBase64,
  MAX_INLINE_MESH_BYTES,
  MCP_SERVER_PATH,
  paramBox,
  parseStandalonePreviewHtml,
  readBuiltViewerHtml,
  REQUIRED_THEME_TOKENS,
  requireDefined,
  requireIterations,
  requireModelKey,
  requireProjectId,
  requireString,
  SKILL_MD_PATH,
  SYNTAX_ERR,
  VIEWER_HTML_MAX_BYTES,
  VIEWER_HTML_PATH,
  WASM_WORKER_PATH,
} from './e2eHarness.ts';
import type { SpatialPinPayload } from './e2eHarness.ts';

// ---------------------------------------------------------------------------
// Area 1A — Iteration Recording Triggers & Exclusions (T1-R1..T1-R6)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1A: Iteration Recording Triggers & Exclusions', () => {
  test('T1-R1: LLM preview_openscad records v1..v3 sequentially with metadata under 750 KiB', async (t) => {
    const sandbox = createE2eSandbox('t1-r1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'seq_box.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'seq_box.scad' });
    const r3 = await mcp.previewOpenScad({ code: CAVITY_HOLLOW, displayName: 'seq_box.scad' });

    for (const r of [r1, r2, r3]) {
      assert.equal(r.isError, false, `preview_openscad failed: ${r.text}`);
      assert.equal(r.structuredContent.ok, true);
      assert.ok(
        Buffer.byteLength(JSON.stringify(r.structuredContent), 'utf8') < MAX_INLINE_MESH_BYTES,
        'inline structuredContent must stay under 750 KiB',
      );
    }

    const modelKey = requireModelKey(r1.structuredContent);
    assert.equal(requireModelKey(r2.structuredContent), modelKey);
    assert.equal(requireModelKey(r3.structuredContent), modelKey);

    const iterations = requireIterations(r3.structuredContent, 3);
    assert.equal(iterations.length, 3, 'expected 3 recorded iterations');
    assert.deepEqual(
      iterations.map((it) => it.label),
      ['v1', 'v2', 'v3'],
    );
    for (let i = 0; i < iterations.length; i++) {
      const it = iterations[i];
      assert.equal(it.trigger, 'llm');
      assert.equal(it.status, 'ok');
      assert.equal(it.hasCachedMesh, true);
      assert.equal(typeof it.depsSha256, 'string');
      assert.ok(it.depsSha256.length >= 32);
      if (i > 0) {
        assert.ok(it.index > iterations[i - 1].index, 'iteration index must be strictly increasing');
        assert.ok(it.timestamp >= iterations[i - 1].timestamp, 'iteration timestamp must be monotonic');
      }
    }
    assert.equal(getActiveIterationId(r3.structuredContent), iterations[2].id);
  });

  test('T1-R2: Consecutive identical depsSha256 deduplicates while A -> B -> A records 3', async (t) => {
    const sandbox = createE2eSandbox('t1-r2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const rA1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'dedup_box.scad' });
    const rA2 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'dedup_box.scad' });

    assert.equal(rA1.isError, false);
    assert.equal(rA2.isError, false);
    assert.equal(rA2.structuredContent.cacheHit, true, 'repeat render should hit LRU cache');
    assert.equal(rA2.structuredContent.depsSha256, rA1.structuredContent.depsSha256);

    const modelKey = requireModelKey(rA1.structuredContent);
    const listAfterDup = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listAfterDup.isError, false);
    const itersAfterDup = requireIterations(listAfterDup.structuredContent, 1, true);
    assert.equal(itersAfterDup.length, 1, 'consecutive identical depsSha256 must not create duplicate v2');

    // Now render B then back to A -> must record v2 and v3 (A -> B -> A = 3 iterations)
    const rB = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'dedup_box.scad' });
    const rA3 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'dedup_box.scad' });
    assert.equal(rB.isError, false);
    assert.equal(rA3.isError, false);

    const listFinal = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listFinal.isError, false);
    const itersFinal = requireIterations(listFinal.structuredContent, 3, true);
    assert.equal(itersFinal.length, 3, 'A -> B -> A must record 3 distinct timeline ticks');
    assert.equal(itersFinal[0].depsSha256, itersFinal[2].depsSha256);
    assert.notEqual(itersFinal[0].depsSha256, itersFinal[1].depsSha256);
  });

  test('T1-R3: Manual Render click (recordTrigger: manual) records iteration with trigger manual', async (t) => {
    const sandbox = createE2eSandbox('t1-r3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'manual_part.scad' });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);

    const rManual = await mcp.renderScad({
      action: 'render',
      code: BOX_BOSS_HOLE,
      displayName: 'manual_part.scad',
      modelKey,
      recordTrigger: 'manual',
    });
    assert.equal(rManual.isError, false, `manual render failed: ${rManual.text}`);
    assert.equal(rManual.structuredContent.ok, true);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 2, true);
    assert.equal(iterations.length, 2);
    assert.equal(iterations[0].trigger, 'llm');
    assert.equal(iterations[1].trigger, 'manual');
  });

  test('T1-R4: Customizer Save to file (recordTrigger: customizer_save) records trigger customizer_save', async (t) => {
    const sandbox = createE2eSandbox('t1-r4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('customizer_part.scad', paramBox(20, 10));
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);

    // Simulate Customizer writing updated parameters to disk, then re-rendering with customizer_save trigger
    sandbox.writeScadFile('customizer_part.scad', paramBox(36, 18));
    const rSave = await mcp.renderScad({
      action: 'render',
      projectId,
      modelKey,
      recordTrigger: 'customizer_save',
    });
    assert.equal(rSave.isError, false, `customizer_save render failed: ${rSave.text}`);
    assert.equal(rSave.structuredContent.ok, true);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 2, true);
    assert.equal(iterations.length, 2);
    assert.equal(iterations[0].trigger, 'llm');
    assert.equal(iterations[1].trigger, 'customizer_save');
  });

  test('T1-R5: Failed/syntax-error render records non-diffable error marker inspectable via get_iteration', async (t) => {
    const sandbox = createE2eSandbox('t1-r5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'syntax_err.scad' });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);

    const rErr = await mcp.previewOpenScad({ code: SYNTAX_ERR, displayName: 'syntax_err.scad' });
    assert.equal(rErr.isError, true, 'syntax error preview must report isError: true');
    assert.equal(rErr.structuredContent.ok, false);

    // If error preview_openscad includes live timeline metadata, verify it reflects the error tick
    const errTimelineRaw =
      rErr.structuredContent.iterations ??
      (rErr.structuredContent.timeline as Record<string, unknown> | undefined)?.iterations;
    if (Array.isArray(errTimelineRaw)) {
      assert.ok(
        (errTimelineRaw as Array<{ status?: unknown }>).some((it) => it.status === 'error'),
        'error preview_openscad timeline metadata must include the recorded error tick',
      );
    }

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 2, true);
    assert.equal(iterations.length, 2, 'error render must be recorded as a timeline tick');
    assert.equal(iterations[0].status, 'ok');
    assert.equal(iterations[1].status, 'error');
    const errSummary = requireString(iterations[1].errorSummary, 'error tick must include errorSummary');
    assert.ok(errSummary.trim().length > 0);

    const inspectErr = await mcp.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: iterations[1].id,
    });
    const errSc = inspectErr.structuredContent;
    assert.equal(errSc.status, 'error');
    assert.equal(errSc.sourceCode, SYNTAX_ERR);
    assert.ok(Array.isArray(errSc.logs) && (errSc.logs as unknown[]).length > 0);
    assert.equal(typeof errSc.errorSummary, 'string');
    assert.ok(!errSc.dataText && errSc.deferredMeshId === undefined, 'error tick must not carry mesh data');
  });

  test('T1-R6: Excludes view_scad_file & live slider drags; tools/list exposes exactly 6 tools (4 model-facing + 2 app-only) with consolidated actions', async (t) => {
    const sandbox = createE2eSandbox('t1-r6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    // Check tools/list invariant: strictly 6 tools (4 model-facing + 2 app-only), all viewer actions under render_scad
    const tools = await mcp.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'diff_openscad',
        'export_openscad',
        'list_openscad_libraries',
        'preview_openscad',
        'render_scad',
        'view_scad_file',
      ],
      'must not proliferate new visibility: [app] tools',
    );
    const renderScadTool = requireDefined(
      tools.find((tool) => tool.name === 'render_scad'),
      'render_scad tool must exist',
    );
    const actionEnum = (
      renderScadTool.inputSchema as { properties?: Record<string, { enum?: unknown }> } | undefined
    )?.properties?.action?.enum;
    if (!Array.isArray(actionEnum)) {
      assert.fail('render_scad.inputSchema.properties.action.enum must be defined');
    }
    for (const action of EXPECTED_CONSOLIDATED_ACTIONS) {
      assert.ok(
        actionEnum.includes(action),
        `render_scad action enum missing '${action}' (got ${actionEnum.map(String).join(', ')})`,
      );
    }

    // 1. view_scad_file open + plain render_scad without recordTrigger -> must NOT record
    const viewRes = await mcp.viewScadFile({
      file: { name: 'opened_only.scad', resourceUri: 'antigravity-file://opened_only.scad' },
    });
    assert.equal(viewRes.isError, false);
    const plainRender = await mcp.renderScad({
      action: 'render',
      code: BOX_BASE,
      displayName: 'opened_only.scad',
    });
    assert.equal(plainRender.isError, false);
    assert.equal(
      sandbox.listFilesRecursive(sandbox.iterationsDir).length,
      0,
      'view_scad_file and un-triggered render_scad must not write iteration records',
    );

    // 2. Tracked model + live Customizer slider drag (no recordTrigger) -> must stay at 1 iteration
    const r1 = await mcp.previewOpenScad({ code: paramBox(20, 10), displayName: 'slider_drag.scad' });
    assert.equal(r1.isError, false);
    const modelKey = requireModelKey(r1.structuredContent);

    const dragRes = await mcp.renderScad({
      action: 'render',
      code: paramBox(20, 10),
      displayName: 'slider_drag.scad',
      modelKey,
      overrides: { width: 32, height: 14 },
    });
    assert.equal(dragRes.isError, false);

    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    const iterations = requireIterations(list.structuredContent, 1, true);
    assert.equal(iterations.length, 1, 'live slider drag without recordTrigger must not record an iteration');
  });
});

// ---------------------------------------------------------------------------
// Area 1B — Model Scoping, Git HEAD, Persistence & Restore (T1-P1..T1-P6)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1B: Model Scoping, Git HEAD, Persistence & Restore', () => {
  test('T1-P1: Per-model scoping isolates distinct filePath and displayName timelines', async (t) => {
    const sandbox = createE2eSandbox('t1-p1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const fileA = sandbox.writeScadFile('fileA.scad', BOX_BASE);
    const fileB = sandbox.writeScadFile('fileB.scad', CAVITY_SOLID);
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const rFileA1 = await mcp.previewOpenScad({ filePath: fileA });
    sandbox.writeScadFile('fileA.scad', BOX_BOSS_HOLE);
    const rFileA2 = await mcp.previewOpenScad({ filePath: fileA });
    const rFileB = await mcp.previewOpenScad({ filePath: fileB });
    const rInlineA = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'alpha.scad' });
    const rInlineB = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'beta.scad' });

    const keys = [
      requireModelKey(rFileA1.structuredContent),
      requireModelKey(rFileB.structuredContent),
      requireModelKey(rInlineA.structuredContent),
      requireModelKey(rInlineB.structuredContent),
    ];
    assert.equal(new Set(keys).size, 4, 'all 4 distinct models must receive unique modelKeys');
    assert.equal(requireModelKey(rFileA2.structuredContent), keys[0]);

    const listA = await mcp.renderScad({ action: 'list_iterations', modelKey: keys[0] });
    const listB = await mcp.renderScad({ action: 'list_iterations', modelKey: keys[1] });
    const listAlpha = await mcp.renderScad({ action: 'list_iterations', modelKey: keys[2] });
    const listBeta = await mcp.renderScad({ action: 'list_iterations', modelKey: keys[3] });

    assert.equal(requireIterations(listA.structuredContent, 2, true).length, 2);
    assert.equal(requireIterations(listB.structuredContent, 1, true).length, 1);
    assert.equal(requireIterations(listAlpha.structuredContent, 1, true).length, 1);
    assert.equal(requireIterations(listBeta.structuredContent, 1, true).length, 1);
  });

  test('T1-P2: clear_iterations wipes unnamed/inline timeline cleanly and persists across restart', async (t) => {
    const sandbox = createE2eSandbox('t1-p2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: 'cube([10,10,10]);\n' });
    const r2 = await mcp.previewOpenScad({ code: 'cube([12,10,10]);\n' });
    const r3 = await mcp.previewOpenScad({ code: 'cube([14,10,10]);\n' });
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r3.isError, false);

    const modelKey = requireModelKey(r3.structuredContent);
    assert.equal(requireIterations(r3.structuredContent, 3).length, 3);

    const cleared = await mcp.renderScad({ action: 'clear_iterations', modelKey });
    assert.equal(cleared.isError, false, `clear_iterations failed: ${cleared.text}`);
    assert.equal(cleared.structuredContent.ok, true);
    assert.equal(cleared.structuredContent.cleared, true);

    const listAfter = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listAfter.isError, false);
    assert.deepEqual(listAfter.structuredContent.iterations, []);

    const mcp2 = await sandbox.restartServer(mcp, { hostMode: 'ui' });
    const listAfterRestart = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listAfterRestart.isError, false);
    assert.deepEqual(listAfterRestart.structuredContent.iterations, []);
  });

  test('T1-P3: Git-tracked file exposes hasGitHead and supports HEAD -> v1 3-way CSG diff', async (t) => {
    const sandbox = createE2eSandbox('t1-p3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('git-head');
    const filePath = repo.writeFile('part.scad', BOX_BASE);
    repo.commitAll('Initial BOX_BASE');
    repo.writeFile('part.scad', BOX_BOSS_HOLE);

    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    const r1 = await mcp.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    assert.equal(getHasGitHead(r1.structuredContent), true, 'Git-tracked file must advertise hasGitHead: true');

    const modelKey = requireModelKey(r1.structuredContent);
    const projectId = requireProjectId(r1.structuredContent);
    const list = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(list.isError, false);
    assert.equal(list.structuredContent.hasGitHead, true);

    const iterations = requireIterations(list.structuredContent, 1, true);
    const headId = findGitHeadIterationId(iterations);
    const latest = requireDefined(
      iterations.filter((it) => it.trigger !== 'git_head').at(-1),
      'must have recorded local iteration',
    );

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      projectId,
      fromIterationId: headId,
      toIterationId: latest.id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `HEAD -> v1 diff failed: ${diffRes.text}`);
    assert.equal(diffRes.structuredContent.ok, true);
    assert.equal(getComputationMode(diffRes.structuredContent), 'csg3');

    const stats = getDiffStats(diffRes.structuredContent);
    assertApprox(stats.unchangedVolumeMm3, 3840, 20, 'HEAD->v1 unchanged volume');
    assertApprox(stats.addedVolumeMm3, 384, 10, 'HEAD->v1 added volume');
    assertApprox(stats.removedVolumeMm3, 160, 10, 'HEAD->v1 removed volume');
    assertApprox(stats.netVolumeDeltaMm3, 224, 15, 'HEAD->v1 net volume delta');
  });

  test('T1-P4: Disk persistence under PLUGIN_DATA/iterations survives full MCP server restart outside user repo', async (t) => {
    const sandbox = createE2eSandbox('t1-p4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('persist-repo');
    const filePath = repo.writeFile('model.scad', BOX_BASE);
    repo.commitAll('Initial commit');

    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });
    const r1 = await mcp1.previewOpenScad({ filePath });
    repo.writeFile('model.scad', BOX_BOSS_HOLE);
    const r2 = await mcp1.previewOpenScad({ filePath });
    repo.writeFile('model.scad', CAVITY_HOLLOW);
    const r3 = await mcp1.previewOpenScad({ filePath });

    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r3.isError, false);

    const modelKey = requireModelKey(r3.structuredContent);
    assert.ok(existsSync(sandbox.iterationsDir), '${PLUGIN_DATA}/iterations must exist on disk');
    assert.ok(
      sandbox.listFilesRecursive(sandbox.iterationsDir).length > 0,
      'persisted iteration files must exist under PLUGIN_DATA/iterations',
    );

    // Ensure user Git repo has zero untracked plugin/iteration artifacts (only tracked modified model.scad)
    const porcelainLines = repo.statusPorcelain().split('\n').filter(Boolean);
    const untracked = porcelainLines.filter((line) => line.startsWith('??'));
    assert.deepEqual(untracked, [], `PLUGIN_DATA files must never pollute user Git repo: ${untracked.join(', ')}`);

    // Full server process kill + respawn reusing the same PLUGIN_DATA
    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const listRes = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listRes.isError, false, `list_iterations after restart failed: ${listRes.text}`);
    const iterations = requireIterations(listRes.structuredContent, 3, true);
    const localIters = iterations.filter((it) => it.trigger !== 'git_head');
    assert.equal(localIters.length, 3);
    assert.deepEqual(
      localIters.map((it) => it.label),
      ['v1', 'v2', 'v3'],
    );

    const getV1 = await mcp2.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: localIters[0].id,
    });
    assert.equal(getV1.isError, false, `get_iteration(v1) after restart failed: ${getV1.text}`);
    assert.equal(getV1.structuredContent.sourceCode, BOX_BASE);
    const offText = await mcp2.resolveTextPayload(getV1.structuredContent);
    const off = inspectOffMesh(offText);
    assert.equal(off.triangleCount, 12);
    assertApprox(off.volumeMm3, 4000, 10, 'reloaded v1 OFF volume');
  });

  test('T1-P5: get_iteration retrieves historical v1 sourceCode, parameters, bounds and valid OFF mesh', async (t) => {
    const sandbox = createE2eSandbox('t1-p5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const srcV1 = paramBox(20, 10);
    const srcV2 = paramBox(40, 20);
    const r1 = await mcp.previewOpenScad({ code: srcV1, displayName: 'history_param.scad' });
    const r2 = await mcp.previewOpenScad({ code: srcV2, displayName: 'history_param.scad' });
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    assert.equal(iterations.length, 2);

    const getV1 = await mcp.renderScad({
      action: 'get_iteration',
      modelKey,
      iterationId: iterations[0].id,
    });
    assert.equal(getV1.isError, false);
    const sc = getV1.structuredContent;
    assert.equal(sc.sourceCode, srcV1);
    assert.ok(Array.isArray(sc.parameters) && (sc.parameters as unknown[]).length >= 2);
    const offText = await mcp.resolveTextPayload(sc);
    const off = inspectOffMesh(offText);
    const bounds = requireDefined(off.bounds, 'v1 OFF must have valid bounds');
    assertApprox(bounds.size[0], 20, 0.2, 'v1 width');
    assertApprox(bounds.size[1], 15, 0.2, 'v1 depth');
    assertApprox(bounds.size[2], 10, 0.2, 'v1 height');
    assertApprox(off.volumeMm3, 3000, 10, 'v1 volume');
  });

  test('T1-P6: restore_iteration writes historical v1 .scad back to disk when expectedCurrentDepsSha256 matches', async (t) => {
    const sandbox = createE2eSandbox('t1-p6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const filePath = sandbox.writeScadFile('restore_part.scad', BOX_BASE);
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ filePath });
    sandbox.writeScadFile('restore_part.scad', BOX_BOSS_HOLE);
    const r2 = await mcp.previewOpenScad({ filePath });
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);

    const modelKey = requireModelKey(r2.structuredContent);
    const projectId = requireProjectId(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);
    const v1 = iterations[0];
    const v2 = iterations[1];

    const restoreRes = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: v1.id,
      expectedCurrentDepsSha256: v2.depsSha256,
    });
    assert.equal(restoreRes.isError, false, `restore_iteration failed: ${restoreRes.text}`);
    assert.equal(restoreRes.structuredContent.ok, true);
    assert.equal(restoreRes.structuredContent.restored, true);
    assert.equal(readFileSync(filePath, 'utf8'), BOX_BASE, 'disk file must match v1 source verbatim');
  });

  test('T1-P7: restore_iteration checks out revision with ALL dependencies (parent-relative .scad) and non-blocking checkout UI', async (t) => {
    const sandbox = createE2eSandbox('t1-p7-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('checkout-deps');

    const dimsV1 = 'base_h = 10;\n';
    const dimsV2 = 'base_h = 26;\n';
    const entryV1 = 'include <../common/dims.scad>\ncube([16, 16, base_h]);\n';
    const entryV2 = 'include <../common/dims.scad>\ncube([24, 16, base_h]);\n';

    const dimsPath = repo.writeFile('common/dims.scad', dimsV1);
    const entryPath = repo.writeFile('parts/enclosure.scad', entryV1);
    repo.commitAll('Initial multi-file enclosure');

    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    const r1 = await mcp.previewOpenScad({ filePath: entryPath });
    assert.equal(r1.isError, false, `r1 failed: ${r1.text}`);

    repo.writeFile('common/dims.scad', dimsV2);
    repo.writeFile('parts/enclosure.scad', entryV2);
    const r2 = await mcp.previewOpenScad({ filePath: entryPath });
    assert.equal(r2.isError, false, `r2 failed: ${r2.text}`);

    const modelKey = requireModelKey(r2.structuredContent);
    const projectId = requireProjectId(r2.structuredContent);
    const allIterations = requireIterations(r2.structuredContent, 2);
    const recorded = allIterations.filter((it) => it.trigger !== 'git_head');
    assert.equal(recorded.length, 2, 'expected 2 recorded iterations (v1, v2)');
    const v1 = recorded[0];
    const v2 = recorded[1];

    const checkoutRes = await mcp.renderScad({
      action: 'restore_iteration',
      modelKey,
      projectId,
      iterationId: v1.id,
      expectedCurrentDepsSha256: v2.depsSha256,
    });
    assert.equal(checkoutRes.isError, false, `multi-file checkout failed: ${checkoutRes.text}`);
    assert.equal(checkoutRes.structuredContent.restored, true);
    assert.deepEqual(
      checkoutRes.structuredContent.restoredFiles,
      ['common/dims.scad', 'parts/enclosure.scad'],
      'checkout must report both entry file and parent-relative dependency'
    );
    assert.equal(readFileSync(entryPath, 'utf8'), entryV1, 'entry file must match v1 verbatim');
    assert.equal(readFileSync(dimsPath, 'utf8'), dimsV1, 'included dependency must be checked out to v1 verbatim');

    // Verify built viewer.html implements non-blocking checkout feedback (bundler & minify-safe contracts)
    const resources = await mcp.readResource('ui://openscad/viewer.html');
    const viewerHtml = String(resources[0]?.text ?? '');
    assert.ok(viewerHtml.includes('id="history-checkout-banner"'), 'viewer must include #history-checkout-banner');
    assert.ok(viewerHtml.includes('id="hud-checkout-pill"'), 'viewer must include non-blocking #hud-checkout-pill');
    assert.match(
      viewerHtml,
      /\.hud-checkout-pill[\s\S]{0,400}pointer-events:\s*none/,
      '#hud-checkout-pill must have pointer-events: none so viewport clicks pass through'
    );
    assert.ok(
      viewerHtml.includes('Checking out '),
      'viewer must show explicit checkout status text to the user'
    );
    assert.ok(
      viewerHtml.includes('and its dependencies'),
      'viewer must inform the user that revision dependencies are being checked out'
    );
    assert.ok(
      viewerHtml.includes('checking-out'),
      'viewer must style the restore button with an inline checking-out state'
    );
    assert.ok(
      !viewerHtml.includes('Restoring '),
      'viewer must not fall back to the legacy blocking "Restoring ..." full-screen spinner copy'
    );
  });
});

// ---------------------------------------------------------------------------
// Area 1C — 3-Way Manifold CSG Diff, Upgraded diff_openscad & 2D SVG (T1-D1..T1-D6)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1C: 3-Way Manifold CSG Diff, Upgraded diff_openscad & 2D SVG', () => {
  test('T1-D1: 3-way CSG diff isolates unchanged (3840), added (384) & removed (160) with compat fields', async (t) => {
    const sandbox = createE2eSandbox('t1-d1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'boss_hole.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'boss_hole.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `diff_iterations failed: ${diffRes.text}`);
    const sc = diffRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(getComputationMode(sc), 'csg3');

    const stats = getDiffStats(sc);
    assertApprox(stats.unchangedVolumeMm3, 3840, 20, 'stats unchangedVolumeMm3');
    assertApprox(stats.addedVolumeMm3, 384, 10, 'stats addedVolumeMm3');
    assertApprox(stats.removedVolumeMm3, 160, 10, 'stats removedVolumeMm3');
    assertApprox(stats.netVolumeDeltaMm3, 224, 15, 'stats netVolumeDeltaMm3');
    assert.equal(stats.unchangedTriangles, 32);
    assert.equal(stats.addedTriangles, 12);
    assert.equal(stats.removedTriangles, 12);

    // Independently parse each 3-way OFF channel using local parser
    const chUnchanged = await mcp.resolveDiffChannelPayload(sc, 'unchanged');
    const chAdded = await mcp.resolveDiffChannelPayload(sc, 'added');
    const chRemoved = await mcp.resolveDiffChannelPayload(sc, 'removed');
    const unchangedText = requireDefined(chUnchanged.text, 'unchanged OFF channel must be present');
    const addedText = requireDefined(chAdded.text, 'added OFF channel must be present');
    const removedText = requireDefined(chRemoved.text, 'removed OFF channel must be present');

    const parsedUnchanged = inspectOffMesh(unchangedText);
    const parsedAdded = inspectOffMesh(addedText);
    const parsedRemoved = inspectOffMesh(removedText);

    assert.equal(parsedUnchanged.triangleCount, 32);
    assert.equal(parsedAdded.triangleCount, 12);
    assert.equal(parsedRemoved.triangleCount, 12);
    assertApprox(parsedUnchanged.volumeMm3, 3840, 20, 'parsed unchanged OFF volume');
    assertApprox(parsedAdded.volumeMm3, 384, 10, 'parsed added OFF volume');
    assertApprox(parsedRemoved.volumeMm3, 160, 10, 'parsed removed OFF volume');

    // Backward-compatible full current/head meshes must also be resolvable
    const curOff = inspectOffMesh(await mcp.resolveTextPayload(sc, 'dataText', 'deferredMeshId'));
    const headOff = inspectOffMesh(await mcp.resolveTextPayload(sc, 'headDataText', 'deferredHeadMeshId'));
    assertApprox(headOff.volumeMm3, 4000, 10, 'headDataText volume (BOX_BASE)');
    assertApprox(curOff.volumeMm3, 4224, 20, 'dataText volume (BOX_BOSS_HOLE)');
    assert.ok(r1.structuredContent.ok);
  });

  test('T1-D2: Separate 3-pass CSG preserves enclosed internal cavity (removed = 1000 mm3, 12 tris)', async (t) => {
    const sandbox = createE2eSandbox('t1-d2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: CAVITY_SOLID, displayName: 'cavity.scad' });
    const r2 = await mcp.previewOpenScad({ code: CAVITY_HOLLOW, displayName: 'cavity.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `cavity diff failed: ${diffRes.text}`);
    const sc = diffRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(getComputationMode(sc), 'csg3');

    const stats = getDiffStats(sc);
    assertApprox(stats.unchangedVolumeMm3, 7000, 25, 'cavity unchanged volume');
    assert.equal(stats.unchangedTriangles, 24);
    assert.equal(stats.addedTriangles, 0, 'empty added boolean (rc=1) must yield 0 triangles');
    assert.equal(stats.removedTriangles, 12, 'enclosed cavity must yield 12 removed triangles');
    assertApprox(stats.removedVolumeMm3, 1000, 15, 'enclosed cavity removed volume');
    assertApprox(stats.netVolumeDeltaMm3, -1000, 15, 'cavity net volume delta');

    const chRemoved = await mcp.resolveDiffChannelPayload(sc, 'removed');
    const removedText = requireDefined(chRemoved.text, 'removed internal cavity OFF mesh must be returned');
    const parsedRemoved = inspectOffMesh(removedText);
    assert.equal(parsedRemoved.triangleCount, 12);
    assertApprox(parsedRemoved.volumeMm3, 1000, 15, 'parsed internal cavity volume');
  });

  test('T1-D3: Progressive hybrid mode overlay vs csg3 with LRU cache hit on repeat csg3', async (t) => {
    const sandbox = createE2eSandbox('t1-d3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'hybrid.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'hybrid.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const overlayRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'overlay',
    });
    assert.equal(overlayRes.isError, false);
    assert.equal(overlayRes.structuredContent.ok, true);
    assert.equal(getComputationMode(overlayRes.structuredContent), 'overlay');
    const overlayCur = inspectOffMesh(
      await mcp.resolveTextPayload(overlayRes.structuredContent, 'dataText', 'deferredMeshId'),
    );
    const overlayHead = inspectOffMesh(
      await mcp.resolveTextPayload(overlayRes.structuredContent, 'headDataText', 'deferredHeadMeshId'),
    );
    assert.ok(overlayCur.triangleCount > 0);
    assert.ok(overlayHead.triangleCount > 0);

    const csg1 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(csg1.isError, false);
    assert.equal(getComputationMode(csg1.structuredContent), 'csg3');

    const csg2 = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(csg2.isError, false);
    assert.equal(getComputationMode(csg2.structuredContent), 'csg3');
    assert.equal(csg2.structuredContent.cacheHit, true, 'repeated identical csg3 diff must hit LRU cache');
  });

  test('T1-D4: Upgraded diff_openscad produces 3-way CSG for both Git HEAD and inline before/after', async (t) => {
    const sandbox = createE2eSandbox('t1-d4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const repo = sandbox.createGitRepo('diff-tool-repo');
    const filePath = repo.writeFile('bracket.scad', BOX_BASE);
    repo.commitAll('Base bracket');
    repo.writeFile('bracket.scad', BOX_BOSS_HOLE);

    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const gitDiff = await mcp.diffOpenScad({ filePath });
    const inlineDiff = await mcp.diffOpenScad({
      beforeCode: BOX_BASE,
      afterCode: BOX_BOSS_HOLE,
      displayName: 'inline_diff.scad',
    });

    for (const [label, res] of [
      ['git', gitDiff],
      ['inline', inlineDiff],
    ] as const) {
      assert.equal(res.isError, false, `${label} diff_openscad failed: ${res.text}`);
      const sc = res.structuredContent;
      assert.equal(sc.ok, true);
      assert.equal(sc.isDiff, true);
      assert.equal(getComputationMode(sc), 'csg3');
      const stats = getDiffStats(sc);
      assertApprox(stats.unchangedVolumeMm3, 3840, 20, `${label} unchanged vol`);
      assertApprox(stats.addedVolumeMm3, 384, 10, `${label} added vol`);
      assertApprox(stats.removedVolumeMm3, 160, 10, `${label} removed vol`);
      assert.ok(Array.isArray(stats.deltaSize) && stats.deltaSize.length === 3);

      const addedOff = await mcp.resolveDiffChannelPayload(sc, 'added');
      const removedOff = await mcp.resolveDiffChannelPayload(sc, 'removed');
      assert.ok(addedOff.text && inspectOffMesh(addedOff.text).triangleCount === 12);
      assert.ok(removedOff.text && inspectOffMesh(removedOff.text).triangleCount === 12);

      // Backward-compat fields
      assert.ok((await mcp.resolveTextPayload(sc, 'dataText', 'deferredMeshId')).includes('OFF'));
      assert.ok((await mcp.resolveTextPayload(sc, 'headDataText', 'deferredHeadMeshId')).includes('OFF'));
    }
  });

  test('T1-D5: 2D SVG green/red boolean diff produces unchanged, added and removed SVG layers', async (t) => {
    const sandbox = createE2eSandbox('t1-d5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const r1 = await mcp.previewOpenScad({ code: BRACKET_2D_V1, displayName: 'bracket2d.scad' });
    const r2 = await mcp.previewOpenScad({ code: BRACKET_2D_V2, displayName: 'bracket2d.scad' });
    assert.equal(r1.structuredContent.mode, '2d');
    assert.equal(r2.structuredContent.mode, '2d');

    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const diffRes = await mcp.renderScad({
      action: 'diff_iterations',
      modelKey,
      fromIterationId: iterations[0].id,
      toIterationId: iterations[1].id,
      mode: 'csg3',
    });
    assert.equal(diffRes.isError, false, `2D SVG diff failed: ${diffRes.text}`);
    const sc = diffRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.mode, '2d');
    assert.equal(sc.format, 'svg');

    for (const role of ['unchanged', 'added', 'removed'] as const) {
      const ch = await mcp.resolveDiffChannelPayload(sc, role);
      const svgText = requireDefined(ch.text, `2D diff missing '${role}' SVG channel`);
      const svg = inspectSvgDocument(svgText);
      assert.equal(svg.validSvg, true, `2D '${role}' channel must be a valid <svg> document`);
      assert.ok(svg.hasGeometry, `2D '${role}' SVG must contain at least one shape element`);
    }
  });

  test('T1-D6: Parallel 3-worker pool (OPENSCAD_MAX_WORKERS=3) computes 3-way CSG and exits cleanly', async (t) => {
    const sandbox = createE2eSandbox('t1-d6-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({
      hostMode: 'ui',
      extraEnv: { OPENSCAD_MAX_WORKERS: '3' },
    });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'workers3.scad' });
    const r2 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'workers3.scad' });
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

    const closeStart = performance.now();
    const closed = await mcp.close(3_000);
    const closeElapsed = performance.now() - closeStart;
    assert.equal(closed.exitCode, 0, `server must exit cleanly with code 0; stderr:\n${closed.stderr}`);
    assert.ok(closeElapsed < 3_000, `3-worker shutdown exceeded 3000 ms (${closeElapsed.toFixed(0)} ms)`);
  });
});

// ---------------------------------------------------------------------------
// Area 1D — Historical & Diff-Surface Spatial Pins + Context (T1-N1..T1-N5)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1D: Historical & Diff-Surface Spatial Pins + Context', () => {
  test('T1-N1: save_pins persists unified cross-iteration and diff-surface pins with full provenance', async (t) => {
    const sandbox = createE2eSandbox('t1-n1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'pinned_model.scad' });
    await mcp.previewOpenScad({ code: CAVITY_SOLID, displayName: 'pinned_model.scad' });
    const r3 = await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'pinned_model.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);

    const pins: SpatialPinPayload[] = [
      makeSpatialPin({
        number: 1,
        note: 'Chamfer this top edge from v1',
        point: [10, 10, 10],
        normal: [0, 0, 1],
        iterationId: iterations[0].id,
        iterationIndex: iterations[0].index,
        iterationLabel: 'v1',
      }),
      makeSpatialPin({
        number: 2,
        note: 'Added boss is too tall',
        point: [4, 4, 16],
        normal: [0, 0, 1],
        iterationId: iterations[2].id,
        iterationIndex: iterations[2].index,
        iterationLabel: 'v3',
        diffRangeLabel: 'v1→v3',
        diffRole: 'added',
      }),
      makeSpatialPin({
        number: 3,
        note: 'Keep this removed hole smaller',
        point: [14, 10, 5],
        normal: [1, 0, 0],
        iterationId: iterations[2].id,
        iterationIndex: iterations[2].index,
        iterationLabel: 'v3',
        diffRangeLabel: 'v1→v3',
        diffRole: 'removed',
      }),
    ];

    const saveRes = await mcp.renderScad({ action: 'save_pins', modelKey, pins });
    assert.equal(saveRes.isError, false, `save_pins failed: ${saveRes.text}`);
    assert.equal(saveRes.structuredContent.ok, true);
    assert.equal(saveRes.structuredContent.savedCount, 3);

    const listRes = await mcp.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listRes.isError, false);
    const reloaded = listRes.structuredContent.persistedPins as SpatialPinPayload[];
    assert.ok(Array.isArray(reloaded) && reloaded.length === 3);
    assert.equal(reloaded[0].iterationLabel, 'v1');
    assert.equal(reloaded[0].iterationId, iterations[0].id);
    assert.equal(reloaded[1].diffRangeLabel, 'v1→v3');
    assert.equal(reloaded[1].diffRole, 'added');
    assert.equal(reloaded[2].diffRole, 'removed');
    assert.deepEqual(reloaded[2].point, [14, 10, 5]);
    assert.equal(reloaded[2].note, 'Keep this removed hole smaller');
  });

  test('T1-N2: Persisted pins survive full MCP server process restart with provenance intact', async (t) => {
    const sandbox = createE2eSandbox('t1-n2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp1 = await sandbox.startServer({ hostMode: 'ui' });

    await mcp1.previewOpenScad({ code: BOX_BASE, displayName: 'pin_restart.scad' });
    const r2 = await mcp1.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'pin_restart.scad' });
    const modelKey = requireModelKey(r2.structuredContent);
    const iterations = requireIterations(r2.structuredContent, 2);

    const pins: SpatialPinPayload[] = [
      makeSpatialPin({
        number: 1,
        note: 'Preserve v1 boss clearance',
        iterationId: iterations[0].id,
        iterationIndex: iterations[0].index,
        iterationLabel: 'v1',
      }),
      makeSpatialPin({
        number: 2,
        note: 'Removed cutout pin',
        point: [14, 10, 5],
        iterationId: iterations[1].id,
        iterationIndex: iterations[1].index,
        iterationLabel: 'v2',
        diffRangeLabel: 'v1→v2',
        diffRole: 'removed',
      }),
    ];
    const saveRes = await mcp1.renderScad({ action: 'save_pins', modelKey, pins });
    assert.equal(saveRes.isError, false);
    assert.equal(saveRes.structuredContent.savedCount, 2);

    const mcp2 = await sandbox.restartServer(mcp1, { hostMode: 'ui' });
    const listRes = await mcp2.renderScad({ action: 'list_iterations', modelKey });
    assert.equal(listRes.isError, false);
    const reloaded = listRes.structuredContent.persistedPins as SpatialPinPayload[];
    assert.equal(reloaded.length, 2);
    assert.equal(reloaded[0].iterationLabel, 'v1');
    assert.equal(reloaded[0].note, 'Preserve v1 boss clearance');
    assert.equal(reloaded[1].diffRangeLabel, 'v1→v2');
    assert.equal(reloaded[1].diffRole, 'removed');
  });

  test('T1-N3: get_iteration_diff_context produces compact unified .scad diff from v1 to v3', async (t) => {
    const sandbox = createE2eSandbox('t1-n3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: paramBox(20, 10), displayName: 'diff_ctx.scad' });
    await mcp.previewOpenScad({ code: paramBox(30, 10), displayName: 'diff_ctx.scad' });
    const r3 = await mcp.previewOpenScad({ code: paramBox(45, 22), displayName: 'diff_ctx.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);

    const ctxRes = await mcp.renderScad({
      action: 'get_iteration_diff_context',
      modelKey,
      iterationIds: [iterations[0].id],
      targetIterationId: iterations[2].id,
    });
    assert.equal(ctxRes.isError, false, `get_iteration_diff_context failed: ${ctxRes.text}`);
    assert.equal(ctxRes.structuredContent.ok, true);
    const diffs = ctxRes.structuredContent.diffs as Array<{
      iterationId: string;
      iterationLabel: string;
      targetLabel: string;
      unifiedDiff: string;
    }>;
    assert.ok(Array.isArray(diffs) && diffs.length === 1);
    assert.equal(diffs[0].iterationId, iterations[0].id);
    assert.equal(diffs[0].iterationLabel, 'v1');
    assert.equal(diffs[0].targetLabel, 'v3');
    assert.match(diffs[0].unifiedDiff, /^--- /m);
    assert.match(diffs[0].unifiedDiff, /^\+\+\+ /m);
    assert.match(diffs[0].unifiedDiff, /^@@ /m);
    assert.match(diffs[0].unifiedDiff, /^-width = 20;/m);
    assert.match(diffs[0].unifiedDiff, /^\+width = 45;/m);
  });

  test('T1-N4: get_iteration_diff_context handles multiple historical iterationIds and deduplicates repeats', async (t) => {
    const sandbox = createE2eSandbox('t1-n4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    await mcp.previewOpenScad({ code: paramBox(20, 10), displayName: 'multi_ctx.scad' });
    await mcp.previewOpenScad({ code: paramBox(30, 14), displayName: 'multi_ctx.scad' });
    const r3 = await mcp.previewOpenScad({ code: paramBox(45, 22), displayName: 'multi_ctx.scad' });
    const modelKey = requireModelKey(r3.structuredContent);
    const iterations = requireIterations(r3.structuredContent, 3);

    const ctxRes = await mcp.renderScad({
      action: 'get_iteration_diff_context',
      modelKey,
      iterationIds: [iterations[0].id, iterations[1].id, iterations[0].id],
    });
    assert.equal(ctxRes.isError, false);
    assert.equal(ctxRes.structuredContent.ok, true);
    const diffs = ctxRes.structuredContent.diffs as Array<{
      iterationId: string;
      iterationLabel: string;
      targetLabel: string;
      unifiedDiff: string;
    }>;
    assert.equal(diffs.length, 2, 'repeated iterationIds must be deduplicated');
    assert.equal(diffs[0].iterationLabel, 'v1');
    assert.equal(diffs[1].iterationLabel, 'v2');
    assert.equal(diffs[0].targetLabel, 'v3');
    assert.equal(diffs[1].targetLabel, 'v3');
    assert.match(diffs[0].unifiedDiff, /^-width = 20;/m);
    assert.match(diffs[1].unifiedDiff, /^-width = 30;/m);
  });

  test('T1-N5: save_snapshot accepts optional iterationLabel tagging and writes tagged valid PNG', async (t) => {
    const sandbox = createE2eSandbox('t1-n5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const snapRes = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'box.scad',
      iterationLabel: 'v2',
      pngBase64: makeValidPngBase64(320, 240),
    });
    assert.equal(snapRes.isError, false, `save_snapshot with iterationLabel failed: ${snapRes.text}`);
    const sc = snapRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.width, 320);
    assert.equal(sc.height, 240);
    const snapPath = requireString(sc.snapshotPath, 'snapshotPath must be present');
    assert.ok(snapPath.startsWith(sandbox.snapshotsDir), 'snapshot must be written under PLUGIN_DATA/snapshots');
    assert.ok(existsSync(snapPath), 'snapshot PNG file must exist on disk');
    assert.match(basename(snapPath), /v2/i, 'snapshot filename must include sanitized iterationLabel');
    const bytes = readFileSync(snapPath);
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

// ---------------------------------------------------------------------------
// Area 1E — Viewer HTML, Scrollable #timeline-bar, X-Ray Diff & Theme (T1-V1..T1-V6)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1E: Viewer HTML, Docked #timeline-bar, X-Ray Diff & Theme Contracts', () => {
  test('T1-V1: Docked #timeline-bar DOM ordering, horizontal scroll CSS, ergonomic tick spacing & controls', async (t) => {
    assertBuiltPluginPresent();
    const sandbox = createE2eSandbox('t1-v1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });
    const resources = await mcp.readResource('ui://openscad/viewer.html');
    assert.equal(resources.length, 1);
    const resourceHtml = resources[0].text ?? '';
    const diskHtml = readBuiltViewerHtml();
    assert.equal(resourceHtml, diskHtml, 'resources/read ui://openscad/viewer.html must match built viewer.html');

    const v = inspectViewerHtml(diskHtml);

    // #history-drawer is docked inside <main id="workspace"> (right side) alongside #viewport-container & #customizer-drawer
    const workspaceIdx = v.getElementIndex('workspace');
    const historyIdx = v.getElementIndex('history-drawer');
    const mainCloseIdx = v.markupHtml.indexOf('</main>');
    const consoleIdx = v.getElementIndex('console-drawer');
    assert.ok(workspaceIdx >= 0, 'viewer.html markup must contain id="workspace"');
    assert.ok(historyIdx >= 0, 'viewer.html markup must contain id="history-drawer"');
    assert.ok(mainCloseIdx > 0, 'viewer.html markup must contain </main>');
    assert.ok(consoleIdx >= 0, 'viewer.html markup must contain id="console-drawer"');
    assert.ok(
      workspaceIdx < historyIdx && historyIdx < mainCloseIdx && mainCloseIdx < consoleIdx,
      `#history-drawer (${historyIdx}) must be docked inside #workspace (${workspaceIdx}..${mainCloseIdx}) ahead of #console-drawer (${consoleIdx})`,
    );
    assert.ok(v.hasElementId('btn-history'), 'viewer.html toolbar must contain #btn-history');
    assert.ok(v.hasElementId('history-count-badge'), 'viewer.html toolbar must contain #history-count-badge');
    assert.ok(v.hasElementId('split-curtain'), 'viewer.html viewport must contain #split-curtain');
    assert.ok(v.hasElementId('diff-mode-bar'), 'viewer.html viewport must contain #diff-mode-bar');

    // Scoped History drawer CSS: vertical scrolling, >=44px cards, solid range bar (NO red-to-green gradient!)
    assert.match(v.timelineCss, /#history-drawer\b/, 'History CSS must define #history-drawer rules');
    assert.match(
      v.timelineCss,
      /overflow-y\s*:\s*(?:auto|scroll)\b/,
      'History drawer CSS must enable vertical scrollbar (overflow-y: auto|scroll)',
    );
    const tickCssTarget = v.timelineTickCss.length > 0 ? v.timelineTickCss : v.timelineCss;
    assert.match(
      tickCssTarget,
      /(?<![A-Za-z0-9_-])min-height\s*:\s*(?:4[4-9]|[5-9]\d|\d{3,})(?:\.\d+)?px/,
      'History version cards must enforce ergonomic min-height >= 44px',
    );
    const rangeBarMatch = v.styleBlock.match(/#timeline-range-bar[^{]*\{([^}]*)\}/);
    assert.ok(rangeBarMatch, 'viewer.html CSS must style #timeline-range-bar');
    assert.doesNotMatch(
      rangeBarMatch[1],
      /linear-gradient/i,
      '#timeline-range-bar must use a solid accent color with NO red-to-green gradient',
    );

    // Diff layer chips, Split Wipe controls, Restore & Clear in DOM markup (never <script>!)
    assert.match(v.markupHtml, /Unchanged/, 'viewer.html markup must expose Unchanged layer chip');
    assert.match(v.markupHtml, /Added/, 'viewer.html markup must expose Added layer chip');
    assert.match(v.markupHtml, /Removed/, 'viewer.html markup must expose Removed layer chip');
    assert.match(v.markupHtml, /Split Wipe/, 'viewer.html markup must expose Split Wipe toggle');
    assert.match(v.timelineMarkup, /Restore/i, 'History drawer markup must include Restore iteration control');
    assert.match(v.timelineMarkup, /Clear/i, 'History drawer markup must include Clear timeline control');

    // Vertical dual-thumb range controls (A & B) inside #history-drawer + Split Wipe WebGL2 scissor support
    const historyDrawerMarkup = extractElementMarkupById(v.markupHtml, 'history-drawer');
    const fromControlRe =
      /(?:from|start)[\w-]*(?:thumb|handle|range|slider)|(?:thumb|handle|range|slider)[\w-]*(?:from|start)\b|data-(?:thumb|handle)\s*=\s*["']from["']/i;
    const toControlRe =
      /(?:to|end)[\w-]*(?:thumb|handle|range|slider)|(?:thumb|handle|range|slider)[\w-]*(?:to|end)\b|data-(?:thumb|handle)\s*=\s*["']to["']/i;
    assert.ok(
      fromControlRe.test(historyDrawerMarkup) && toControlRe.test(historyDrawerMarkup),
      'viewer.html must include vertical dual-thumb A/B controls inside #history-drawer',
    );
    assert.ok(
      v.strippedScriptBlock.includes('setSplitWipeMode') &&
        v.strippedScriptBlock.includes('SCISSOR_TEST'),
      'viewer.html script must wire WebGL2 SCISSOR_TEST Split Wipe',
    );
  });

  test('T1-V2: WebGL2 3-Color Semantic Fresnel X-Ray Diff, depthMask(false), POLYGON_OFFSET_FILL & isXRayActive', () => {
    assertBuiltPluginPresent();
    const v = inspectViewerHtml(readBuiltViewerHtml());

    // Required GLSL uniforms preserved in shader string literals
    for (const uniform of [
      'uViewDir',
      'uXRayMode',
      'uPassMode',
      'uOverhangMode',
      'uXRayRimColor',
      'uXRayAlpha',
      'uColorOverride',
    ]) {
      assert.ok(
        v.strippedScriptBlock.includes(uniform),
        `viewer.html shader missing uniform ${uniform}`,
      );
    }

    // Clamped Fresnel formula (allows extracted ndotv or parameterized exponent)
    assert.match(
      v.strippedScriptBlock,
      /abs\(\s*dot\(\s*[A-Za-z_]\w*\s*,\s*[A-Za-z_]\w*\s*\)\s*\)/,
      'viewer.html MESH_FS must compute abs(dot(N, V)) for Fresnel X-Ray',
    );
    assert.match(
      v.strippedScriptBlock,
      /pow\(\s*clamp\(\s*1\.0\s*-\s*(?:abs\(\s*dot\(\s*[A-Za-z_]\w*\s*,\s*[A-Za-z_]\w*\s*\)\s*\)|[A-Za-z_]\w*)\s*,\s*0\.0\s*,\s*1\.0\s*\)\s*,\s*(?:\d+(?:\.\d+)?|[A-Za-z_]\w*)\s*\)/,
      'viewer.html MESH_FS must preserve clamped Fresnel formula',
    );

    // No hard uPassMode == 0 blocker preventing X-Ray in Diff mode (check both operand orders)
    assert.doesNotMatch(
      v.strippedScriptBlock,
      /uXRayMode\s*!=\s*0\s*&&\s*uPassMode\s*==\s*0/,
      'MESH_FS must NOT block X-Ray when uPassMode != 0 (Diff mode)',
    );
    assert.doesNotMatch(
      v.strippedScriptBlock,
      /uPassMode\s*==\s*0\s*&&\s*uXRayMode\s*!=\s*0/,
      'MESH_FS must NOT block X-Ray when uPassMode != 0 (reversed operand order)',
    );

    // 3-channel X-Ray diff support: setThreeWayDiffMeshes, depthMask(false | !1), POLYGON_OFFSET_FILL
    assert.ok(
      v.strippedScriptBlock.includes('setThreeWayDiffMeshes'),
      'viewer.html must implement 3-channel diff renderer setThreeWayDiffMeshes',
    );
    assert.match(
      v.strippedScriptBlock,
      /depthMask\(\s*(?:false|!1)\s*\)/,
      'X-Ray diff renderer must call gl.depthMask(false)',
    );
    assert.ok(
      v.strippedScriptBlock.includes('POLYGON_OFFSET_FILL'),
      'renderer must retain POLYGON_OFFSET_FILL handling',
    );

    // Balanced isXRayActive() body must NOT gate on diff-mode state
    const xrayBody = requireDefined(
      extractBalancedMethodBody(v.scriptBlock, 'isXRayActive'),
      'viewer.html must preserve Renderer3D.isXRayActive() method',
    );
    assert.doesNotMatch(
      xrayBody,
      /diff/i,
      'isXRayActive() must return true in Diff mode (must not gate on diff state)',
    );
  });

  test('T1-V3: Multi-mesh surface picker (diffRole), 3-channel diff, 2D SVG diff & zero-reset camera', () => {
    assertBuiltPluginPresent();
    const v = inspectViewerHtml(readBuiltViewerHtml());

    // Preserved class methods (unmangled even under esbuild --minify)
    for (const method of [
      'setThreeWayDiffMeshes',
      'setDiffLayerVisibility',
      'setDiffSvgs',
      'reframePreservingOrientation',
    ]) {
      assert.ok(
        v.strippedScriptBlock.includes(method),
        `viewer.html must preserve class method '${method}'`,
      );
    }

    // Domain payload properties & 2D DOMParser sanitization
    for (const token of ['diffRole', 'computationMode', 'fallbackReason', 'DOMParser', 'foreignobject']) {
      assert.ok(
        v.strippedScriptBlock.includes(token),
        `viewer.html missing contract token '${token}'`,
      );
    }
  });

  test('T1-V4: 13 Dark/Light theme tokens, historical Customizer read-only, X-Ray pin bypass & RPC actions', () => {
    assertBuiltPluginPresent();
    const v = inspectViewerHtml(readBuiltViewerHtml());

    // All 13 --vscode-* theme tokens
    for (const token of REQUIRED_THEME_TOKENS) {
      assert.ok(v.html.includes(token), `viewer.html missing theme token '${token}'`);
    }

    // Consolidated render_scad actions, Smart Follow actions & pin/context protocol literals
    for (const token of [
      'list_iterations',
      'get_iteration',
      'diff_iterations',
      'clear_iterations',
      'restore_iteration',
      'save_pins',
      'get_iteration_diff_context',
      'migrate_history_metadata',
      'save_snapshot',
      'historicalCodeDiffs',
      'iterationLabel',
      'diffRangeLabel',
      'ui/update-model-context',
      'ui/message',
      'follow_single',
      'slide_diff',
      'stay_notify',
    ]) {
      assert.ok(
        v.strippedScriptBlock.includes(token),
        `viewer.html script missing protocol literal '${token}'`,
      );
    }

    // Strict iframe parent source verification
    assert.match(
      v.strippedScriptBlock,
      /\.source\s*!==\s*window\.parent|window\.parent\s*!==\s*[A-Za-z_$][\w$]*\.source/,
      'viewer.html must strictly verify event.source === window.parent',
    );

    // X-Ray pin occlusion bypass (non-vacuous: checks isPointOccluded OR enclosing pin-callout collector)
    assert.ok(
      hasXRayPinOcclusionBypass(v.scriptBlock),
      'viewer.html must bypass pin occlusion when X-Ray is active (in Renderer3D.isPointOccluded or pin-callout collector)',
    );

    // Read-only historical Customizer messaging/guard (supports static #customizer-drawer banner, rejects comments & unrelated .disabled)
    const customizerSurface = `${extractElementMarkupById(v.markupHtml, 'customizer-drawer')}\n${v.strippedScriptBlock}`;
    assert.match(
      customizerSurface,
      /read-?only|switch to latest|latest iteration|customizer[^;"'\n]{0,40}\b(?:read-?only|locked)\b|(?:historical|viewing|old)[^;"'\n]{0,40}customizer[^;"'\n]{0,40}\bdisabled\b/i,
      'viewer.html must include read-only historical Customizer messaging',
    );
  });

  test('T1-V5: Standalone CLI .preview.html embeds preloaded timeline with inline geometry & escaped script tags', async (t) => {
    const sandbox = createE2eSandbox('t1-v5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'cli_timeline.scad' });
    await mcp.previewOpenScad({ code: BOX_BOSS_HOLE, displayName: 'cli_timeline.scad' });
    const r3 = await mcp.previewOpenScad({
      code: '// </script><img src=x onerror=alert(1)>\ncube([24, 20, 10]);\n',
      displayName: 'cli_timeline.scad',
    });
    assert.equal(r3.isError, false);

    const htmlPath = requireString(
      r3.structuredContent.previewHtmlPath,
      'CLI mode must auto-write standalone .preview.html',
    );
    assert.ok(existsSync(htmlPath));

    const parsed = parseStandalonePreviewHtml<Record<string, unknown>>(htmlPath);
    assert.equal(parsed.hasUnescapedClosingScriptInPreload, false, 'preload JSON must escape </script>');
    assert.equal(parsed.payload.ok, true);
    assert.equal(parsed.payload.meshDeferred, false, 'standalone HTML must inline geometry');
    assert.equal(typeof parsed.payload.dataText, 'string');

    const timeline = extractStandaloneTimeline(parsed.payload);
    assert.equal(timeline.length, 3, 'standalone HTML should embed all 3 iterations');
    for (const entry of timeline) {
      assert.equal(typeof entry.id, 'string');
      assert.equal(typeof entry.label, 'string');
      // Offline timeline entries carry inline geometry (dataText/svg) for zero-RPC scrubbing
      const geom = entry.dataText ?? entry.offText ?? entry.svg;
      assert.equal(typeof geom, 'string', 'standalone timeline entry must embed inline geometry');
      assert.ok((geom as string).length > 10);
    }
  });

  test('T1-V6: Build size < 10 MiB, zero inner CSP meta, MIT/SPDX on all 4 built scripts & updated SKILL.md', () => {
    assertBuiltPluginPresent();
    const viewer = inspectViewerHtml(readBuiltViewerHtml());

    assert.ok(
      viewer.byteLength < VIEWER_HTML_MAX_BYTES,
      `viewer.html (${viewer.byteLength} B) exceeds 10 MiB limit`,
    );
    assert.equal(viewer.hasInnerCspMeta, false, 'viewer.html must NOT include inner CSP <meta> tag');

    for (const builtPath of [MCP_SERVER_PATH, WASM_WORKER_PATH, LAUNCHER_SH_PATH, VIEWER_HTML_PATH]) {
      const content = readFileSync(builtPath, 'utf8');
      assert.ok(
        content.includes('Copyright (c) 2026 Hugo Drumond Jacob'),
        `${basename(builtPath)} missing MIT copyright header`,
      );
      assert.ok(
        content.includes('SPDX-License-Identifier: MIT'),
        `${basename(builtPath)} missing SPDX-License-Identifier: MIT`,
      );
    }

    assert.ok(existsSync(SKILL_MD_PATH), 'SKILL.md must exist');
    const skillMd = readFileSync(SKILL_MD_PATH, 'utf8');
    assert.match(skillMd, /iteration/i, 'SKILL.md must document iteration tracking');
    assert.match(skillMd, /timeline/i, 'SKILL.md must document iteration timeline');
    assert.match(skillMd, /3-?way|csg\s+diff/i, 'SKILL.md must document 3-way CSG diff');
    assert.match(skillMd, /x-?ray/i, 'SKILL.md must document X-Ray diff');
    assert.match(skillMd, /pin/i, 'SKILL.md must document historical/diff pinpoints');
  });
});

// ---------------------------------------------------------------------------
// Area 1F — Backward Compatibility & Plain-Text CLI Summaries (T1-C1..T1-C5)
// ---------------------------------------------------------------------------

describe('Tier 1 — Area 1F: Backward Compatibility & Plain-Text CLI Summaries', () => {
  test('T1-C1: Plain-text content[0].text summary for CLI preview_openscad includes dimensions, triangles & HTML path', async (t) => {
    const sandbox = createE2eSandbox('t1-c1-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    const res = await mcp.previewOpenScad({ code: BOX_BASE, displayName: 'cli_summary.scad' });
    assert.equal(res.isError, false);
    assert.ok(!res.text.trim().startsWith('{'), 'CLI summary must be plain text, not raw JSON');
    assert.match(res.text, /20\.0\s*[×x]\s*20\.0\s*[×x]\s*10\.0\s*mm/);
    assert.match(res.text, /12\s+triangles/i);
    assert.ok(
      typeof res.structuredContent.previewHtmlPath === 'string' &&
        res.text.includes(res.structuredContent.previewHtmlPath as string),
      'CLI plain-text summary must include standalone HTML path',
    );
    // v1.4.0 iteration timeline metadata present alongside backward-compat text
    requireModelKey(res.structuredContent);
  });

  test('T1-C2: Plain-text content[0].text summary for upgraded diff_openscad includes 3-way delta info', async (t) => {
    const sandbox = createE2eSandbox('t1-c2-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    const res = await mcp.diffOpenScad({
      beforeCode: BOX_BASE,
      afterCode: BOX_BOSS_HOLE,
      displayName: 'cli_diff.scad',
    });
    assert.equal(res.isError, false);
    assert.equal(getComputationMode(res.structuredContent), 'csg3');
    assert.ok(!res.text.trim().startsWith('{'), 'diff summary must be plain text, not raw JSON');
    assert.match(res.text, /added|\+\d+/i, '3-way diff summary must report added delta');
    assert.match(res.text, /removed|-\d+/i, '3-way diff summary must report removed delta');
    assert.match(
      res.text,
      /unchanged|3-?way|=\d+|Δvol/i,
      '3-way diff summary must include 3-way unchanged/volume delta marker',
    );
  });

  test('T1-C3: Empty {} launches of preview_openscad & diff_openscad return clean empty: true with zero iterations', async (t) => {
    const sandbox = createE2eSandbox('t1-c3-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'cli' });

    const pEmpty = await mcp.previewOpenScad({});
    assert.equal(pEmpty.isError, false);
    assert.equal(pEmpty.structuredContent.ok, true);
    assert.equal(pEmpty.structuredContent.empty, true);
    assert.equal(pEmpty.structuredContent.previewHtmlPath, undefined);

    const dEmpty = await mcp.diffOpenScad({});
    assert.equal(dEmpty.isError, false);
    assert.equal(dEmpty.structuredContent.ok, true);
    assert.equal(dEmpty.structuredContent.empty, true);
    assert.equal(dEmpty.structuredContent.previewHtmlPath, undefined);

    assert.equal(
      sandbox.listFilesRecursive(sandbox.iterationsDir).length,
      0,
      'empty launches must record zero iterations on disk',
    );
  });

  test('T1-C4: view_scad_file entrypoint metadata (.scad, type: file, visibility: app) preserved', async (t) => {
    const sandbox = createE2eSandbox('t1-c4-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const tools = await mcp.listTools();
    const viewTool = requireDefined(
      tools.find((tool) => tool.name === 'view_scad_file'),
      'view_scad_file tool must be registered',
    );
    const meta = (viewTool._meta ?? {}) as Record<string, unknown>;
    const uiMeta = (meta.ui ?? {}) as { resourceUri?: string; visibility?: string[] };
    const agyMeta = (meta['com.google.antigravity/ui'] ?? {}) as {
      entrypoints?: Array<{ type?: string; extensions?: string[] }>;
    };
    assert.equal(uiMeta.resourceUri, 'ui://openscad/viewer.html');
    assert.deepEqual(uiMeta.visibility, ['app']);
    const entrypoints = agyMeta.entrypoints;
    if (!Array.isArray(entrypoints) || entrypoints.length < 1) {
      assert.fail('view_scad_file must declare at least one entrypoint');
    }
    assert.equal(entrypoints[0].type, 'file');
    const exts = entrypoints[0].extensions;
    assert.ok(Array.isArray(exts) && exts.includes('.scad'));
  });

  test('T1-C5: save_snapshot remains backward-compatible when iterationLabel is omitted', async (t) => {
    const sandbox = createE2eSandbox('t1-c5-');
    t.after(async () => {
      await sandbox.dispose();
    });
    const mcp = await sandbox.startServer({ hostMode: 'ui' });

    const res = await mcp.renderScad({
      action: 'save_snapshot',
      displayName: 'compat_box.scad',
      pngBase64: makeValidPngBase64(640, 480),
    });
    assert.equal(res.isError, false, `save_snapshot without iterationLabel failed: ${res.text}`);
    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.width, 640);
    assert.equal(sc.height, 480);
    const snapPath = requireString(sc.snapshotPath, 'snapshotPath must be present');
    assert.ok(snapPath.startsWith(sandbox.snapshotsDir));
    assert.ok(existsSync(snapPath));
    const header = [...readFileSync(snapPath).subarray(0, 8)];
    assert.deepEqual(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});
