// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCombinedBounds,
  computeDiffStats,
  computeMeshVolumeMm3,
  computeThreeWayDiffStats,
  computeTriangleSetMeshDiff,
  DIFF_ADDED_COLOR,
  DIFF_CURRENT_COLOR,
  DIFF_HEAD_COLOR,
  DIFF_REMOVED_SOLID_COLOR,
  DIFF_UNCHANGED_COLOR,
  formatDiffHudStats,
  formatSignedDelta,
  formatSurfaceDiffHudStats,
  formatThreeWayDiffHudStats,
  isValidGitRef,
  tintMesh,
} from '../src/shared/geometryDiff.ts';
import { parseOffMesh, type ParsedMesh } from '../src/shared/offParser.ts';

const UNIT_BOX_OFF = `OFF
8 6 0
0 0 0
10 0 0
10 10 0
0 10 0
0 0 10
10 0 10
10 10 10
0 10 10
4 0 1 2 3
4 4 7 6 5
4 0 4 5 1
4 1 5 6 2
4 2 6 7 3
4 3 7 4 0
`;

const WIDER_BOX_OFF = `OFF
8 6 0
0 0 0
25 0 0
25 10 0
0 10 0
0 0 15
25 0 15
25 10 15
0 10 15
4 0 1 2 3
4 4 7 6 5
4 0 4 5 1
4 1 5 6 2
4 2 6 7 3
4 3 7 4 0
`;

function makeBoxOff(
  x0: number,
  y0: number,
  z0: number,
  dx: number,
  dy: number,
  dz: number
): string {
  const x1 = x0 + dx;
  const y1 = y0 + dy;
  const z1 = z0 + dz;
  return `OFF
8 6 0
${x0} ${y0} ${z0}
${x1} ${y0} ${z0}
${x1} ${y1} ${z0}
${x0} ${y1} ${z0}
${x0} ${y0} ${z1}
${x1} ${y0} ${z1}
${x1} ${y1} ${z1}
${x0} ${y1} ${z1}
4 0 3 2 1
4 4 5 6 7
4 0 1 5 4
4 1 2 6 5
4 2 3 7 6
4 3 0 4 7
`;
}

function makeRawMesh(positions: Float32Array): ParsedMesh {
  const triCount = Math.floor(positions.length / 9);
  return {
    positions,
    normals: new Float32Array(positions.length),
    colors: new Float32Array((positions.length / 3) * 4),
    edgePositions: new Float32Array(0),
    triangleCount: triCount,
    vertexCount: Math.floor(positions.length / 3),
    bounds: {
      min: [0, 0, 0],
      max: [1, 1, 1],
      size: [1, 1, 1],
      center: [0.5, 0.5, 0.5],
      radius: 1,
    },
  };
}

test('tintMesh applies uniform RGBA tint without mutating original mesh colors', () => {
  const original = parseOffMesh(UNIT_BOX_OFF);
  const origR = original.colors[0];
  const tinted = tintMesh(original, DIFF_CURRENT_COLOR);

  assert.equal(tinted.positions, original.positions);
  assert.equal(tinted.normals, original.normals);
  assert.equal(tinted.triangleCount, original.triangleCount);
  assert.equal(original.colors[0], origR);
  assert.ok(Math.abs(tinted.colors[0] - DIFF_CURRENT_COLOR[0]) < 1e-6);
  assert.ok(Math.abs(tinted.colors[1] - DIFF_CURRENT_COLOR[1]) < 1e-6);
  assert.ok(Math.abs(tinted.colors[2] - DIFF_CURRENT_COLOR[2]) < 1e-6);
  assert.ok(Math.abs(tinted.colors[3] - DIFF_CURRENT_COLOR[3]) < 1e-6);

  const headTinted = tintMesh(original, DIFF_HEAD_COLOR);
  assert.ok(Math.abs(headTinted.colors[3] - DIFF_HEAD_COLOR[3]) < 1e-6);
});

