// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { ParsedMesh } from './offParser.ts';
import type { BoundingBox, DiffDisplayMode } from './protocol.ts';

export const DIFF_CURRENT_COLOR: [number, number, number, number] = [0.2, 0.82, 0.45, 0.86];
export const DIFF_HEAD_COLOR: [number, number, number, number] = [0.95, 0.28, 0.3, 0.48];
export const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^-]+$/;

export interface DiffStats {
  currentTriangles: number;
  headTriangles: number;
  deltaTriangles: number;
  currentSize: [number, number, number];
  headSize: [number, number, number];
  deltaSize: [number, number, number];
  combinedBounds: BoundingBox;
}

export function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || trimmed.includes('@{')) {
    return false;
  }
  return SAFE_GIT_REF_RE.test(trimmed);
}

/**
 * Returns a lightweight copy of a ParsedMesh whose per-vertex colors are uniformly tinted
 * with the provided RGBA color (geometry/normal/edge arrays are shared without copying).
 */
export function tintMesh(
  mesh: ParsedMesh,
  rgba: readonly [number, number, number, number]
): ParsedMesh {
  const vertexCount = mesh.positions.length / 3;
  const colors = new Float32Array(vertexCount * 4);
  const [r, g, b, a] = rgba;
  for (let i = 0; i < vertexCount; i++) {
    const base = i * 4;
    colors[base] = r;
    colors[base + 1] = g;
    colors[base + 2] = b;
    colors[base + 3] = a;
  }
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    colors,
    edgePositions: mesh.edgePositions,
    triangleCount: mesh.triangleCount,
    vertexCount: mesh.vertexCount,
    bounds: mesh.bounds,
  };
}

/**
 * Computes the union bounding box of two 3D bounding boxes so camera framing
 * comfortably encompasses both Before (HEAD) and After (Working) geometry.
 */
export function computeCombinedBounds(a: BoundingBox, b: BoundingBox): BoundingBox {
  const minX = Math.min(a.min[0], b.min[0]);
  const minY = Math.min(a.min[1], b.min[1]);
  const minZ = Math.min(a.min[2], b.min[2]);
  const maxX = Math.max(a.max[0], b.max[0]);
  const maxY = Math.max(a.max[1], b.max[1]);
  const maxZ = Math.max(a.max[2], b.max[2]);

  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(Math.hypot(sx, sy, sz) * 0.5, 1e-3);

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [sx, sy, sz],
    center: [cx, cy, cz],
    radius,
  };
}

export function computeDiffStats(currentMesh: ParsedMesh, headMesh: ParsedMesh): DiffStats {
  const currentSize: [number, number, number] = [...currentMesh.bounds.size];
  const headSize: [number, number, number] = [...headMesh.bounds.size];
  const deltaSize: [number, number, number] = [
    currentSize[0] - headSize[0],
    currentSize[1] - headSize[1],
    currentSize[2] - headSize[2],
  ];
  return {
    currentTriangles: currentMesh.triangleCount,
    headTriangles: headMesh.triangleCount,
    deltaTriangles: currentMesh.triangleCount - headMesh.triangleCount,
    currentSize,
    headSize,
    deltaSize,
    combinedBounds: computeCombinedBounds(currentMesh.bounds, headMesh.bounds),
  };
}

export function formatSignedDelta(value: number, decimals = 1): string {
  const rounded = Number(value.toFixed(decimals));
  if (Object.is(rounded, -0) || rounded === 0) {
    return decimals > 0 ? `±0.${'0'.repeat(decimals)}` : '±0';
  }
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(decimals)}`;
}

export function formatDiffHudStats(stats: DiffStats, mode: DiffDisplayMode, refLabel = 'HEAD'): string {
  const [sx, sy, sz] = stats.currentSize;
  const triDelta = stats.deltaTriangles >= 0 ? `+${stats.deltaTriangles.toLocaleString()}` : stats.deltaTriangles.toLocaleString();
  const modeLabel = mode === 'overlay' ? `Diff vs ${refLabel}` : mode === 'current' ? 'After (Working)' : `Before (${refLabel})`;
  return `${modeLabel} · ${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · Δ${triDelta} tris`;
}
