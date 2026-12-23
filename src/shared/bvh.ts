// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { Ray, RaycastHit, Vec3 } from './math3d.ts';

export type ClipPlaneVec4 = readonly [number, number, number, number];

export interface FlatBvh {
  /** Flat node AABBs: 6 floats per node [minX, minY, minZ, maxX, maxY, maxZ] */
  readonly nodeBounds: Float32Array;
  /** Left child index (>=0 for internal) OR negative-(startOffset + 1) for leaf */
  readonly nodeLeftOrStart: Int32Array;
  /** Right child index (for internal) OR triangle count (for leaf) */
  readonly nodeRightOrCount: Int32Array;
  /** Reordered triangle indices referencing positions[triIdx * 9] */
  readonly triIndices: Int32Array;
  readonly nodeCount: number;
  readonly triangleCount: number;
  readonly maxDepthReached: number;
}

export interface FlatBvhRaycastOptions {
  readonly clipPlane?: ClipPlaneVec4 | null;
  /** Optional in-loop hit filter (e.g. exit-face filtering for wall thickness) */
  readonly acceptHit?: (
    triangleIndex: number,
    distance: number,
    point: Vec3,
    geometricNormal: Vec3
  ) => boolean;
}

export const BVH_DEFAULT_LEAF_SIZE = 32;
export const BVH_DEFAULT_MAX_DEPTH = 32;
export const BVH_LAZY_THRESHOLD_TRIANGLES = 2_000;
export const BVH_HOVER_MAX_TRIANGLES = 250_000;

/**
 * Builds a flat typed-array binary midpoint BVH over a triangle position buffer.
 * Enforces `maxDepth = 32` to guarantee termination on degenerate identical-centroid meshes.
 */
export function buildFlatBvh(
  positions: Float32Array,
  leafSize = BVH_DEFAULT_LEAF_SIZE,
  maxDepth = BVH_DEFAULT_MAX_DEPTH
): FlatBvh {
  const triCount = Math.floor(positions.length / 9);
  if (triCount <= 0) {
    return {
      nodeBounds: new Float32Array(0),
      nodeLeftOrStart: new Int32Array(0),
      nodeRightOrCount: new Int32Array(0),
      triIndices: new Int32Array(0),
      nodeCount: 0,
      triangleCount: 0,
      maxDepthReached: 0,
    };
  }

  const safeLeaf = Math.max(1, Math.floor(leafSize));
  const safeMaxDepth = Math.max(1, Math.min(60, Math.floor(maxDepth)));

  // Precompute per-triangle bounds and centroids
  const triBounds = new Float32Array(triCount * 6);
  const centroids = new Float32Array(triCount * 3);
  const triIndices = new Int32Array(triCount);

  for (let t = 0; t < triCount; t++) {
    triIndices[t] = t;
    const p = t * 9;
    const x0 = positions[p], y0 = positions[p + 1], z0 = positions[p + 2];
    const x1 = positions[p + 3], y1 = positions[p + 4], z1 = positions[p + 5];
    const x2 = positions[p + 6], y2 = positions[p + 7], z2 = positions[p + 8];

    const tb = t * 6;
    triBounds[tb] = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    triBounds[tb + 1] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    triBounds[tb + 2] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    triBounds[tb + 3] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    triBounds[tb + 4] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    triBounds[tb + 5] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);

    const cb = t * 3;
    centroids[cb] = (x0 + x1 + x2) / 3;
    centroids[cb + 1] = (y0 + y1 + y2) / 3;
    centroids[cb + 2] = (z0 + z1 + z2) / 3;
  }

  // Max nodes for a binary tree with N triangles is 2N - 1
  const maxNodes = Math.max(1, triCount * 2);
  const nodeBounds = new Float32Array(maxNodes * 6);
  const nodeLeftOrStart = new Int32Array(maxNodes);
  const nodeRightOrCount = new Int32Array(maxNodes);
  let nodeCount = 0;
  let maxDepthReached = 0;

  const buildNode = (start: number, count: number, depth: number): number => {
    const nodeIdx = nodeCount++;
    if (depth > maxDepthReached) {
      maxDepthReached = depth;
    }

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < start + count; i++) {
      const ti = triIndices[i];
      const tb = ti * 6;
      if (triBounds[tb] < minX) minX = triBounds[tb];
      if (triBounds[tb + 1] < minY) minY = triBounds[tb + 1];
      if (triBounds[tb + 2] < minZ) minZ = triBounds[tb + 2];
      if (triBounds[tb + 3] > maxX) maxX = triBounds[tb + 3];
      if (triBounds[tb + 4] > maxY) maxY = triBounds[tb + 4];
      if (triBounds[tb + 5] > maxZ) maxZ = triBounds[tb + 5];

      const cb = ti * 3;
      const cx = centroids[cb], cy = centroids[cb + 1], cz = centroids[cb + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const nb = nodeIdx * 6;
    nodeBounds[nb] = minX;
    nodeBounds[nb + 1] = minY;
    nodeBounds[nb + 2] = minZ;
    nodeBounds[nb + 3] = maxX;
    nodeBounds[nb + 4] = maxY;
    nodeBounds[nb + 5] = maxZ;

    if (count <= safeLeaf || depth >= safeMaxDepth) {
      nodeLeftOrStart[nodeIdx] = -(start + 1);
      nodeRightOrCount[nodeIdx] = count;
      return nodeIdx;
    }

    const extX = cMaxX - cMinX;
    const extY = cMaxY - cMinY;
    const extZ = cMaxZ - cMinZ;
    let axis = 0;
    let extent = extX;
    if (extY > extent) {
      axis = 1;
      extent = extY;
    }
    if (extZ > extent) {
      axis = 2;
      extent = extZ;
    }

    let mid = start;
    if (extent <= 1e-12) {
      // Degenerate identical-centroid cluster: make a leaf immediately
      nodeLeftOrStart[nodeIdx] = -(start + 1);
      nodeRightOrCount[nodeIdx] = count;
      return nodeIdx;
    } else {
      const splitVal =
        axis === 0
          ? (cMinX + cMaxX) * 0.5
          : axis === 1
            ? (cMinY + cMaxY) * 0.5
            : (cMinZ + cMaxZ) * 0.5;
      let left = start;
      let right = start + count - 1;
      while (left <= right) {
        if (centroids[triIndices[left] * 3 + axis] < splitVal) {
          left++;
        } else {
          const tmp = triIndices[left];
          triIndices[left] = triIndices[right];
          triIndices[right] = tmp;
          right--;
        }
      }
      mid = left;
      if (mid === start || mid === start + count) {
        mid = start + (count >> 1);
      }
    }

    const leftChild = buildNode(start, mid - start, depth + 1);
    const rightChild = buildNode(mid, start + count - mid, depth + 1);
    nodeLeftOrStart[nodeIdx] = leftChild;
    nodeRightOrCount[nodeIdx] = rightChild;
    return nodeIdx;
  };

  buildNode(0, triCount, 0);

  return {
    nodeBounds: nodeBounds.subarray(0, nodeCount * 6),
    nodeLeftOrStart: nodeLeftOrStart.subarray(0, nodeCount),
    nodeRightOrCount: nodeRightOrCount.subarray(0, nodeCount),
    triIndices,
    nodeCount,
    triangleCount: triCount,
    maxDepthReached,
  };
}