test('computeCombinedBounds and computeDiffStats compute accurate union bounds and deltas', () => {
  const headMesh = parseOffMesh(UNIT_BOX_OFF);
  const currentMesh = parseOffMesh(WIDER_BOX_OFF);

  const union = computeCombinedBounds(currentMesh.bounds, headMesh.bounds);
  assert.deepEqual(union.min, [0, 0, 0]);
  assert.deepEqual(union.max, [25, 10, 15]);
  assert.deepEqual(union.size, [25, 10, 15]);

  const stats = computeDiffStats(currentMesh, headMesh);
  assert.equal(stats.currentTriangles, 12);
  assert.equal(stats.headTriangles, 12);
  assert.equal(stats.deltaTriangles, 0);
  assert.deepEqual(stats.deltaSize, [15, 0, 5]);

  const hudText = formatDiffHudStats(stats, 'overlay', 'HEAD');
  assert.ok(hudText.includes('Diff vs HEAD'));
  assert.ok(hudText.includes('25.0 × 10.0 × 15.0 mm'));
  assert.equal(formatSignedDelta(15, 1), '+15.0');
  assert.equal(formatSignedDelta(-2.5, 1), '-2.5');
  assert.equal(formatSignedDelta(0, 1), '±0.0');
});

test('isValidGitRef allows normal Git refs and rejects unsafe/flag-like refs', () => {
  assert.equal(isValidGitRef('HEAD'), true);
  assert.equal(isValidGitRef('HEAD~1'), true);
  assert.equal(isValidGitRef('HEAD^'), true);
  assert.equal(isValidGitRef('origin/main'), true);
  assert.equal(isValidGitRef('v0.2.0'), true);

  assert.equal(isValidGitRef(''), false);
  assert.equal(isValidGitRef('--exec=sh'), false);
  assert.equal(isValidGitRef('HEAD..main'), false);
  assert.equal(isValidGitRef('HEAD@{0}'), false);
  assert.equal(isValidGitRef('HEAD; rm -rf /'), false);
});

test('3-way solid diff color constants have semantic hues/alphas and tintMesh preserves source mesh', () => {
  const [ur, ug, ub, ua] = DIFF_UNCHANGED_COLOR;
  assert.equal(ua, 1);
  assert.ok(Math.max(ur, ug, ub) - Math.min(ur, ug, ub) <= 0.15);

  const [ar, ag, ab, aa] = DIFF_ADDED_COLOR;
  assert.equal(aa, 1);
  assert.ok(ag > ar + 0.35 && ag > ab + 0.25);

  const [rr, rg, rb, ra] = DIFF_REMOVED_SOLID_COLOR;
  assert.ok(ra >= 0.35 && ra <= 0.45);
  assert.ok(rr > rg + 0.5 && rr > rb + 0.5);

  const source = parseOffMesh(UNIT_BOX_OFF);
  const savedR = source.colors[0];
  for (const rgba of [DIFF_UNCHANGED_COLOR, DIFF_ADDED_COLOR, DIFF_REMOVED_SOLID_COLOR]) {
    const tinted = tintMesh(source, rgba);
    assert.ok(Math.abs(tinted.colors[0] - rgba[0]) < 1e-6);
    assert.ok(Math.abs(tinted.colors[1] - rgba[1]) < 1e-6);
    assert.ok(Math.abs(tinted.colors[2] - rgba[2]) < 1e-6);
    assert.ok(Math.abs(tinted.colors[3] - rgba[3]) < 1e-6);
  }
  assert.equal(source.colors[0], savedR);
});

