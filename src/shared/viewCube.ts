// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { vec3Cross, vec3Dot, vec3Length, vec3Normalize, type Ray, type Vec3 } from './math3d.ts';
import type { CameraPreset } from './protocol.ts';

export type ViewCubeFaceId = 'front' | 'right' | 'back' | 'left' | 'top' | 'bottom';
export type ViewCubeRegionKind = 'face' | 'edge' | 'corner';
export type ViewCubeTier = 'standard' | 'compact' | 'micro';

export type ViewCubeRegionId =
  | ViewCubeFaceId
  | 'edge-top-front'
  | 'edge-top-right'
  | 'edge-top-back'
  | 'edge-top-left'
  | 'edge-front-right'
  | 'edge-back-right'
  | 'edge-back-left'
  | 'edge-front-left'
  | 'edge-bot-front'
  | 'edge-bot-right'
  | 'edge-bot-back'
  | 'edge-bot-left'
  | 'corner-top-front-right'
  | 'corner-top-back-right'
  | 'corner-top-back-left'
  | 'corner-top-front-left'
  | 'corner-bot-front-right'
  | 'corner-bot-back-right'
  | 'corner-bot-back-left'
  | 'corner-bot-front-left';

export interface ViewCubeRegion {
  readonly id: ViewCubeRegionId;
  readonly label: string;
  readonly theta: number;
  readonly phi: number;
  readonly kind: ViewCubeRegionKind;
  readonly preset?: CameraPreset;
}

export interface ViewCubeFaceTopology {
  readonly id: ViewCubeFaceId;
  readonly cls: string;
  readonly text: string;
  readonly shortText: string;
  readonly normal: Vec3;
  /** Row-major 3x3 region grid (top-left to bottom-right) covering 100% of face area */
  readonly grid: readonly [
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
    ViewCubeRegionId,
  ];
}

export interface ViewCubeCameraBasis {
  readonly forward: Vec3;
  readonly back: Vec3;
  readonly right: Vec3;
  readonly up: Vec3;
}

export interface ViewCubeTriadAxisProjection {
  readonly id: 'x' | 'y' | 'z';
  readonly label: 'X' | 'Y' | 'Z';
  readonly color: string;
  readonly x2: number;
  readonly y2: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly depth: number;
  readonly opacity: number;
}

export interface ViewCubeHit {
  readonly faceId: ViewCubeFaceId;
  readonly regionId: ViewCubeRegionId;
  readonly region: ViewCubeRegion;
  readonly u: number;
  readonly v: number;
  readonly distance: number;
}

export const VIEWCUBE_POLE_EPS = 0.005;
export const VIEWCUBE_ISO_PHI = Math.PI * 0.32;
export const VIEWCUBE_ISO_BOT_PHI = Math.PI - VIEWCUBE_ISO_PHI;
/** Matches CSS 3x3 face grid (22% | 56% | 22%): half-width 0.5 - 0.22 = 0.28 */
export const VIEWCUBE_EDGE_THRESHOLD = 0.28;
/** Polar angle band (radians from +Z or -Z pole) in which 90-degree pole roll arrows activate */
export const VIEWCUBE_POLE_ROLL_THRESHOLD = 0.22;

const VC_PI = Math.PI;
const VC_HALF_PI = Math.PI * 0.5;
const VC_LIGHT_DIR: Vec3 = vec3Normalize([0.4, -0.5, 0.78]);