function bvhRayIntersectsAabb(
  ox: number,
  oy: number,
  oz: number,
  invDx: number,
  invDy: number,
  invDz: number,
  bounds: Float32Array,
  offset: number,
  maxT: number
): number {
  const tx1 = (bounds[offset] - ox) * invDx;
  const tx2 = (bounds[offset + 3] - ox) * invDx;
  let tMin = tx1 < tx2 ? tx1 : tx2;
  let tMax = tx1 > tx2 ? tx1 : tx2;

  const ty1 = (bounds[offset + 1] - oy) * invDy;
  const ty2 = (bounds[offset + 4] - oy) * invDy;
  const tyMin = ty1 < ty2 ? ty1 : ty2;
  const tyMax = ty1 > ty2 ? ty1 : ty2;
  if (tyMin > tMin) tMin = tyMin;
  if (tyMax < tMax) tMax = tyMax;

  const tz1 = (bounds[offset + 2] - oz) * invDz;
  const tz2 = (bounds[offset + 5] - oz) * invDz;
  const tzMin = tz1 < tz2 ? tz1 : tz2;
  const tzMax = tz1 > tz2 ? tz1 : tz2;
  if (tzMin > tMin) tMin = tzMin;
  if (tzMax < tMax) tMax = tzMax;

  if (tMax < 0 || tMin > tMax || tMin > maxT) {
    return Infinity;
  }
  return tMin >= 0 ? tMin : 0;
}

/**
 * Raycasts against a FlatBvh using a fixed 64-entry iterative stack with
 * nearest-child ordering, optional clipPlane filtering, and optional in-loop hit filter.
 */