test('computeMeshVolumeMm3 computes exact signed volume regardless of winding or large origin offset and guards degenerates', () => {
  // Existing inward-wound fixtures
  const unitBox = parseOffMesh(UNIT_BOX_OFF);
  const widerBox = parseOffMesh(WIDER_BOX_OFF);
  assert.ok(Math.abs(computeMeshVolumeMm3(unitBox) - 1000) < 1e-6);
  assert.ok(Math.abs(computeMeshVolumeMm3(widerBox) - 3750) < 1e-6);

  // Outward-wound tetrahedron (0,0,0), (6,0,0), (0,6,0), (0,0,6) => V = 6*6*6/6 = 36 mm³
  const tetraOutward = new Float32Array([
    0, 0, 0, 0, 6, 0, 6, 0, 0,
    0, 0, 0, 6, 0, 0, 0, 0, 6,
    0, 0, 0, 0, 0, 6, 0, 6, 0,
    6, 0, 0, 0, 6, 0, 0, 0, 6,
  ]);
  const tetraInward = new Float32Array([
    0, 0, 0, 6, 0, 0, 0, 6, 0,
    0, 0, 0, 0, 0, 6, 6, 0, 0,
    0, 0, 0, 0, 6, 0, 0, 0, 6,
    6, 0, 0, 0, 0, 6, 0, 6, 0,
  ]);
  assert.ok(Math.abs(computeMeshVolumeMm3(makeRawMesh(tetraOutward)) - 36) < 1e-6);
  assert.ok(Math.abs(computeMeshVolumeMm3(makeRawMesh(tetraInward)) - 36) < 1e-6);

  // Far-from-origin 10x10x10 box at (100_000, 100_000, 100_000) verifies origin-shifted stability
  const farBox = parseOffMesh(makeBoxOff(100_000, 100_000, 100_000, 10, 10, 10));
  const farVol = computeMeshVolumeMm3(farBox);
  assert.ok(Math.abs(farVol - 1000) < 1e-3, `Expected ~1000 mm³, got ${farVol}`);

  // Degenerate / empty / truncated / coplanar / non-finite meshes return exact 0
  assert.equal(computeMeshVolumeMm3(makeRawMesh(new Float32Array(0))), 0);
  assert.equal(computeMeshVolumeMm3(makeRawMesh(new Float32Array([1, 2, 3, 4, 5, 6]))), 0);
  const coplanarSheet = new Float32Array([
    0, 0, 5, 10, 0, 5, 10, 10, 5,
    0, 0, 5, 10, 10, 5, 0, 10, 5,
  ]);
  assert.equal(computeMeshVolumeMm3(makeRawMesh(coplanarSheet)), 0);

  const nanPositions = new Float32Array(tetraOutward);
  nanPositions[4] = Number.NaN;
  assert.equal(computeMeshVolumeMm3(makeRawMesh(nanPositions)), 0);

  const infPositions = new Float32Array(tetraOutward);
  infPositions[0] = Number.POSITIVE_INFINITY;
  assert.equal(computeMeshVolumeMm3(makeRawMesh(infPositions)), 0);
});

