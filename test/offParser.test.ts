// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOffMesh } from '../src/shared/offParser.ts';

test('parseOffMesh parses quads with per-face 0..255 and 0..1 colors, deduplicates edges, and computes bounds & normals', () => {
  const off = `
OFF
# comment line
5 2 0
0 0 0
10 0 0
10 20 0
0 20 0
5 10 10
4 0 1 2 3 255 0 0 255
3 0 1 4 0.0 0.5 1.0
`;

  const mesh = parseOffMesh(off);
  assert.equal(mesh.vertexCount, 5);
  assert.equal(mesh.triangleCount, 3);
  assert.equal(mesh.positions.length, 3 * 9);
  assert.equal(mesh.normals.length, 3 * 9);
  assert.equal(mesh.colors.length, 3 * 12);

  assert.deepEqual(mesh.bounds.min, [0, 0, 0]);
  assert.deepEqual(mesh.bounds.max, [10, 20, 10]);
  assert.deepEqual(mesh.bounds.size, [10, 20, 10]);
  assert.deepEqual(mesh.bounds.center, [5, 10, 5]);

  // First triangle color: red (1, 0, 0, 1)
  assert.equal(mesh.colors[0], 1);
  assert.equal(mesh.colors[1], 0);
  assert.equal(mesh.colors[2], 0);
  assert.equal(mesh.colors[3], 1);

  // Third triangle color: (0, 0.5, 1, 1)
  assert.equal(mesh.colors[24], 0);
  assert.equal(mesh.colors[25], 0.5);
  assert.equal(mesh.colors[26], 1);
  assert.equal(mesh.colors[27], 1);

  // First triangle normal should point +Z (0, 0, 1)
  assert.ok(Math.abs(mesh.normals[0]) < 1e-6);
  assert.ok(Math.abs(mesh.normals[1]) < 1e-6);
  assert.ok(Math.abs(mesh.normals[2] - 1) < 1e-6);

  // Edge (0,1) is shared between quad and triangle -> 4 + 3 - 1 = 6 unique edges * 6 floats
  assert.equal(mesh.edgePositions.length, 6 * 6);
});

test('parseOffMesh supports COFF/NOFF per-vertex attributes and multi-line wrapped headers', () => {
  const coff = `
CNOFF
3
1 0
0 0 0  0 0 1  1.0 0.0 0.0 1.0
4 0 0  0 0 1  0.0 1.0 0.0 1.0
0 3 0  0 0 1  0.0 0.0 1.0 1.0
3 0 1 2
`;
  const mesh = parseOffMesh(coff);
  assert.equal(mesh.vertexCount, 3);
  assert.equal(mesh.triangleCount, 1);
  assert.deepEqual(mesh.bounds.size, [4, 3, 0]);
});

test('parseOffMesh handles integer 0/1 byte colors and skips malformed NaN face indices', () => {
  const off = `
OFF
3 2 0
0 0 0
1 0 0
0 1 0
3 0 1 2 1 0 0 255
3 0 bad 2
`;
  const mesh = parseOffMesh(off);
  // Second face has NaN index -> skipped cleanly
  assert.equal(mesh.triangleCount, 1);
  // Integer syntax `1 0 0 255` -> 1/255 (~0.00392)
  assert.ok(mesh.colors[0] < 0.01);
});

test('parseOffMesh falls back to default OpenSCAD gold color when face has no color tokens', () => {
  const off = `
OFF
3 1 0
0 0 0
1 0 0
0 1 0
3 0 1 2
`;
  const mesh = parseOffMesh(off);
  assert.equal(mesh.triangleCount, 1);
  assert.ok(mesh.colors[0] > 0.9);
  assert.ok(mesh.colors[1] > 0.8);
  assert.ok(mesh.colors[3] === 1);
});

test('parseOffMesh rejects invalid OFF headers', () => {
  assert.throws(() => parseOffMesh('NOT_AN_OFF_FILE\n0 0 0'), /Invalid OFF header/);
});