export const VIEWCUBE_REGIONS: Readonly<Record<ViewCubeRegionId, ViewCubeRegion>> = {
  // 6 Cardinal Faces
  top: { id: 'top', label: 'TOP (+Z)', theta: -VC_HALF_PI, phi: VIEWCUBE_POLE_EPS, kind: 'face', preset: 'top' },
  bottom: { id: 'bottom', label: 'BOTTOM (-Z)', theta: -VC_HALF_PI, phi: VC_PI - VIEWCUBE_POLE_EPS, kind: 'face', preset: 'bottom' },
  front: { id: 'front', label: 'FRONT (-Y)', theta: -VC_HALF_PI, phi: VC_HALF_PI, kind: 'face', preset: 'front' },
  back: { id: 'back', label: 'BACK (+Y)', theta: VC_HALF_PI, phi: VC_HALF_PI, kind: 'face', preset: 'back' },
  right: { id: 'right', label: 'RIGHT (+X)', theta: 0, phi: VC_HALF_PI, kind: 'face', preset: 'right' },
  left: { id: 'left', label: 'LEFT (-X)', theta: VC_PI, phi: VC_HALF_PI, kind: 'face', preset: 'left' },

  // 12 Beveled 45-degree Edges
  'edge-top-front': { id: 'edge-top-front', label: 'TOP-FRONT (45°)', theta: -VC_HALF_PI, phi: VC_PI * 0.25, kind: 'edge' },
  'edge-top-right': { id: 'edge-top-right', label: 'TOP-RIGHT (45°)', theta: 0, phi: VC_PI * 0.25, kind: 'edge' },
  'edge-top-back': { id: 'edge-top-back', label: 'TOP-BACK (45°)', theta: VC_HALF_PI, phi: VC_PI * 0.25, kind: 'edge' },
  'edge-top-left': { id: 'edge-top-left', label: 'TOP-LEFT (45°)', theta: VC_PI, phi: VC_PI * 0.25, kind: 'edge' },
  'edge-front-right': { id: 'edge-front-right', label: 'FRONT-RIGHT (45°)', theta: -VC_PI * 0.25, phi: VC_HALF_PI, kind: 'edge' },
  'edge-back-right': { id: 'edge-back-right', label: 'BACK-RIGHT (45°)', theta: VC_PI * 0.25, phi: VC_HALF_PI, kind: 'edge' },
  'edge-back-left': { id: 'edge-back-left', label: 'BACK-LEFT (45°)', theta: VC_PI * 0.75, phi: VC_HALF_PI, kind: 'edge' },
  'edge-front-left': { id: 'edge-front-left', label: 'FRONT-LEFT (45°)', theta: -VC_PI * 0.75, phi: VC_HALF_PI, kind: 'edge' },
  'edge-bot-front': { id: 'edge-bot-front', label: 'BOT-FRONT (45°)', theta: -VC_HALF_PI, phi: VC_PI * 0.75, kind: 'edge' },
  'edge-bot-right': { id: 'edge-bot-right', label: 'BOT-RIGHT (45°)', theta: 0, phi: VC_PI * 0.75, kind: 'edge' },
  'edge-bot-back': { id: 'edge-bot-back', label: 'BOT-BACK (45°)', theta: VC_HALF_PI, phi: VC_PI * 0.75, kind: 'edge' },
  'edge-bot-left': { id: 'edge-bot-left', label: 'BOT-LEFT (45°)', theta: VC_PI, phi: VC_PI * 0.75, kind: 'edge' },

  // 8 Isometric Octant Corners
  'corner-top-front-right': {
    id: 'corner-top-front-right',
    label: 'ISO: TOP-FRONT-RIGHT',
    theta: -VC_PI * 0.25,
    phi: VIEWCUBE_ISO_PHI,
    kind: 'corner',
    preset: 'iso',
  },
  'corner-top-back-right': {
    id: 'corner-top-back-right',
    label: 'ISO: TOP-BACK-RIGHT',
    theta: VC_PI * 0.25,
    phi: VIEWCUBE_ISO_PHI,
    kind: 'corner',
  },
  'corner-top-back-left': {
    id: 'corner-top-back-left',
    label: 'ISO: TOP-BACK-LEFT',
    theta: VC_PI * 0.75,
    phi: VIEWCUBE_ISO_PHI,
    kind: 'corner',
  },
  'corner-top-front-left': {
    id: 'corner-top-front-left',
    label: 'ISO: TOP-FRONT-LEFT',
    theta: -VC_PI * 0.75,
    phi: VIEWCUBE_ISO_PHI,
    kind: 'corner',
  },
  'corner-bot-front-right': {
    id: 'corner-bot-front-right',
    label: 'ISO: BOT-FRONT-RIGHT',
    theta: -VC_PI * 0.25,
    phi: VIEWCUBE_ISO_BOT_PHI,
    kind: 'corner',
  },
  'corner-bot-back-right': {
    id: 'corner-bot-back-right',
    label: 'ISO: BOT-BACK-RIGHT',
    theta: VC_PI * 0.25,
    phi: VIEWCUBE_ISO_BOT_PHI,
    kind: 'corner',
  },
  'corner-bot-back-left': {
    id: 'corner-bot-back-left',
    label: 'ISO: BOT-BACK-LEFT',
    theta: VC_PI * 0.75,
    phi: VIEWCUBE_ISO_BOT_PHI,
    kind: 'corner',
  },
  'corner-bot-front-left': {
    id: 'corner-bot-front-left',
    label: 'ISO: BOT-FRONT-LEFT',
    theta: -VC_PI * 0.75,
    phi: VIEWCUBE_ISO_BOT_PHI,
    kind: 'corner',
  },
};