export function raycastFlatBvh(
  ray: Ray,
  positions: Float32Array,
  bvh: FlatBvh,
  options?: FlatBvhRaycastOptions
): RaycastHit | null {
  if (bvh.nodeCount <= 0) {
    return null;
  }

  const EPS = 1e-7;
  const ox = ray.origin[0], oy = ray.origin[1], oz = ray.origin[2];
  const dx = ray.direction[0], dy = ray.direction[1], dz = ray.direction[2];
  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : (dx >= 0 ? 1e12 : -1e12);
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy >= 0 ? 1e12 : -1e12);
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz >= 0 ? 1e12 : -1e12);

  const clip = options?.clipPlane ?? null;
  const acceptHit = options?.acceptHit;

  const { nodeBounds, nodeLeftOrStart, nodeRightOrCount, triIndices } = bvh;
  const rootDist = bvhRayIntersectsAabb(ox, oy, oz, invDx, invDy, invDz, nodeBounds, 0, Infinity);
  if (!Number.isFinite(rootDist)) {
    return null;
  }

  const stack = new Int32Array(64);
  let stackPtr = 0;
  stack[stackPtr++] = 0;

  let closestT = Infinity;
  let hitTri = -1;
  let hitNormal: Vec3 = [0, 0, 1];

  while (stackPtr > 0) {
    const nodeIdx = stack[--stackPtr];
    const leftOrStart = nodeLeftOrStart[nodeIdx];

    if (leftOrStart < 0) {
      const start = -leftOrStart - 1;
      const count = nodeRightOrCount[nodeIdx];
      for (let i = start; i < start + count; i++) {
        const triIdx = triIndices[i];
        const base = triIdx * 9;
        const v0x = positions[base], v0y = positions[base + 1], v0z = positions[base + 2];
        const e1x = positions[base + 3] - v0x;
        const e1y = positions[base + 4] - v0y;
        const e1z = positions[base + 5] - v0z;
        const e2x = positions[base + 6] - v0x;
        const e2y = positions[base + 7] - v0y;
        const e2z = positions[base + 8] - v0z;

        const hx = dy * e2z - dz * e2y;
        const hy = dz * e2x - dx * e2z;
        const hz = dx * e2y - dy * e2x;

        const a = e1x * hx + e1y * hy + e1z * hz;
        if (a > -EPS && a < EPS) continue;

        const f = 1.0 / a;
        const sx = ox - v0x;
        const sy = oy - v0y;
        const sz = oz - v0z;
        const u = f * (sx * hx + sy * hy + sz * hz);
        if (u < 0.0 || u > 1.0) continue;

        const qx = sy * e1z - sz * e1y;
        const qy = sz * e1x - sx * e1z;
        const qz = sx * e1y - sy * e1x;
        const v = f * (dx * qx + dy * qy + dz * qz);
        if (v < 0.0 || u + v > 1.0) continue;

        const dist = f * (e2x * qx + e2y * qy + e2z * qz);
        if (dist <= EPS || dist >= closestT) continue;

        const px = ox + dx * dist;
        const py = oy + dy * dist;
        const pz = oz + dz * dist;

        if (clip && clip[0] * px + clip[1] * py + clip[2] * pz + clip[3] < 0) {
          continue;
        }

        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        const nLen = Math.hypot(nx, ny, nz);
        const gn: Vec3 = nLen > 1e-12 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 0, 1];

        if (acceptHit && !acceptHit(triIdx, dist, [px, py, pz], gn)) {
          continue;
        }

        closestT = dist;
        hitTri = triIdx;
        hitNormal = gn;
      }
      continue;
    }

    const leftChild = leftOrStart;
    const rightChild = nodeRightOrCount[nodeIdx];
    const dLeft = bvhRayIntersectsAabb(
      ox, oy, oz, invDx, invDy, invDz, nodeBounds, leftChild * 6, closestT
    );
    const dRight = bvhRayIntersectsAabb(
      ox, oy, oz, invDx, invDy, invDz, nodeBounds, rightChild * 6, closestT
    );

    if (Number.isFinite(dLeft) && Number.isFinite(dRight)) {
      // Push farther child first so nearer child is popped first
      if (dLeft <= dRight) {
        if (stackPtr < 64) stack[stackPtr++] = rightChild;
        if (stackPtr < 64) stack[stackPtr++] = leftChild;
      } else {
        if (stackPtr < 64) stack[stackPtr++] = leftChild;
        if (stackPtr < 64) stack[stackPtr++] = rightChild;
      }
    } else if (Number.isFinite(dLeft)) {
      if (stackPtr < 64) stack[stackPtr++] = leftChild;
    } else if (Number.isFinite(dRight)) {
      if (stackPtr < 64) stack[stackPtr++] = rightChild;
    }
  }

  if (hitTri < 0) {
    return null;
  }

  const b = hitTri * 9;
  const v0: Vec3 = [positions[b], positions[b + 1], positions[b + 2]];
  const v1: Vec3 = [positions[b + 3], positions[b + 4], positions[b + 5]];
  const v2: Vec3 = [positions[b + 6], positions[b + 7], positions[b + 8]];
  const isFrontFace = dx * hitNormal[0] + dy * hitNormal[1] + dz * hitNormal[2] < 0;

  return {
    point: [ox + dx * closestT, oy + dy * closestT, oz + dz * closestT],
    distance: closestT,
    triangleIndex: hitTri,
    triVertices: [v0, v1, v2],
    geometricNormal: hitNormal,
    isFrontFace,
  };
}