test('computeThreeWayDiffStats handles csg3 channels, empty channels, and overlay fallbacks accurately', () => {
  const headMesh = parseOffMesh(UNIT_BOX_OFF);
  const currentMesh = parseOffMesh(WIDER_BOX_OFF);
  const unchangedMesh = parseOffMesh(makeBoxOff(0, 0, 0, 10, 10, 10)); // 1000 mm³
  const addedMesh = parseOffMesh(makeBoxOff(10, 0, 0, 15, 10, 10)); // 1500 mm³
  const removedMesh = parseOffMesh(makeBoxOff(0, 0, 0, 2, 2, 10)); // 40 mm³

  const csgStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'csg3',
    unchangedMesh,
    addedMesh,
    removedMesh,
  });
  assert.equal(csgStats.computationMode, 'csg3');
  assert.equal(csgStats.fallbackReason, undefined);
  assert.equal(csgStats.currentTriangles, 12);
  assert.equal(csgStats.headTriangles, 12);
  assert.equal(csgStats.unchangedTriangles, 12);
  assert.equal(csgStats.addedTriangles, 12);
  assert.equal(csgStats.removedTriangles, 12);
  assert.ok(Math.abs((csgStats.unchangedVolumeMm3 ?? 0) - 1000) < 1e-6);
  assert.ok(Math.abs((csgStats.addedVolumeMm3 ?? 0) - 1500) < 1e-6);
  assert.ok(Math.abs((csgStats.removedVolumeMm3 ?? 0) - 40) < 1e-6);
  assert.ok(Math.abs((csgStats.netVolumeDeltaMm3 ?? 0) - 1460) < 1e-6);

  // Identical models: null added/removed channels yield clean zeros
  const identicalStats = computeThreeWayDiffStats({
    currentMesh: headMesh,
    headMesh,
    computationMode: 'csg3',
    unchangedMesh: headMesh,
    addedMesh: null,
    removedMesh: null,
  });
  assert.equal(identicalStats.addedTriangles, 0);
  assert.equal(identicalStats.removedTriangles, 0);
  assert.equal(identicalStats.addedVolumeMm3, 0);
  assert.equal(identicalStats.removedVolumeMm3, 0);
  assert.equal(identicalStats.netVolumeDeltaMm3, 0);

  // Overlay fallback omits channel metrics and keeps trimmed fallbackReason
  const fallbackStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'overlay',
    fallbackReason: ' non_manifold ',
  });
  assert.equal(fallbackStats.computationMode, 'overlay');
  assert.equal(fallbackStats.fallbackReason, 'non_manifold');
  assert.equal(fallbackStats.unchangedTriangles, undefined);
  assert.equal(fallbackStats.addedTriangles, undefined);
  assert.equal(fallbackStats.removedTriangles, undefined);
  assert.equal(fallbackStats.netVolumeDeltaMm3, undefined);

  // Instant drag overlay without fallbackReason
  const dragOverlayStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'overlay',
  });
  assert.equal(dragOverlayStats.computationMode, 'overlay');
  assert.equal(dragOverlayStats.fallbackReason, undefined);
});

test('formatThreeWayDiffHudStats formats csg3, overlay fallback, drag overlay, and After/Before views cleanly', () => {
  const headMesh = parseOffMesh(UNIT_BOX_OFF);
  const currentMesh = parseOffMesh(WIDER_BOX_OFF);
  const unchangedMesh = parseOffMesh(makeBoxOff(0, 0, 0, 10, 10, 10));
  const addedMesh = parseOffMesh(makeBoxOff(10, 0, 0, 15, 10, 10));
  const removedMesh = parseOffMesh(makeBoxOff(0, 0, 0, 2, 2, 10));

  const csgStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'csg3',
    unchangedMesh,
    addedMesh,
    removedMesh,
  });

  // 1-arg default call
  const defaultCsgHud = formatThreeWayDiffHudStats(csgStats);
  assert.ok(defaultCsgHud.includes('3-Way Diff'), defaultCsgHud);
  assert.ok(defaultCsgHud.includes('+12 / -12 / =12 tris'), defaultCsgHud);
  assert.ok(defaultCsgHud.includes('Δvol +1460 mm³'), defaultCsgHud);

  // Range label
  const rangedCsgHud = formatThreeWayDiffHudStats(csgStats, 'overlay', 'v2 → v5');
  assert.ok(rangedCsgHud.includes('Diff v2 → v5'), rangedCsgHud);

  // Negative small volume delta (1 decimal place) & zero volume delta
  const negHud = formatThreeWayDiffHudStats({ ...csgStats, netVolumeDeltaMm3: -12.5 });
  assert.ok(negHud.includes('Δvol -12.5 mm³'), negHud);
  const zeroHud = formatThreeWayDiffHudStats({ ...csgStats, netVolumeDeltaMm3: 0 });
  assert.ok(zeroHud.includes('Δvol ±0.0 mm³'), zeroHud);

  // Overlay fallback with reason
  const fallbackStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'overlay',
    fallbackReason: 'non_manifold',
  });
  const fallbackHud = formatThreeWayDiffHudStats(fallbackStats);
  assert.ok(fallbackHud.includes('Overlay fallback (non-manifold)'), fallbackHud);
  assert.ok(fallbackHud.includes('25.0 × 10.0 × 15.0 mm'), fallbackHud);

  const rangedFallbackHud = formatThreeWayDiffHudStats(fallbackStats, 'overlay', 'HEAD → v3');
  assert.ok(rangedFallbackHud.includes('Diff HEAD → v3 (Overlay fallback: non-manifold)'), rangedFallbackHud);

  // Instant drag overlay without fallbackReason
  const dragStats = computeThreeWayDiffStats({
    currentMesh,
    headMesh,
    computationMode: 'overlay',
  });
  const dragHud = formatThreeWayDiffHudStats(dragStats);
  assert.ok(dragHud.startsWith('Overlay · '), dragHud);
  assert.ok(!dragHud.includes('fallback'), dragHud);

  // After / Before single-channel modes
  const afterHud = formatThreeWayDiffHudStats(csgStats, 'current', 'v5');
  assert.ok(afterHud.includes('After (v5)'), afterHud);
  assert.ok(afterHud.includes('25.0 × 10.0 × 15.0 mm'), afterHud);
  assert.ok(afterHud.includes('12 tris'), afterHud);

  const beforeHud = formatThreeWayDiffHudStats(csgStats, 'head', 'v2');
  assert.ok(beforeHud.includes('Before (v2)'), beforeHud);
  assert.ok(beforeHud.includes('10.0 × 10.0 × 10.0 mm'), beforeHud);
  assert.ok(beforeHud.includes('12 tris'), beforeHud);
});