export const VIEWCUBE_PRESET_TO_REGION: Readonly<Record<CameraPreset, ViewCubeRegionId>> = {
  iso: 'corner-top-front-right',
  top: 'top',
  front: 'front',
  right: 'right',
  left: 'left',
  back: 'back',
  bottom: 'bottom',
};

export const VIEWCUBE_FACE_TOPOLOGY: readonly ViewCubeFaceTopology[] = [
  {
    id: 'front',
    cls: 'vc-face-front',
    text: 'FRONT',
    shortText: 'F',
    normal: [0, -1, 0],
    grid: [
      'corner-top-front-left', 'edge-top-front', 'corner-top-front-right',
      'edge-front-left',       'front',          'edge-front-right',
      'corner-bot-front-left', 'edge-bot-front', 'corner-bot-front-right',
    ],
  },
  {
    id: 'right',
    cls: 'vc-face-right',
    text: 'RIGHT',
    shortText: 'R',
    normal: [1, 0, 0],
    grid: [
      'corner-top-front-right', 'edge-top-right', 'corner-top-back-right',
      'edge-front-right',       'right',          'edge-back-right',
      'corner-bot-front-right', 'edge-bot-right', 'corner-bot-back-right',
    ],
  },
  {
    id: 'back',
    cls: 'vc-face-back',
    text: 'BACK',
    shortText: 'Bk',
    normal: [0, 1, 0],
    grid: [
      'corner-top-back-right', 'edge-top-back', 'corner-top-back-left',
      'edge-back-right',       'back',          'edge-back-left',
      'corner-bot-back-right', 'edge-bot-back', 'corner-bot-back-left',
    ],
  },
  {
    id: 'left',
    cls: 'vc-face-left',
    text: 'LEFT',
    shortText: 'L',
    normal: [-1, 0, 0],
    grid: [
      'corner-top-back-left', 'edge-top-left', 'corner-top-front-left',
      'edge-back-left',       'left',          'edge-front-left',
      'corner-bot-back-left', 'edge-bot-left', 'corner-bot-front-left',
    ],
  },
  {
    id: 'top',
    cls: 'vc-face-top',
    text: 'TOP',
    shortText: 'T',
    normal: [0, 0, 1],
    grid: [
      'corner-top-back-left',  'edge-top-back',  'corner-top-back-right',
      'edge-top-left',         'top',            'edge-top-right',
      'corner-top-front-left', 'edge-top-front', 'corner-top-front-right',
    ],
  },
  {
    id: 'bottom',
    cls: 'vc-face-bottom',
    text: 'BOT',
    shortText: 'B',
    normal: [0, 0, -1],
    grid: [
      'corner-bot-front-left', 'edge-bot-front', 'corner-bot-front-right',
      'edge-bot-left',         'bottom',         'edge-bot-right',
      'corner-bot-back-left',  'edge-bot-back',  'corner-bot-back-right',
    ],
  },
];

const VC_FACE_BY_ID: Readonly<Record<ViewCubeFaceId, ViewCubeFaceTopology>> = {
  front: VIEWCUBE_FACE_TOPOLOGY[0],
  right: VIEWCUBE_FACE_TOPOLOGY[1],
  back: VIEWCUBE_FACE_TOPOLOGY[2],
  left: VIEWCUBE_FACE_TOPOLOGY[3],
  top: VIEWCUBE_FACE_TOPOLOGY[4],
  bottom: VIEWCUBE_FACE_TOPOLOGY[5],
};

/**
 * Computes the Z-up orthonormal camera basis matching OrbitCamera(theta, phi).
 */
