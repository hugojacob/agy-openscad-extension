// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCombinedBounds,
  computeDiffStats,
  DIFF_CURRENT_COLOR,
  DIFF_HEAD_COLOR,
  formatDiffHudStats,
  formatSignedDelta,
  isValidGitRef,
  tintMesh,
} from '../src/shared/geometryDiff.ts';
import { parseOffMesh } from '../src/shared/offParser.ts';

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
