// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { ParsedMesh } from './offParser.ts';
import type { BoundingBox, DiffComputationMode, DiffDisplayMode } from './protocol.ts';

export const DIFF_CURRENT_COLOR: [number, number, number, number] = [0.2, 0.82, 0.45, 0.86];
export const DIFF_HEAD_COLOR: [number, number, number, number] = [0.95, 0.28, 0.3, 0.48];
export const DIFF_UNCHANGED_COLOR: [number, number, number, number] = [0.56, 0.6, 0.66, 1.0];
export const DIFF_ADDED_COLOR: [number, number, number, number] = [0.18, 0.82, 0.44, 1.0];
export const DIFF_REMOVED_SOLID_COLOR: [number, number, number, number] = [0.94, 0.28, 0.32, 0.38];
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

export interface ThreeWayDiffStats extends DiffStats {
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedTriangles?: number;
  addedTriangles?: number;
  removedTriangles?: number;
  unchangedVolumeMm3?: number;
  addedVolumeMm3?: number;
  removedVolumeMm3?: number;
  netVolumeDeltaMm3?: number;
}

export interface ThreeWayDiffStatsInput {
  currentMesh: ParsedMesh;
  headMesh: ParsedMesh;
  computationMode: DiffComputationMode;
  unchangedMesh?: ParsedMesh | null;
  addedMesh?: ParsedMesh | null;
  removedMesh?: ParsedMesh | null;
  fallbackReason?: string;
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

/**
 * Computes the enclosed volume (mm³) of a closed manifold ParsedMesh using
 * origin-shifted Float64 signed tetrahedral summation for numerical stability far from origin.
 * Returns 0 for empty, degenerate, or non-finite meshes.
 */
export function computeMeshVolumeMm3(mesh: ParsedMesh): number {
  const pos = mesh.positions;
  if (!pos || pos.length < 9) {
    return 0;
  }

  const ox = pos[0];
  const oy = pos[1];
  const oz = pos[2];
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) {
    return 0;
  }

  let signedVolume6 = 0;
  const limit = pos.length - (pos.length % 9);
  for (let i = 0; i < limit; i += 9) {
    const x0 = pos[i] - ox;
    const y0 = pos[i + 1] - oy;
    const z0 = pos[i + 2] - oz;
    const x1 = pos[i + 3] - ox;
    const y1 = pos[i + 4] - oy;
    const z1 = pos[i + 5] - oz;
    const x2 = pos[i + 6] - ox;
    const y2 = pos[i + 7] - oy;
    const z2 = pos[i + 8] - oz;

    if (
      !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) ||
      !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1) ||
      !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
    ) {
      return 0;
    }

    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    signedVolume6 += x0 * cx + y0 * cy + z0 * cz;
  }

  if (!Number.isFinite(signedVolume6)) {
    return 0;
  }
  const volume = Math.abs(signedVolume6) / 6;
  return volume < 1e-12 ? 0 : volume;
}

export function computeThreeWayDiffStats(input: ThreeWayDiffStatsInput): ThreeWayDiffStats {
  const base = computeDiffStats(input.currentMesh, input.headMesh);

  if (input.computationMode === 'csg3') {
    const unchangedTriangles = input.unchangedMesh ? input.unchangedMesh.triangleCount : 0;
    const addedTriangles = input.addedMesh ? input.addedMesh.triangleCount : 0;
    const removedTriangles = input.removedMesh ? input.removedMesh.triangleCount : 0;
    const unchangedVolumeMm3 = input.unchangedMesh ? computeMeshVolumeMm3(input.unchangedMesh) : 0;
    const addedVolumeMm3 = input.addedMesh ? computeMeshVolumeMm3(input.addedMesh) : 0;
    const removedVolumeMm3 = input.removedMesh ? computeMeshVolumeMm3(input.removedMesh) : 0;
    const rawNet = addedVolumeMm3 - removedVolumeMm3;
    const netVolumeDeltaMm3 = Math.abs(rawNet) < 1e-12 ? 0 : rawNet;

    return {
      ...base,
      computationMode: 'csg3',
      unchangedTriangles,
      addedTriangles,
      removedTriangles,
      unchangedVolumeMm3,
      addedVolumeMm3,
      removedVolumeMm3,
      netVolumeDeltaMm3,
    };
  }

  const trimmedReason = input.fallbackReason?.trim();
  return {
    ...base,
    computationMode: 'overlay',
    ...(trimmedReason ? { fallbackReason: trimmedReason } : {}),
  };
}