export function vcComputeCameraBasis(theta: number, phi: number): ViewCubeCameraBasis {
  const safePhi = Math.max(VIEWCUBE_POLE_EPS, Math.min(VC_PI - VIEWCUBE_POLE_EPS, phi));
  const sinPhi = Math.sin(safePhi);
  const back: Vec3 = [sinPhi * Math.cos(theta), sinPhi * Math.sin(theta), Math.cos(safePhi)];
  const forward: Vec3 = [-back[0], -back[1], -back[2]];
  let right = vec3Cross(forward, [0, 0, 1]);
  if (vec3Length(right) < 1e-6) {
    right = [1, 0, 0];
  } else {
    right = vec3Normalize(right);
  }
  const up = vec3Cross(right, forward);
  return { forward, back, right, up };
}

/**
 * Computes the column-major 4x4 CSS matrix3d values (det = +1) mapping cube-local
 * axes (+X, -Z, -Y) into CSS screen space (+X right, +Y down, +Z toward viewer).
 */
export function vcComputeCssMatrixValues(basis: ViewCubeCameraBasis): number[] {
  const { right: r, up: u, back: b } = basis;
  return [
    r[0],  -u[0],  b[0], 0,
    -r[2],  u[2], -b[2], 0,
    -r[1],  u[1], -b[1], 0,
    0,      0,     0,    1,
  ];
}

export function vcComputeCssMatrix3d(basis: ViewCubeCameraBasis): string {
  const values = vcComputeCssMatrixValues(basis);
  const formatted = values.map((n) => (Math.abs(n) < 1e-6 ? '0' : String(Number(n.toFixed(5)))));
  return `matrix3d(${formatted.join(',')})`;
}

export function vcComputeFaceShade(normal: Vec3, isLightTheme: boolean): number {
  const d = vec3Dot(normal, VC_LIGHT_DIR);
  return isLightTheme ? 0.9 + 0.14 * d : 0.82 + 0.28 * d;
}

/**
 * Projects and depth-sorts the Z-up RGB (+X/+Y/+Z) triad needles in SVG viewBox coordinates.
 */
export function vcProjectTriadAxes(
  basis: ViewCubeCameraBasis,
  centerX = 14,
  centerY = 70,
  armLength = 12.5
): ViewCubeTriadAxisProjection[] {
  const raw: Array<{ id: 'x' | 'y' | 'z'; label: 'X' | 'Y' | 'Z'; vec: Vec3; color: string }> = [
    { id: 'x', label: 'X', vec: [1, 0, 0], color: '#f24d4d' },
    { id: 'y', label: 'Y', vec: [0, 1, 0], color: '#40d959' },
    { id: 'z', label: 'Z', vec: [0, 0, 1], color: '#4d99ff' },
  ];

  const projected = raw.map((axis) => {
    const sx = vec3Dot(basis.right, axis.vec);
    const sy = -vec3Dot(basis.up, axis.vec);
    const depth = vec3Dot(basis.back, axis.vec);
    return {
      id: axis.id,
      label: axis.label,
      color: axis.color,
      x2: centerX + sx * armLength,
      y2: centerY + sy * armLength,
      labelX: centerX + sx * (armLength + 4.8),
      labelY: centerY + sy * (armLength + 4.8) + 2.6,
      depth,
      opacity: depth < -0.2 ? 0.45 : 0.96,
    };
  });

  projected.sort((a, b) => a.depth - b.depth);
  return projected;
}

/**
 * Computes shortest signed angular delta in (-PI, PI] to avoid 340-degree spin-arounds.
 */
export function vcShortestAngleDelta(fromRad: number, toRad: number): number {
  return Math.atan2(Math.sin(toRad - fromRad), Math.cos(toRad - fromRad));
}

export function vcIsPoleView(phi: number): boolean {
  return phi < VIEWCUBE_POLE_ROLL_THRESHOLD || phi > VC_PI - VIEWCUBE_POLE_ROLL_THRESHOLD;
}

export function vcComputePoleRollTarget(
  theta: number,
  phi: number,
  direction: 'cw' | 'ccw'
): number {
  const isTopHalf = phi < VC_HALF_PI;
  if (direction === 'ccw') {
    return theta + (isTopHalf ? -VC_HALF_PI : VC_HALF_PI);
  }
  return theta + (isTopHalf ? VC_HALF_PI : -VC_HALF_PI);
}