test('regression C2-D1: formatSignedDelta, formatDiffHudStats, and formatThreeWayDiffHudStats never leak NaN, Infinity, or ∞', () => {
  assert.equal(formatSignedDelta(Number.NaN, 1), '±0.0');
  assert.equal(formatSignedDelta(Number.POSITIVE_INFINITY, 1), '±0.0');
  assert.equal(formatSignedDelta(Number.NEGATIVE_INFINITY, 1), '±0.0');
  assert.equal(formatSignedDelta(Number.NaN, 0), '±0');
  assert.equal(formatSignedDelta(Number.POSITIVE_INFINITY, 0), '±0');

  const nonFiniteBase = {
    currentTriangles: Number.NaN,
    headTriangles: Number.POSITIVE_INFINITY,
    deltaTriangles: Number.NaN,
    currentSize: [Number.NaN, 10, Number.NEGATIVE_INFINITY] as [number, number, number],
    headSize: [10, Number.POSITIVE_INFINITY, Number.NaN] as [number, number, number],
    deltaSize: [Number.NaN, Number.NaN, Number.NaN] as [number, number, number],
    combinedBounds: {
      min: [0, 0, 0] as [number, number, number],
      max: [10, 10, 10] as [number, number, number],
      size: [10, 10, 10] as [number, number, number],
      center: [5, 5, 5] as [number, number, number],
      radius: 8,
    },
    computationMode: 'csg3' as const,
    addedTriangles: Number.NaN,
    removedTriangles: Number.NEGATIVE_INFINITY,
    unchangedTriangles: Number.POSITIVE_INFINITY,
    netVolumeDeltaMm3: Number.NaN,
  };

  const outputs = [
    formatThreeWayDiffHudStats(nonFiniteBase, 'overlay'),
    formatThreeWayDiffHudStats(nonFiniteBase, 'current', 'v2'),
    formatThreeWayDiffHudStats(nonFiniteBase, 'head', 'v1'),
    formatThreeWayDiffHudStats(
      { ...nonFiniteBase, computationMode: 'overlay', deltaTriangles: Number.POSITIVE_INFINITY },
      'overlay'
    ),
    formatThreeWayDiffHudStats(
      { ...nonFiniteBase, computationMode: 'overlay', fallbackReason: 'non_manifold', deltaTriangles: Number.NEGATIVE_INFINITY },
      'overlay',
      'v1 → v2'
    ),
    formatDiffHudStats(nonFiniteBase, 'overlay', 'HEAD'),
  ];

  for (const out of outputs) {
    assert.ok(!out.includes('NaN'), `Leaked NaN: ${out}`);
    assert.ok(!out.includes('Infinity'), `Leaked Infinity: ${out}`);
    assert.ok(!out.includes('∞'), `Leaked ∞: ${out}`);
  }
  assert.equal(outputs[0], '3-Way Diff · +0 / -0 / =0 tris');
  assert.equal(outputs[1], 'After (v2) · 0.0 × 10.0 × 0.0 mm · 0 tris');
  assert.equal(outputs[2], 'Before (v1) · 10.0 × 0.0 × 0.0 mm · 0 tris');
  assert.equal(outputs[3], 'Overlay · 0.0 × 10.0 × 0.0 mm · Δ±0 tris');
});