export function formatSignedDelta(value: number, decimals = 1): string {
  const safeDecimals = Number.isFinite(decimals)
    ? Math.min(100, Math.max(0, Math.floor(decimals)))
    : 1;
  if (!Number.isFinite(value)) {
    return safeDecimals > 0 ? `±0.${'0'.repeat(safeDecimals)}` : '±0';
  }
  const rounded = Number(value.toFixed(safeDecimals));
  if (Object.is(rounded, -0) || rounded === 0) {
    return safeDecimals > 0 ? `±0.${'0'.repeat(safeDecimals)}` : '±0';
  }
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(safeDecimals)}`;
}

function formatDiffDimMm(value: unknown): string {
  return (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0).toFixed(1);
}

export function formatDiffHudStats(stats: DiffStats, mode: DiffDisplayMode, refLabel = 'HEAD'): string {
  const [sx, sy, sz] = Array.isArray(stats.currentSize) ? stats.currentSize : [0, 0, 0];
  const safeDelta =
    Number.isFinite(stats.deltaTriangles) && stats.deltaTriangles !== 0
      ? stats.deltaTriangles
      : 0;
  const triDelta = safeDelta >= 0 ? `+${safeDelta.toLocaleString()}` : safeDelta.toLocaleString();
  const modeLabel = mode === 'overlay' ? `Diff vs ${refLabel}` : mode === 'current' ? 'After (Working)' : `Before (${refLabel})`;
  return `${modeLabel} · ${formatDiffDimMm(sx)} × ${formatDiffDimMm(sy)} × ${formatDiffDimMm(sz)} mm · Δ${triDelta} tris`;
}

function formatDiffFallbackReason(reason: string): string {
  const cleaned = reason.trim();
  if (cleaned === 'non_manifold') {
    return 'non-manifold';
  }
  return cleaned.replace(/_/g, '-');
}

function formatSignedVolumeDeltaMm3(deltaMm3: number): string {
  const decimals = Math.abs(deltaMm3) >= 100 ? 0 : 1;
  return `${formatSignedDelta(deltaMm3, decimals)} mm³`;
}

function formatDiffTriCount(count: number): string {
  if (!Number.isFinite(count)) {
    return '0';
  }
  const rounded = Math.max(0, Math.round(count));
  return (rounded === 0 ? 0 : rounded).toLocaleString('en-US');
}

export function formatThreeWayDiffHudStats(
  stats: ThreeWayDiffStats,
  mode: DiffDisplayMode = 'overlay',
  rangeLabel?: string
): string {
  const trimmedLabel = rangeLabel?.trim() || '';
  const [cx, cy, cz] = Array.isArray(stats.currentSize) ? stats.currentSize : [0, 0, 0];
  const [hx, hy, hz] = Array.isArray(stats.headSize) ? stats.headSize : [0, 0, 0];

  if (mode === 'current') {
    const label = trimmedLabel ? `After (${trimmedLabel})` : 'After';
    return `${label} · ${formatDiffDimMm(cx)} × ${formatDiffDimMm(cy)} × ${formatDiffDimMm(cz)} mm · ${formatDiffTriCount(stats.currentTriangles)} tris`;
  }

  if (mode === 'head') {
    const label = trimmedLabel ? `Before (${trimmedLabel})` : 'Before';
    return `${label} · ${formatDiffDimMm(hx)} × ${formatDiffDimMm(hy)} × ${formatDiffDimMm(hz)} mm · ${formatDiffTriCount(stats.headTriangles)} tris`;
  }

  if (stats.computationMode === 'csg3') {
    const prefix = trimmedLabel ? `Diff ${trimmedLabel}` : '3-Way Diff';
    const channels = `+${formatDiffTriCount(stats.addedTriangles ?? 0)} / -${formatDiffTriCount(stats.removedTriangles ?? 0)} / =${formatDiffTriCount(stats.unchangedTriangles ?? 0)} tris`;
    const volumeSuffix =
      typeof stats.netVolumeDeltaMm3 === 'number' && Number.isFinite(stats.netVolumeDeltaMm3)
        ? ` · Δvol ${formatSignedVolumeDeltaMm3(stats.netVolumeDeltaMm3)}`
        : '';
    return `${prefix} · ${channels}${volumeSuffix}`;
  }

  const trimmedReason = stats.fallbackReason?.trim() || '';
  let prefix: string;
  if (trimmedReason) {
    const reasonText = formatDiffFallbackReason(trimmedReason);
    prefix = trimmedLabel
      ? `Diff ${trimmedLabel} (Overlay fallback: ${reasonText})`
      : `Overlay fallback (${reasonText})`;
  } else {
    prefix = trimmedLabel ? `Diff ${trimmedLabel} (Overlay)` : 'Overlay';
  }
  return `${prefix} · ${formatDiffDimMm(cx)} × ${formatDiffDimMm(cy)} × ${formatDiffDimMm(cz)} mm · Δ${formatSignedDelta(stats.deltaTriangles, 0)} tris`;
}
