// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BVH_DEFAULT_MAX_DEPTH,
  buildFlatBvh,
  raycastFlatBvh,
} from '../src/shared/bvh.ts';
import { raycastMesh, vec3Normalize, type Ray } from '../src/shared/math3d.ts';

function appendBoxTriangles(
  out: number[],
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number
): void {
  const pushQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number]
  ) => {
    out.push(...a, ...b, ...c, ...a, ...c, ...d);
  };
  pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]); // +Z
  pushQuad([x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]); // -Z
  pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]); // -Y
  pushQuad([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]); // +Y
  pushQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]); // +X
  pushQuad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]); // -X
}

describe('Flat Binary Midpoint BVH (src/shared/bvh.ts)', () => {
  it('matches linear raycastMesh() identically across a multi-box scene', () => {
    const pos: number[] = [];
    for (let ix = 0; ix < 6; ix++) {
      for (let iy = 0; iy < 6; iy++) {
        appendBoxTriangles(
          pos,
          ix * 12,
          iy * 12,
          0,
          ix * 12 + 8,
          iy * 12 + 8,
          6 + ((ix + iy) % 4) * 3
        );
      }
    }
    const positions = new Float32Array(pos);
    const bvh = buildFlatBvh(positions, 4, BVH_DEFAULT_MAX_DEPTH);
    assert.equal(bvh.triangleCount, positions.length / 9);
    assert.ok(bvh.nodeCount > 1);
    assert.ok(bvh.maxDepthReached <= BVH_DEFAULT_MAX_DEPTH);

    const rays: Ray[] = [
      { origin: [3.2, 4.7, 50], direction: [0, 0, -1] },
      { origin: [4, 4, 50], direction: [0, 0, -1] }, // exact quad diagonal tie
      { origin: [-20, 28, 5], direction: [1, 0, 0] },
      { origin: [100, 100, 100], direction: vec3Normalize([-1, -1, -1]) },
      { origin: [30, -20, 4], direction: [0, 1, 0] },
      { origin: [30, 30, 50], direction: [0, 0, 1] }, // miss
    ];

    for (const ray of rays) {
      const linear = raycastMesh(ray, positions);
      const accel = raycastFlatBvh(ray, positions, bvh);
      if (!linear) {
        assert.equal(accel, null);
      } else {
        assert.ok(accel, 'BVH missed a ray that linear raycastMesh hit');
        assert.ok(Math.abs(accel.distance - linear.distance) < 1e-5);
        assert.ok(Math.abs(accel.point[0] - linear.point[0]) < 1e-5);
        assert.ok(Math.abs(accel.point[1] - linear.point[1]) < 1e-5);
        assert.ok(Math.abs(accel.point[2] - linear.point[2]) < 1e-5);
      }
    }
  });

  it('terminates cleanly on degenerate identical-centroid meshes without exceeding maxDepth', () => {
    // 200 co-located triangles sharing the exact same centroid (0, 0, 0)
    const pos: number[] = [];
    for (let i = 0; i < 200; i++) {
      const angle = (i / 200) * Math.PI * 2;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      pos.push(
        c, s, 0,
        -0.5 * c - 0.866 * s, -0.5 * s + 0.866 * c, 0,
        -0.5 * c + 0.866 * s, -0.5 * s - 0.866 * c, 0
      );
    }
    const positions = new Float32Array(pos);
    const bvh = buildFlatBvh(positions, 4, BVH_DEFAULT_MAX_DEPTH);
    assert.equal(bvh.triangleCount, 200);
    assert.ok(bvh.maxDepthReached <= BVH_DEFAULT_MAX_DEPTH);

    const hit = raycastFlatBvh({ origin: [0, 0, 5], direction: [0, 0, -1] }, positions, bvh);
    assert.ok(hit);
    assert.ok(Math.abs(hit.distance - 5) < 1e-5);
  });

  it('honors optional clipPlane and in-loop acceptHit filtering', () => {
    const pos: number[] = [];
    appendBoxTriangles(pos, 0, 0, 0, 10, 10, 10);
    const positions = new Float32Array(pos);
    const bvh = buildFlatBvh(positions, 2);

    // Clip away everything with z > 5: plane (0, 0, -1, 5) keeps z <= 5
    const ray: Ray = { origin: [5, 5, 20], direction: [0, 0, -1] };
    const clippedHit = raycastFlatBvh(ray, positions, bvh, {
      clipPlane: [0, 0, -1, 5],
    });
    assert.ok(clippedHit);
    // Top face at z=10 is clipped, so ray hits bottom face at z=0
    assert.ok(Math.abs(clippedHit.point[2] - 0) < 1e-4);

    // In-loop acceptHit skipping front faces accepts only exit face
    const exitOnly = raycastFlatBvh(ray, positions, bvh, {
      acceptHit: (_tri, _dist, _pt, gn) => gn[2] < -0.5,
    });
    assert.ok(exitOnly);
    assert.ok(Math.abs(exitOnly.point[2] - 0) < 1e-4);
  });
});