test('regression I2-C2-D1/D2/D3: handles -0 deltas, decimals > 100 clamping, negative dims, and missing/null size arrays', () => {
  const baseBounds = {
    min: [0, 0, 0] as [number, number, number],
    max: [10, 10, 10] as [number, number, number],
    size: [10, 10, 10] as [number, number, number],
    center: [5, 5, 5] as [number, number, number],
    radius: 8.66,
  };

  // I2-C2-D1: deltaTriangles: -0 must emit "Δ+0 tris", never "Δ+-0 tris"
  const negZeroStats = {
    currentTriangles: -0,
    headTriangles: -0,
    deltaTriangles: -0,
    currentSize: [10, 10, 10] as [number, number, number],
    headSize: [10, 10, 10] as [number, number, number],
    deltaSize: [-0, -0, -0] as [number, number, number],
    combinedBounds: baseBounds,
  };
  for (const mode of ['overlay', 'current', 'head'] as const) {
    const hud = formatDiffHudStats(negZeroStats, mode, 'HEAD');
    assert.ok(hud.includes('Δ+0 tris'), `Expected Δ+0 tris in ${mode}: ${hud}`);
    assert.ok(!hud.includes('+-0'), `Leaked +-0 in ${mode}: ${hud}`);
  }
  const negZeroCsgHud = formatThreeWayDiffHudStats(
    {
      ...negZeroStats,
      computationMode: 'csg3',
      addedTriangles: -0,
      removedTriangles: -0,
      unchangedTriangles: -0,
      netVolumeDeltaMm3: -0,
    },
    'overlay'
  );
  assert.equal(negZeroCsgHud, '3-Way Diff · +0 / -0 / =0 tris · Δvol ±0.0 mm³');

  // I2-C2-D2: formatSignedDelta clamps decimals to [0, 100] and never throws RangeError
  const clampedPos = formatSignedDelta(1, 101);
  assert.equal(clampedPos, `+1.${'0'.repeat(100)}`);
  const clampedNeg = formatSignedDelta(-2.5, 1000);
  assert.equal(clampedNeg, `-2.5${'0'.repeat(99)}`);
  const clampedNanHuge = formatSignedDelta(Number.NaN, 1e9);
  assert.equal(clampedNanHuge, `±0.${'0'.repeat(100)}`);
  const clampedZeroHuge = formatSignedDelta(0, 1e9);
  assert.equal(clampedZeroHuge, `±0.${'0'.repeat(100)}`);

  // I2-C2-D3: negative / tiny negative dimensions clamp to 0.0 (never "-0.0")
  const tinyNegDimStats = {
    currentTriangles: 0,
    headTriangles: 0,
    deltaTriangles: 0,
    currentSize: [-0.001, -0, -5] as [number, number, number],
    headSize: [-0.001, 0, -2] as [number, number, number],
    deltaSize: [0, 0, 0] as [number, number, number],
    combinedBounds: baseBounds,
    computationMode: 'overlay' as const,
  };
  const overlayTinyNeg = formatThreeWayDiffHudStats(tinyNegDimStats, 'overlay');
  const afterTinyNeg = formatThreeWayDiffHudStats(tinyNegDimStats, 'current', 'v1→v2');
  const beforeTinyNeg = formatThreeWayDiffHudStats(tinyNegDimStats, 'head', 'v1→v2');
  const legacyTinyNeg = formatDiffHudStats(tinyNegDimStats, 'overlay', 'HEAD');
  for (const out of [overlayTinyNeg, afterTinyNeg, beforeTinyNeg, legacyTinyNeg]) {
    assert.ok(!out.includes('-0.0'), `Leaked -0.0: ${out}`);
    assert.ok(out.includes('0.0 × 0.0 × 0.0 mm'), `Expected 0.0 × 0.0 × 0.0 mm: ${out}`);
  }

  // I2-C2-D3: missing/null currentSize or headSize never throws TypeError in csg3, overlay, current, head, or legacy formatter
  const partialCsg3 = {
    computationMode: 'csg3',
    addedTriangles: 5,
    removedTriangles: 2,
    unchangedTriangles: 8,
  } as unknown as Parameters<typeof formatThreeWayDiffHudStats>[0];
  assert.equal(
    formatThreeWayDiffHudStats(partialCsg3, 'overlay'),
    '3-Way Diff · +5 / -2 / =8 tris'
  );

  const nullSizesOverlay = {
    currentTriangles: 10,
    headTriangles: 6,
    deltaTriangles: 4,
    currentSize: null,
    headSize: null,
    deltaSize: null,
    combinedBounds: baseBounds,
    computationMode: 'overlay',
  } as unknown as Parameters<typeof formatThreeWayDiffHudStats>[0];
  assert.equal(
    formatThreeWayDiffHudStats(nullSizesOverlay, 'overlay'),
    'Overlay · 0.0 × 0.0 × 0.0 mm · Δ+4 tris'
  );
  assert.equal(
    formatThreeWayDiffHudStats(nullSizesOverlay, 'current'),
    'After · 0.0 × 0.0 × 0.0 mm · 10 tris'
  );
  assert.equal(
    formatThreeWayDiffHudStats(nullSizesOverlay, 'head'),
    'Before · 0.0 × 0.0 × 0.0 mm · 6 tris'
  );
  assert.equal(
    formatDiffHudStats(nullSizesOverlay, 'overlay', 'HEAD'),
    'Diff vs HEAD · 0.0 × 0.0 × 0.0 mm · Δ+4 tris'
  );
});