export function vcComputeViewportTier(viewportWidth: number): ViewCubeTier {
  if (viewportWidth < 320) return 'micro';
  if (viewportWidth < 480) return 'compact';
  return 'standard';
}

/**
 * In Standard (>=480px) viewports, all 26 regions (6 faces + 12 beveled edges + 8 iso corners)
 * are directly clickable. Below 480px (Compact/Micro), edge strips collapse into their adjacent
 * cardinal face so narrow panes maintain generous 87% cardinal click targets without tiny edge slivers.
 */
export function vcResolveEffectiveRegion(
  regionId: ViewCubeRegionId,
  faceId: ViewCubeFaceId,
  tier: ViewCubeTier
): ViewCubeRegionId {
  if (tier !== 'standard' && VIEWCUBE_REGIONS[regionId].kind === 'edge') {
    return faceId;
  }
  return regionId;
}

/**
 * Maps face-local UV coordinates (u, v in [-0.5, 0.5]) onto one of the 26 ViewCube regions
 * with 0.00% dead zones. Set collapseEdgesToFace = true for 14-region mode (6 faces + 8 corners).
 */
export function vcResolveRegionAtUv(
  faceId: ViewCubeFaceId,
  u: number,
  v: number,
  collapseEdgesToFace = false
): ViewCubeRegionId {
  const clampedU = Math.max(-0.5, Math.min(0.5, u));
  const clampedV = Math.max(-0.5, Math.min(0.5, v));
  const col = clampedU < -VIEWCUBE_EDGE_THRESHOLD ? 0 : clampedU > VIEWCUBE_EDGE_THRESHOLD ? 2 : 1;
  const row = clampedV > VIEWCUBE_EDGE_THRESHOLD ? 0 : clampedV < -VIEWCUBE_EDGE_THRESHOLD ? 2 : 1;
  const regionId = VC_FACE_BY_ID[faceId].grid[row * 3 + col];
  if (collapseEdgesToFace && VIEWCUBE_REGIONS[regionId].kind === 'edge') {
    return faceId;
  }
  return regionId;
}

/**
 * Ray-AABB hit-tester against the unit ViewCube [-0.5, 0.5]^3 in OpenSCAD Z-up coordinates.
 * Provably achieves 0.00% dead zones across all 6 faces (both 26-region and 14-region modes).
 */
export function pickViewCubeRegion(ray: Ray, collapseEdgesToFace = false): ViewCubeHit | null {
  const dir = ray.direction;
  const orig = ray.origin;
  let tMin = -Infinity;
  let tMax = Infinity;

  for (let i = 0; i < 3; i++) {
    const o = orig[i];
    const d = dir[i];
    if (Math.abs(d) < 1e-12) {
      if (o < -0.5 || o > 0.5) {
        return null;
      }
      continue;
    }
    let t1 = (-0.5 - o) / d;
    let t2 = (0.5 - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) {
      return null;
    }
  }

  if (tMax < 0) {
    return null;
  }
  const tHit = tMin >= 0 ? tMin : tMax;
  const px = orig[0] + dir[0] * tHit;
  const py = orig[1] + dir[1] * tHit;
  const pz = orig[2] + dir[2] * tHit;

  const ax = Math.abs(px);
  const ay = Math.abs(py);
  const az = Math.abs(pz);

  let faceId: ViewCubeFaceId;
  let u: number;
  let v: number;

  if (az >= ax && az >= ay) {
    if (pz >= 0) {
      faceId = 'top';
      u = px;
      v = py;
    } else {
      faceId = 'bottom';
      u = px;
      v = -py;
    }
  } else if (ay >= ax) {
    if (py <= 0) {
      faceId = 'front';
      u = px;
      v = pz;
    } else {
      faceId = 'back';
      u = -px;
      v = pz;
    }
  } else {
    if (px >= 0) {
      faceId = 'right';
      u = py;
      v = pz;
    } else {
      faceId = 'left';
      u = -py;
      v = pz;
    }
  }

  const regionId = vcResolveRegionAtUv(faceId, u, v, collapseEdgesToFace);
  return {
    faceId,
    regionId,
    region: VIEWCUBE_REGIONS[regionId],
    u: Math.max(-0.5, Math.min(0.5, u)),
    v: Math.max(-0.5, Math.min(0.5, v)),
    distance: tHit,
  };
}