test('computeTriangleSetMeshDiff partitions unchanged, added, and removed triangles with cyclic invariance and winding sensitivity', () => {
  // 1. Identical meshes -> 100% unchanged, 0 added, 0 removed (0-copy unchanged fast-path)
  const boxA = parseOffMesh(makeBoxOff(0, 0, 0, 10, 10, 10));
  const boxACopy = parseOffMesh(makeBoxOff(0, 0, 0, 10, 10, 10));
  const ident = computeTriangleSetMeshDiff(boxA, boxACopy);
  assert.ok(ident);
  assert.equal(ident.unchangedTriangles, 12);
  assert.equal(ident.addedTriangles, 0);
  assert.equal(ident.removedTriangles, 0);
  assert.equal(ident.unchangedMesh, boxACopy);
  assert.equal(ident.addedMesh, null);
  assert.equal(ident.removedMesh, null);

  // 2. Local protuberance edit (shared base box + raised center boss):
  //    base box's 12 triangles remain unchanged; ONLY the boss triangles appear as added/removed!
  const combineMeshes = (a: ParsedMesh, b: ParsedMesh): ParsedMesh => {
    const positions = new Float32Array(a.positions.length + b.positions.length);
    positions.set(a.positions, 0);
    positions.set(b.positions, a.positions.length);
    const normals = new Float32Array(a.normals.length + b.normals.length);
    normals.set(a.normals, 0);
    normals.set(b.normals, a.normals.length);
    const colors = new Float32Array(a.colors.length + b.colors.length);
    colors.set(a.colors, 0);
    colors.set(b.colors, a.colors.length);
    return {
      positions,
      normals,
      colors,
      edgePositions: new Float32Array(0),
      triangleCount: a.triangleCount + b.triangleCount,
      vertexCount: a.vertexCount + b.vertexCount,
      bounds: computeCombinedBounds(a.bounds, b.bounds),
    };
  };
  const baseShell = parseOffMesh(makeBoxOff(-50, -50, 0, 100, 100, 2));
  const bossV2 = parseOffMesh(makeBoxOff(-5, -5, 2, 10, 10, 10));
  const bossV3 = parseOffMesh(makeBoxOff(-5, -5, 2, 10, 10, 15));
  const modelV2 = combineMeshes(baseShell, bossV2);
  const modelV3 = combineMeshes(baseShell, bossV3);

  const localDiff = computeTriangleSetMeshDiff(modelV2, modelV3);
  assert.ok(localDiff);
  // 12 triangles of baseShell + 2 bottom triangles of boss at z=2 are identical = 14 unchanged!
  assert.equal(localDiff.unchangedTriangles, 14);
  assert.equal(localDiff.addedTriangles, 10);
  assert.equal(localDiff.removedTriangles, 10);
  assert.ok(localDiff.unchangedMesh && localDiff.unchangedMesh.triangleCount === 14);
  assert.ok(localDiff.addedMesh && localDiff.addedMesh.triangleCount === 10);
  assert.ok(localDiff.removedMesh && localDiff.removedMesh.triangleCount === 10);
  assert.ok(localDiff.unchangedMesh.edgePositions.length > 0);
  assert.ok(localDiff.addedMesh.bounds.max[2] >= 16.99);
  assert.ok(localDiff.removedMesh.bounds.max[2] <= 12.01);

  // 3. Cyclic vertex rotation (v0,v1,v2) vs (v1,v2,v0) matches as unchanged,
  //    while reversed winding (v0,v2,v1) is detected as changed (added + removed)
  const triBase = makeRawMesh(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]));
  const triRotated = makeRawMesh(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 0]));
  const triFlipped = makeRawMesh(new Float32Array([0, 0, 0, 0, 10, 0, 10, 0, 0]));

  const rotDiff = computeTriangleSetMeshDiff(triBase, triRotated);
  assert.ok(rotDiff);
  assert.equal(rotDiff.unchangedTriangles, 1);
  assert.equal(rotDiff.addedTriangles, 0);
  assert.equal(rotDiff.removedTriangles, 0);

  const flipDiff = computeTriangleSetMeshDiff(triBase, triFlipped);
  assert.ok(flipDiff);
  assert.equal(flipDiff.unchangedTriangles, 0);
  assert.equal(flipDiff.addedTriangles, 1);
  assert.equal(flipDiff.removedTriangles, 1);

  // 4. Guards: maxTotalTriangles cap & non-finite NaN coordinate return null cleanly
  assert.equal(computeTriangleSetMeshDiff(modelV2, modelV3, { maxTotalTriangles: 10 }), null);
  const nanMesh = makeRawMesh(new Float32Array([Number.NaN, 0, 0, 1, 0, 0, 0, 1, 0]));
  assert.equal(computeTriangleSetMeshDiff(triBase, nanMesh), null);

  // 5. formatSurfaceDiffHudStats formats fallback reason and channel triangle counts cleanly
  const overlayStats = computeThreeWayDiffStats({
    currentMesh: modelV3,
    headMesh: modelV2,
    computationMode: 'overlay',
    fallbackReason: 'csg_failed',
  });
  const surfHud = formatSurfaceDiffHudStats(overlayStats, localDiff, 'overlay', 'v2→v3');
  assert.equal(surfHud, 'Diff v2→v3 (Surface diff fallback: csg-failed) · +10 / -10 / =14 tris');
  const surfBefore = formatSurfaceDiffHudStats(overlayStats, localDiff, 'head', 'v2→v3');
  assert.ok(surfBefore.startsWith('Before (v2→v3)'));
});



