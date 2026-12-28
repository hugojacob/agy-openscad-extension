// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  vec3Add,
  vec3Cross,
  vec3Distance,
  vec3Dot,
  vec3Length,
  vec3Normalize,
  vec3Scale,
  vec3Sub,
  type Ray,
  type RaycastHit,
  type Vec3,
} from './math3d.ts';
import {
  BVH_LAZY_THRESHOLD_TRIANGLES,
  buildFlatBvh,
  raycastFlatBvh,
  type ClipPlaneVec4,
  type FlatBvh,
} from './bvh.ts';
import type { ParsedMesh } from './offParser.ts';

export type MeasureSubMode = '2pt' | 'wall' | 'angle';
export type MeasureAxisLock = 'free' | 'x' | 'y' | 'z';
export type MeasureUnit = 'mm' | 'in';
export type MeasureSnapKind = 'vertex' | 'midpoint' | 'center' | 'rim' | 'face_center' | 'surface';
export type CircleSpacingMode = 'center' | 'min' | 'max';

export interface MeasureSnapFilters {
  readonly vertex: boolean;
  readonly midpoint: boolean;
  readonly center: boolean;
  readonly rim: boolean;
  readonly faceCenter: boolean;
}

export interface MeasureVisualSettings {
  readonly filters: MeasureSnapFilters;
  /** Measurement line stroke width in CSS pixels (1.0 - 5.0, step 0.5) */
  readonly lineWidth: number;
  /** Precision Loupe enabled toggle (L shortcut) */
  readonly loupeEnabled: boolean;
  /** Precision Loupe zoom factor (1.5 - 5.0, step 0.5) */
  readonly loupeZoom: number;
  /** Invisible cursor proximity boost radius in CSS pixels (60 - 180) */
  readonly proximityRadiusPx: number;
  /** Baseline idle snap dot opacity (0.0 - 0.85) */
  readonly baselineDotOpacity: number;
  /** Outline hovered coplanar face cluster and elevate its snap points */
  readonly faceAutoReveal: boolean;
  /** Draw subtle dashed tether from cursor to locked snap target */
  readonly showTether: boolean;
  /** Draw depth-tested 3D Angle Plane surface & intersection seams in Ang mode */
  readonly showAnglePlane: boolean;
}

export const DEFAULT_MEASURE_SNAP_FILTERS: MeasureSnapFilters = {
  vertex: true,
  midpoint: true,
  center: true,
  rim: true,
  faceCenter: true,
};

export const DEFAULT_MEASURE_VISUAL_SETTINGS: MeasureVisualSettings = {
  filters: DEFAULT_MEASURE_SNAP_FILTERS,
  lineWidth: 2.5,
  loupeEnabled: false,
  loupeZoom: 2.5,
  proximityRadiusPx: 110,
  baselineDotOpacity: 0.5,
  faceAutoReveal: true,
  showTether: true,
  showAnglePlane: true,
};

export const MAX_KEPT_MEASUREMENTS = 5;

export interface ThreePointAngleResult {
  readonly p1: Vec3;
  readonly apex: Vec3;
  readonly p2: Vec3;
  /** Interior angle in [0, 180] degrees */
  readonly angleDeg: number;
  /** Reflex angle (360 - angleDeg) in [180, 360] degrees */
  readonly reflexAngleDeg: number;
  readonly arm1Length: number;
  readonly arm2Length: number;
  readonly planeLabel?: string;
}

export interface KeptMeasurement {
  readonly id: string;
  readonly mode: MeasureSubMode;
  readonly p1: Vec3;
  readonly p2: Vec3 | null;
  readonly apex?: Vec3 | null;
  readonly distance: number | null;
  readonly angleDeg?: number | null;
  readonly circleDiameter?: number | null;
  readonly radiusMm?: number | null;
  readonly label: string;
  readonly anchor: Vec3;
  readonly is2d?: boolean;
}

export interface DetectedCircleFeature {
  readonly id: number;
  readonly center: Vec3;
  readonly normal: Vec3;
  readonly radius: number;
  readonly diameter: number;
  readonly segments: number;
  readonly lowResolution: boolean;
  readonly flatToFlatErrorPct: number;
  readonly rimPoints: readonly Vec3[];
}

export interface FeatureEdgeMidpoint {
  readonly midpoint: Vec3;
  readonly a: Vec3;
  readonly b: Vec3;
  readonly dihedralDeg: number;
}

export interface PlanarFaceCluster {
  readonly id: number;
  readonly centroid: Vec3;
  readonly normal: Vec3;
  readonly area: number;
  readonly triangleIndices: readonly number[];
  readonly boundaryEdges: readonly (readonly [Vec3, Vec3])[];
}

export interface CircleRadiusResult {
  readonly circle: DetectedCircleFeature;
  readonly radius: number;
  readonly diameter: number;
  readonly relation: 'center_to_rim' | 'rim_to_center';
}

export interface AnglePlaneGeometry {
  readonly planeLabel: string;
  readonly normal: Vec3 | null;
  readonly planeTriangles: Float32Array;
  readonly planeGridLines: Float32Array;
  readonly arcSectorTriangles: Float32Array;
  readonly arcCurvePoints: readonly Vec3[];
  readonly seamLines: Float32Array;
  readonly badgeAnchor: Vec3;
}

export interface MeshMeasureCache {
  readonly bvh: FlatBvh | null;
  readonly uniqueVertices: Float32Array;
  readonly sharpVertices: Float32Array;
  readonly featureMidpoints: readonly FeatureEdgeMidpoint[];
  readonly circles: readonly DetectedCircleFeature[];
  readonly faceClusters: readonly PlanarFaceCluster[];
  readonly triToFaceCluster: Int32Array;
}

export interface SnappedMeasurePoint {
  readonly point: Vec3;
  readonly rawPoint: Vec3;
  readonly snapKind: MeasureSnapKind;
  readonly geometricNormal: Vec3;
  readonly triangleIndex: number;
  readonly circle?: DetectedCircleFeature;
  readonly faceClusterId?: number;
  readonly edgeEndpoints?: readonly [Vec3, Vec3];
}

export interface SnapHitOptions {
  readonly filters?: Partial<MeasureSnapFilters>;
  /** When P1 is already a circle center, bias rim snapping on that circle so Cen->Rim measures Radius cleanly */
  readonly preferRimForCircleId?: number | null;
}

export interface CirclePairSpacing {
  readonly centerDist: number;
  readonly minDist: number | null;
  readonly maxDist: number | null;
  readonly relation: 'disjoint' | 'concentric' | 'nested' | 'skewed';
}

export interface WallThicknessResult {
  readonly entryPoint: Vec3;
  readonly exitPoint: Vec3;
  readonly entryNormal: Vec3;
  readonly exitNormal: Vec3;
  readonly thickness: number;
}

export interface FaceAngleResult {
  readonly isParallel: boolean;
  readonly isNearParallel: boolean;
  /** Acute plane-to-plane angle in [0, 90] degrees */
  readonly angleDeg: number;
  /** Full angle between outward geometric normals in [0, 180] degrees */
  readonly normalAngleDeg: number;
  /** Perpendicular distance between parallel planes (populated when isParallel is true) */
  readonly perpDistance: number | null;
}

export interface AxisLockedMeasureResult {
  readonly p1: Vec3;
  readonly p2Raw: Vec3;
  readonly p2Effective: Vec3;
  readonly axisLock: MeasureAxisLock;
  readonly distance: number;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

export const MEAS_SHARP_EDGE_MIN_DEG = 15;
export const MEAS_CREASE_LOOP_MIN_DEG = 20;
export const MEAS_CIRCLE_MIN_SEGMENTS = 8;
export const MEAS_CIRCLE_MAX_SEGMENTS = 512;
export const MEAS_CIRCLE_MAX_RADIAL_ERR_RATIO = 0.015;
export const MEAS_CIRCLE_MAX_PLANAR_ERR_RATIO = 0.005;
export const MEAS_PARALLEL_DOT_THRESHOLD = 0.99999; // ~0.256 deg
export const MEAS_NEAR_PARALLEL_DEG = 1.8;
export const MEAS_SNAP_VERTEX_PX = 12;
export const MEAS_SNAP_CENTER_PX = 11;
export const MEAS_SNAP_RIM_PX = 10;
export const MEAS_SNAP_MIDPOINT_PX = 10;
export const MEAS_SNAP_FACE_CENTER_PX = 11;

const MEAS_RAD_TO_DEG = 180 / Math.PI;
const MEAS_MM_PER_INCH = 25.4;

function measEdgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * Ensures we have indexed vertices and triangle vertex indices even for synthetic
 * ParsedMesh instances built directly in tests without going through parseOffMesh().
 */
function measExtractIndexedGeometry(mesh: ParsedMesh): {
  uniqueVertices: Float32Array;
  triIndices: Uint32Array;
} {
  if (
    mesh.uniqueVertices &&
    mesh.triangleVertexIndices &&
    mesh.triangleVertexIndices.length === mesh.triangleCount * 3
  ) {
    return {
      uniqueVertices: mesh.uniqueVertices,
      triIndices: mesh.triangleVertexIndices,
    };
  }

  const triCount = Math.floor(mesh.positions.length / 9);
  const vertMap = new Map<string, number>();
  const vertList: number[] = [];
  const triIndices = new Uint32Array(triCount * 3);

  for (let i = 0; i < triCount * 3; i++) {
    const x = mesh.positions[i * 3];
    const y = mesh.positions[i * 3 + 1];
    const z = mesh.positions[i * 3 + 2];
    const key = `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)}`;
    let idx = vertMap.get(key);
    if (idx === undefined) {
      idx = vertList.length / 3;
      vertMap.set(key, idx);
      vertList.push(x, y, z);
    }
    triIndices[i] = idx;
  }

  return {
    uniqueVertices: new Float32Array(vertList),
    triIndices,
  };
}

function measComputeTriangleNormal(positions: Float32Array, triIdx: number): Vec3 {
  const b = triIdx * 9;
  const x0 = positions[b], y0 = positions[b + 1], z0 = positions[b + 2];
  const e1x = positions[b + 3] - x0;
  const e1y = positions[b + 4] - y0;
  const e1z = positions[b + 5] - z0;
  const e2x = positions[b + 6] - x0;
  const e2y = positions[b + 7] - y0;
  const e2z = positions[b + 8] - z0;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-12 ? [nx / len, ny / len, nz / len] : [0, 0, 1];
}

function measGetVertex(verts: Float32Array, idx: number): Vec3 {
  const b = idx * 3;
  return [verts[b], verts[b + 1], verts[b + 2]];
}

interface MeasEdgeRecord {
  lo: number;
  hi: number;
  triA: number;
  triB: number;
  normalA: Vec3;
  normalB: Vec3 | null;
  dihedralDeg: number;
}

/**
 * Unbiased algebraic 2D circle fit (Taubin/Kåsa centered system) for planar points.
 * Returns { cx, cy, radius } or null if collinear/degenerate.
 */
export function fitCircle2d(
  pts: readonly (readonly [number, number])[]
): { cx: number; cy: number; radius: number } | null {
  const n = pts.length;
  if (n < 3) return null;

  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += pts[i][0];
    meanY += pts[i][1];
  }
  meanX /= n;
  meanY /= n;

  // Solve 2x2 centered normal equations (exact for full closed circles, numerically stable)
  let sUU = 0;
  let sUV = 0;
  let sVV = 0;
  let sUUU = 0;
  let sVVV = 0;
  let sUVV = 0;
  let sVUU = 0;

  for (let i = 0; i < n; i++) {
    const u = pts[i][0] - meanX;
    const v = pts[i][1] - meanY;
    const uu = u * u;
    const vv = v * v;
    sUU += uu;
    sUV += u * v;
    sVV += vv;
    sUUU += uu * u;
    sVVV += vv * v;
    sUVV += u * vv;
    sVUU += v * uu;
  }

  const det = sUU * sVV - sUV * sUV;
  if (Math.abs(det) < 1e-12) {
    return null;
  }

  const rhsU = 0.5 * (sUUU + sUVV);
  const rhsV = 0.5 * (sVVV + sVUU);
  const uc = (rhsU * sVV - rhsV * sUV) / det;
  const vc = (sUU * rhsV - sUV * rhsU) / det;

  const cx = meanX + uc;
  const cy = meanY + vc;
  let sumR = 0;
  for (let i = 0; i < n; i++) {
    sumR += Math.hypot(pts[i][0] - cx, pts[i][1] - cy);
  }
  const radius = sumR / n;
  if (!Number.isFinite(radius) || radius <= 1e-6) {
    return null;
  }
  return { cx, cy, radius };
}

function measBuildPlaneBasis(planeNormal: Vec3): { uAxis: Vec3; vAxis: Vec3 } {
  const ref: Vec3 = Math.abs(planeNormal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const uAxis = vec3Normalize(vec3Cross(ref, planeNormal));
  const vAxis = vec3Cross(planeNormal, uAxis);
  return { uAxis, vAxis };
}

function measCanonicalLoopKey(loop: readonly number[]): string {
  const sorted = [...loop].sort((a, b) => a - b);
  return sorted.join(',');
}

/**
 * Traces plane-constrained closed crease loops (dihedral > 20 deg) and fits circles
 * with strict Pro-validated guards:
 * - Plane-constrained per-step walk (handles $fn=8/12/16 degree-3 lateral seam branching)
 * - N >= 8 segments
 * - Max radial error <= 1.5% R (rejects squares, hexes, D-flats, ellipses)
 * - Uniform angular gap <= 1.5 * (2*PI/N) (rejects partial/notched arcs)
 * - Sphere-band exclusion (rejects smooth latitude rings on UV spheres)
 */
function measDetectCircleFeatures(
  uniqueVertices: Float32Array,
  creaseEdges: readonly MeasEdgeRecord[],
  edgeByKey: ReadonlyMap<string, MeasEdgeRecord>,
  boundsRadius: number
): DetectedCircleFeature[] {
  if (creaseEdges.length < MEAS_CIRCLE_MIN_SEGMENTS) {
    return [];
  }

  const adj = new Map<number, number[]>();
  const addAdj = (u: number, v: number): void => {
    let list = adj.get(u);
    if (!list) {
      list = [];
      adj.set(u, list);
    }
    list.push(v);
  };

  for (const edge of creaseEdges) {
    addAdj(edge.lo, edge.hi);
    addAdj(edge.hi, edge.lo);
  }

  const seenLoops = new Set<string>();
  const circles: DetectedCircleFeature[] = [];
  const planeTol = Math.max(1e-3, boundsRadius * 1e-4);

  const tryTraceInPlane = (
    startU: number,
    startV: number,
    planeNormal: Vec3
  ): number[] | null => {
    const origin = measGetVertex(uniqueVertices, startU);
    const pV = measGetVertex(uniqueVertices, startV);
    if (Math.abs(vec3Dot(vec3Sub(pV, origin), planeNormal)) > planeTol) {
      return null;
    }

    const loop: number[] = [startU, startV];
    const inLoop = new Set<number>([startU, startV]);
    let prev = startU;
    let curr = startV;
    let prevPos = origin;
    let currPos = pV;
    let turnSign = 0;

    for (let step = 0; step < MEAS_CIRCLE_MAX_SEGMENTS; step++) {
      const neighbors = adj.get(curr);
      if (!neighbors || neighbors.length < 2) return null;

      const prevDir = vec3Normalize(vec3Sub(currPos, prevPos));
      let bestNext = -1;
      let bestScore = -Infinity;

      for (const cand of neighbors) {
        if (cand === prev) continue;
        if (cand !== startU && inLoop.has(cand)) continue;
        const candPos = measGetVertex(uniqueVertices, cand);
        const planeDist = Math.abs(vec3Dot(vec3Sub(candPos, origin), planeNormal));
        if (planeDist > planeTol) continue;

        const nextVec = vec3Sub(candPos, currPos);
        const nextLen = vec3Length(nextVec);
        if (nextLen < 1e-6) continue;
        const nextDir: Vec3 = [nextVec[0] / nextLen, nextVec[1] / nextLen, nextVec[2] / nextLen];
        const cosAng = vec3Dot(prevDir, nextDir);
        // Must bend forward around a convex polygon (reject sharp hairpins < -0.25)
        if (cosAng < -0.25) continue;

        const cross = vec3Cross(prevDir, nextDir);
        const signedTurn = vec3Dot(cross, planeNormal);
        if (turnSign !== 0 && signedTurn * turnSign < -1e-5) {
          continue;
        }
        // Prefer smooth forward continuation in the plane
        if (cosAng > bestScore) {
          bestScore = cosAng;
          bestNext = cand;
        }
      }

      if (bestNext < 0) return null;
      if (bestNext === startU) {
        return loop.length >= MEAS_CIRCLE_MIN_SEGMENTS ? loop : null;
      }

      const nextPos = measGetVertex(uniqueVertices, bestNext);
      if (turnSign === 0) {
        const nextDir = vec3Normalize(vec3Sub(nextPos, currPos));
        const signedTurn = vec3Dot(vec3Cross(prevDir, nextDir), planeNormal);
        if (Math.abs(signedTurn) > 1e-4) {
          turnSign = signedTurn > 0 ? 1 : -1;
        }
      }

      loop.push(bestNext);
      inLoop.add(bestNext);
      prev = curr;
      curr = bestNext;
      prevPos = currPos;
      currPos = nextPos;
    }

    return null;
  };

  for (const seed of creaseEdges) {
    const uPos = measGetVertex(uniqueVertices, seed.lo);
    const vPos = measGetVertex(uniqueVertices, seed.hi);
    const seedDir = vec3Normalize(vec3Sub(vPos, uPos));

    // Candidate planes: adjacent face normals (exact for cylinder caps/holes) + span with coplanar neighbor (for chamfers)
    const candidatePlanes: Vec3[] = [seed.normalA];
    if (seed.normalB) {
      candidatePlanes.push(seed.normalB);
    }
    const vNeighbors = adj.get(seed.hi);
    if (vNeighbors) {
      for (const w of vNeighbors) {
        if (w === seed.lo) continue;
        const wPos = measGetVertex(uniqueVertices, w);
        const nextDir = vec3Normalize(vec3Sub(wPos, vPos));
        const cross = vec3Cross(seedDir, nextDir);
        const cLen = vec3Length(cross);
        if (cLen > 0.05) {
          candidatePlanes.push([cross[0] / cLen, cross[1] / cLen, cross[2] / cLen]);
        }
      }
    }

    for (const rawPlaneN of candidatePlanes) {
      const loop = tryTraceInPlane(seed.lo, seed.hi, rawPlaneN);
      if (!loop) continue;

      const loopKey = measCanonicalLoopKey(loop);
      if (seenLoops.has(loopKey)) continue;
      seenLoops.add(loopKey);

      const n = loop.length;
      const pts3d: Vec3[] = loop.map((idx) => measGetVertex(uniqueVertices, idx));

      // Refine plane normal via Newell's method for maximum planar accuracy
      let nnx = 0, nny = 0, nnz = 0;
      for (let i = 0; i < n; i++) {
        const a = pts3d[i];
        const b = pts3d[(i + 1) % n];
        nnx += (a[1] - b[1]) * (a[2] + b[2]);
        nny += (a[2] - b[2]) * (a[0] + b[0]);
        nnz += (a[0] - b[0]) * (a[1] + b[1]);
      }
      const nnLen = Math.hypot(nnx, nny, nnz);
      if (nnLen < 1e-8) continue;
      const planeN: Vec3 = [nnx / nnLen, nny / nnLen, nnz / nnLen];

      const { uAxis, vAxis } = measBuildPlaneBasis(planeN);
      const origin = pts3d[0];
      const pts2d: Array<[number, number]> = [];
      for (let i = 0; i < n; i++) {
        const d = vec3Sub(pts3d[i], origin);
        pts2d.push([vec3Dot(d, uAxis), vec3Dot(d, vAxis)]);
      }

      const fit = fitCircle2d(pts2d);
      if (!fit) continue;

      const { cx, cy, radius } = fit;
      if (radius < 1e-3) continue;

      // Guard 1: planar deviation & max radial error <= 1.5% R
      const maxPlanarAllowed = Math.max(1e-3, radius * MEAS_CIRCLE_MAX_PLANAR_ERR_RATIO);
      const maxRadialAllowed = radius * MEAS_CIRCLE_MAX_RADIAL_ERR_RATIO;
      let validGeometry = true;
      const angles: number[] = [];

      for (let i = 0; i < n; i++) {
        const d = vec3Sub(pts3d[i], origin);
        if (Math.abs(vec3Dot(d, planeN)) > maxPlanarAllowed) {
          validGeometry = false;
          break;
        }
        const du = pts2d[i][0] - cx;
        const dv = pts2d[i][1] - cy;
        const dist = Math.hypot(du, dv);
        if (Math.abs(dist - radius) > maxRadialAllowed) {
          validGeometry = false;
          break;
        }
        angles.push(Math.atan2(dv, du));
      }
      if (!validGeometry) continue;

      // Guard 2: uniform angular-gap check (blocks partial arcs & notched holes)
      angles.sort((a, b) => a - b);
      let maxGap = 0;
      for (let i = 0; i < n; i++) {
        const nextA = i + 1 < n ? angles[i + 1] : angles[0] + Math.PI * 2;
        const gap = nextA - angles[i];
        if (gap > maxGap) maxGap = gap;
      }
      const expectedStep = (Math.PI * 2) / n;
      if (maxGap > expectedStep * 1.5) continue;

      // Guard 3: sphere latitude-ring rejection
      // On a UV sphere latitude band, EVERY rim edge has two smoothly tilted adjacent faces
      // (dihedral < 35 deg AND neither face is parallel to the cap plane |dot| > 0.94 nor cylindrical |dot| < 0.08).
      let hasSharpOrCylindricalSupport = false;
      for (let i = 0; i < n; i++) {
        const rec = edgeByKey.get(measEdgeKey(loop[i], loop[(i + 1) % n]));
        if (!rec) continue;
        if (!rec.normalB || rec.dihedralDeg >= 35) {
          hasSharpOrCylindricalSupport = true;
          break;
        }
        const dotA = Math.abs(vec3Dot(rec.normalA, planeN));
        const dotB = Math.abs(vec3Dot(rec.normalB, planeN));
        if (dotA > 0.94 || dotB > 0.94 || dotA < 0.08 || dotB < 0.08) {
          hasSharpOrCylindricalSupport = true;
          break;
        }
      }
      if (!hasSharpOrCylindricalSupport) continue;

      // Convert 2D center back to 3D world space
      const center3d: Vec3 = [
        origin[0] + uAxis[0] * cx + vAxis[0] * cy,
        origin[1] + uAxis[1] * cx + vAxis[1] * cy,
        origin[2] + uAxis[2] * cx + vAxis[2] * cy,
      ];

      circles.push({
        id: circles.length + 1,
        center: center3d,
        normal: planeN,
        radius,
        diameter: radius * 2,
        segments: n,
        lowResolution: n < 16,
        flatToFlatErrorPct: (1 - Math.cos(Math.PI / n)) * 100,
        rimPoints: pts3d,
      });
    }
  }

  return circles;
}

function measExtractPlanarFaceClusters(
  positions: Float32Array,
  uniqueVertices: Float32Array,
  triCount: number,
  edgeByKey: Map<string, MeasEdgeRecord>
): { faceClusters: PlanarFaceCluster[]; triToFaceCluster: Int32Array } {
  const triToFaceCluster = new Int32Array(triCount);
  triToFaceCluster.fill(-1);
  if (triCount === 0) {
    return { faceClusters: [], triToFaceCluster };
  }

  // Build coplanar triangle adjacency (dihedral <= 2 deg)
  const coplanarAdj: number[][] = Array.from({ length: triCount }, () => []);
  const boundaryByTri: Array<Array<[number, number]>> = Array.from({ length: triCount }, () => []);

  for (const rec of edgeByKey.values()) {
    if (rec.triB >= 0 && rec.dihedralDeg <= 2.0) {
      coplanarAdj[rec.triA].push(rec.triB);
      coplanarAdj[rec.triB].push(rec.triA);
    } else {
      boundaryByTri[rec.triA].push([rec.lo, rec.hi]);
      if (rec.triB >= 0) {
        boundaryByTri[rec.triB].push([rec.lo, rec.hi]);
      }
    }
  }

  const faceClusters: PlanarFaceCluster[] = [];
  const queue: number[] = [];

  for (let start = 0; start < triCount; start++) {
    if (triToFaceCluster[start] >= 0) continue;
    const clusterId = faceClusters.length;
    triToFaceCluster[start] = clusterId;
    queue.length = 0;
    queue.push(start);

    const triIndices: number[] = [];
    let areaSum = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    const boundaryEdges: Array<readonly [Vec3, Vec3]> = [];

    for (let qi = 0; qi < queue.length; qi++) {
      const t = queue[qi];
      triIndices.push(t);
      const base = t * 9;
      const ax = positions[base], ay = positions[base + 1], az = positions[base + 2];
      const bx = positions[base + 3], by = positions[base + 4], bz = positions[base + 5];
      const cx0 = positions[base + 6], cy0 = positions[base + 7], cz0 = positions[base + 8];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx0 - ax, e2y = cy0 - ay, e2z = cz0 - az;
      const crx = e1y * e2z - e1z * e2y;
      const cry = e1z * e2x - e1x * e2z;
      const crz = e1x * e2y - e1y * e2x;
      const triArea = 0.5 * Math.hypot(crx, cry, crz);
      if (triArea > 1e-9) {
        areaSum += triArea;
        cx += ((ax + bx + cx0) / 3) * triArea;
        cy += ((ay + by + cy0) / 3) * triArea;
        cz += ((az + bz + cz0) / 3) * triArea;
        nx += crx;
        ny += cry;
        nz += crz;
      }

      const bEdges = boundaryByTri[t];
      for (let bi = 0; bi < bEdges.length; bi++) {
        const [lo, hi] = bEdges[bi];
        boundaryEdges.push([measGetVertex(uniqueVertices, lo), measGetVertex(uniqueVertices, hi)]);
      }

      const neighbors = coplanarAdj[t];
      for (let ni = 0; ni < neighbors.length; ni++) {
        const nb = neighbors[ni];
        if (triToFaceCluster[nb] < 0) {
          triToFaceCluster[nb] = clusterId;
          queue.push(nb);
        }
      }
    }

    if (areaSum > 1e-6) {
      const nLen = Math.hypot(nx, ny, nz);
      const normal: Vec3 = nLen > 1e-9 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 0, 1];
      faceClusters.push({
        id: clusterId,
        centroid: [cx / areaSum, cy / areaSum, cz / areaSum],
        normal,
        area: areaSum,
        triangleIndices: triIndices,
        boundaryEdges,
      });
    } else {
      for (let ti = 0; ti < triIndices.length; ti++) {
        triToFaceCluster[triIndices[ti]] = -1;
      }
    }
  }

  return { faceClusters, triToFaceCluster };
}

/**
 * Lazily builds the per-mesh measurement acceleration & feature cache:
 * - Flat binary midpoint BVH (when triangleCount > 2_000)
 * - Dihedral-filtered sharp edges (> 15 deg) for midpoint snapping (skips 50% flat CSG diagonals)
 * - Sharp corner vertices for clean baseline snap dots
 * - Plane-constrained crease-loop circles/holes (N >= 8)
 * - Coplanar face clusters for Surface Geometric Centers (`Fac`) & Face Auto-Reveal
 */
export function buildMeshMeasureCache(mesh: ParsedMesh): MeshMeasureCache {
  const { uniqueVertices, triIndices } = measExtractIndexedGeometry(mesh);
  const triCount = Math.floor(mesh.positions.length / 9);
  const bvh = triCount > BVH_LAZY_THRESHOLD_TRIANGLES ? buildFlatBvh(mesh.positions) : null;

  const edgeByKey = new Map<string, MeasEdgeRecord>();
  for (let t = 0; t < triCount; t++) {
    const n = measComputeTriangleNormal(mesh.positions, t);
    const i0 = triIndices[t * 3];
    const i1 = triIndices[t * 3 + 1];
    const i2 = triIndices[t * 3 + 2];
    const pairs: Array<[number, number]> = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ];
    for (const [a, b] of pairs) {
      if (a === b) continue;
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = `${lo}:${hi}`;
      const existing = edgeByKey.get(key);
      if (!existing) {
        edgeByKey.set(key, {
          lo,
          hi,
          triA: t,
          triB: -1,
          normalA: n,
          normalB: null,
          dihedralDeg: 180, // boundary edge until a second face is found
        });
      } else if (existing.triB < 0) {
        existing.triB = t;
        existing.normalB = n;
        const d = Math.max(-1, Math.min(1, vec3Dot(existing.normalA, n)));
        existing.dihedralDeg = Math.acos(d) * MEAS_RAD_TO_DEG;
      }
    }
  }

  const featureMidpoints: FeatureEdgeMidpoint[] = [];
  const creaseEdges: MeasEdgeRecord[] = [];
  const sharpVtxCounts = new Map<number, number>();

  for (const rec of edgeByKey.values()) {
    if (rec.dihedralDeg > MEAS_SHARP_EDGE_MIN_DEG) {
      const a = measGetVertex(uniqueVertices, rec.lo);
      const b = measGetVertex(uniqueVertices, rec.hi);
      featureMidpoints.push({
        midpoint: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5],
        a,
        b,
        dihedralDeg: rec.dihedralDeg,
      });
      sharpVtxCounts.set(rec.lo, (sharpVtxCounts.get(rec.lo) ?? 0) + 1);
      sharpVtxCounts.set(rec.hi, (sharpVtxCounts.get(rec.hi) ?? 0) + 1);
    }
    if (rec.dihedralDeg > MEAS_CREASE_LOOP_MIN_DEG) {
      creaseEdges.push(rec);
    }
  }

  const circles = measDetectCircleFeatures(
    uniqueVertices,
    creaseEdges,
    edgeByKey,
    mesh.bounds.radius
  );

  // Build sharp corner vertex list (vertices touching >= 3 sharp edges, or >= 1 if few corners)
  const cornerIds: number[] = [];
  for (const [vid, count] of sharpVtxCounts.entries()) {
    if (count >= 3) cornerIds.push(vid);
  }
  if (cornerIds.length === 0) {
    for (const vid of sharpVtxCounts.keys()) cornerIds.push(vid);
  }
  const sharpVertices = new Float32Array(cornerIds.length * 3);
  for (let i = 0; i < cornerIds.length; i++) {
    const base = cornerIds[i] * 3;
    sharpVertices[i * 3] = uniqueVertices[base];
    sharpVertices[i * 3 + 1] = uniqueVertices[base + 1];
    sharpVertices[i * 3 + 2] = uniqueVertices[base + 2];
  }

  const { faceClusters, triToFaceCluster } = measExtractPlanarFaceClusters(
    mesh.positions,
    uniqueVertices,
    triCount,
    edgeByKey
  );

  return {
    bvh,
    uniqueVertices,
    sharpVertices: sharpVertices.length > 0 ? sharpVertices : uniqueVertices,
    featureMidpoints,
    circles,
    faceClusters,
    triToFaceCluster,
  };
}

/**
 * Computes world-space millimeters per CSS pixel at the hit point using
 * `depthAlongView` (preventing perspective corner snap-radius blowup).
 */
export function computeMmPerPixelAtPoint(
  hitPoint: Vec3,
  cameraPos: Vec3,
  cameraForward: Vec3,
  cameraDistance: number,
  fovYRad: number,
  projection: 'perspective' | 'orthographic',
  viewportCssHeight: number
): number {
  const safeH = Math.max(1, viewportCssHeight);
  const tanHalf = Math.tan(fovYRad * 0.5);
  if (projection === 'orthographic') {
    return (2 * Math.max(0.01, cameraDistance) * tanHalf) / safeH;
  }
  const depthAlongView = Math.max(
    0.05,
    vec3Dot(vec3Sub(hitPoint, cameraPos), cameraForward)
  );
  return (2 * depthAlongView * tanHalf) / safeH;
}

/**
 * Projects `rawPoint` onto the exact mathematical 3D perimeter of `circle`.
 */
export function projectPointOntoCircleRim(rawPoint: Vec3, circle: DetectedCircleFeature): Vec3 {
  const rel = vec3Sub(rawPoint, circle.center);
  const nDot = vec3Dot(rel, circle.normal);
  const inPlane: Vec3 = [
    rel[0] - circle.normal[0] * nDot,
    rel[1] - circle.normal[1] * nDot,
    rel[2] - circle.normal[2] * nDot,
  ];
  const rLen = vec3Length(inPlane);
  if (rLen < 1e-6) {
    return circle.rimPoints[0] ?? [circle.center[0] + circle.radius, circle.center[1], circle.center[2]];
  }
  const scale = circle.radius / rLen;
  return [
    circle.center[0] + inPlane[0] * scale,
    circle.center[1] + inPlane[1] * scale,
    circle.center[2] + inPlane[2] * scale,
  ];
}

/**
 * Snaps a raw surface hit to the highest-priority enabled CAD target within dynamic screen-space
 * pixel radii (`Vtx` 12px, `Cen` 11px, `Fac` 11px, `Rim` 10px, `Mid` 10px > `Surf`).
 * When `snapEnabled` is false, always returns the raw surface hit.
 */
export function snapMeasurementHit(
  hit: RaycastHit,
  cache: MeshMeasureCache,
  mmPerPx: number,
  snapEnabled: boolean,
  options?: SnapHitOptions
): SnappedMeasurePoint {
  const geometricNormal: Vec3 = hit.geometricNormal ?? [0, 0, 1];
  const hitFaceClusterId =
    hit.triangleIndex >= 0 && hit.triangleIndex < cache.triToFaceCluster.length
      ? cache.triToFaceCluster[hit.triangleIndex]
      : -1;

  if (!snapEnabled) {
    return {
      point: hit.point,
      rawPoint: hit.point,
      snapKind: 'surface',
      geometricNormal,
      triangleIndex: hit.triangleIndex,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }

  const filters: MeasureSnapFilters = {
    vertex: options?.filters?.vertex ?? true,
    midpoint: options?.filters?.midpoint ?? true,
    center: options?.filters?.center ?? true,
    rim: options?.filters?.rim ?? true,
    faceCenter: options?.filters?.faceCenter ?? true,
  };
  const preferRimCircleId = options?.preferRimForCircleId ?? null;

  const vtxRadius = MEAS_SNAP_VERTEX_PX * mmPerPx;
  const cenRadius = MEAS_SNAP_CENTER_PX * mmPerPx;
  const rimRadius = MEAS_SNAP_RIM_PX * mmPerPx;
  const midRadius = MEAS_SNAP_MIDPOINT_PX * mmPerPx;
  const facRadius = MEAS_SNAP_FACE_CENTER_PX * mmPerPx;

  // 1. Check circle centers & continuous circle rims
  let bestCircle: DetectedCircleFeature | null = null;
  let bestCircleDist = Infinity;
  let bestRimCircle: DetectedCircleFeature | null = null;
  let bestRimDist = Infinity;

  for (const circle of cache.circles) {
    const centerDist = vec3Distance(hit.point, circle.center);
    if (filters.center && centerDist <= cenRadius && centerDist < bestCircleDist) {
      bestCircleDist = centerDist;
      bestCircle = circle;
    }
    const planeDist = Math.abs(vec3Dot(vec3Sub(hit.point, circle.center), circle.normal));
    if (planeDist <= vtxRadius) {
      const radialVec = vec3Sub(hit.point, circle.center);
      const radialDist = Math.sqrt(Math.max(0, vec3Dot(radialVec, radialVec) - planeDist * planeDist));
      const rimDelta = Math.abs(radialDist - circle.radius);
      if (filters.rim && rimDelta <= rimRadius && rimDelta < bestRimDist) {
        bestRimDist = rimDelta;
        bestRimCircle = circle;
      }
      if (filters.center && rimDelta <= cenRadius && rimDelta < bestCircleDist) {
        bestCircleDist = rimDelta;
        bestCircle = circle;
      }
    }
  }

  // When P1 is already this circle's center (or center filter is disabled), snap directly to the Rim for Radius!
  if (
    bestRimCircle &&
    (preferRimCircleId === bestRimCircle.id || !filters.center)
  ) {
    return {
      point: projectPointOntoCircleRim(hit.point, bestRimCircle),
      rawPoint: hit.point,
      snapKind: 'rim',
      geometricNormal: bestRimCircle.normal,
      triangleIndex: hit.triangleIndex,
      circle: bestRimCircle,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }

  // 2. Check nearest vertex
  let bestVtx: Vec3 | null = null;
  let bestVtxDist = vtxRadius;
  if (filters.vertex) {
    if (hit.triVertices) {
      for (const v of hit.triVertices) {
        const d = vec3Distance(hit.point, v);
        if (d <= bestVtxDist) {
          bestVtxDist = d;
          bestVtx = v;
        }
      }
    }
    const uv = cache.uniqueVertices;
    const hx = hit.point[0], hy = hit.point[1], hz = hit.point[2];
    const vtxSqLimit = bestVtxDist * bestVtxDist;
    let bestSq = vtxSqLimit;
    for (let i = 0; i < uv.length; i += 3) {
      const dx = uv[i] - hx;
      const dy = uv[i + 1] - hy;
      const dz = uv[i + 2] - hz;
      const sq = dx * dx + dy * dy + dz * dz;
      if (sq < bestSq) {
        bestSq = sq;
        bestVtx = [uv[i], uv[i + 1], uv[i + 2]];
      }
    }
    if (bestVtx) {
      bestVtxDist = Math.sqrt(bestSq);
    }
  }

  // 3. Check dihedral-filtered edge midpoints (> 15 deg)
  let bestMid: FeatureEdgeMidpoint | null = null;
  let bestMidDist = midRadius;
  if (filters.midpoint) {
    for (const edge of cache.featureMidpoints) {
      const d = vec3Distance(hit.point, edge.midpoint);
      if (d <= bestMidDist) {
        bestMidDist = d;
        bestMid = edge;
      }
    }
  }

  // 4. Check planar surface geometric centers (`Fac`)
  let bestFace: PlanarFaceCluster | null = null;
  let bestFaceDist = facRadius;
  if (filters.faceCenter) {
    for (const fc of cache.faceClusters) {
      const d = vec3Distance(hit.point, fc.centroid);
      if (d <= bestFaceDist) {
        bestFaceDist = d;
        bestFace = fc;
      }
    }
  }

  // Priority: Circle center when directly on a circle rim (within 65% of radius) OR closer than vertex;
  // otherwise Vertex > Circle Center > Face Center > Midpoint > Circle Rim > Surface.
  if (bestCircle && (!bestVtx || bestCircleDist <= vtxRadius * 0.65)) {
    return {
      point: bestCircle.center,
      rawPoint: hit.point,
      snapKind: 'center',
      geometricNormal: bestCircle.normal,
      triangleIndex: hit.triangleIndex,
      circle: bestCircle,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }
  if (bestVtx) {
    return {
      point: bestVtx,
      rawPoint: hit.point,
      snapKind: 'vertex',
      geometricNormal,
      triangleIndex: hit.triangleIndex,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }
  if (bestCircle) {
    return {
      point: bestCircle.center,
      rawPoint: hit.point,
      snapKind: 'center',
      geometricNormal: bestCircle.normal,
      triangleIndex: hit.triangleIndex,
      circle: bestCircle,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }
  if (bestFace) {
    return {
      point: bestFace.centroid,
      rawPoint: hit.point,
      snapKind: 'face_center',
      geometricNormal: bestFace.normal,
      triangleIndex: hit.triangleIndex,
      faceClusterId: bestFace.id,
    };
  }
  if (bestMid) {
    return {
      point: bestMid.midpoint,
      rawPoint: hit.point,
      snapKind: 'midpoint',
      geometricNormal,
      triangleIndex: hit.triangleIndex,
      edgeEndpoints: [bestMid.a, bestMid.b],
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }
  if (bestRimCircle) {
    return {
      point: projectPointOntoCircleRim(hit.point, bestRimCircle),
      rawPoint: hit.point,
      snapKind: 'rim',
      geometricNormal: bestRimCircle.normal,
      triangleIndex: hit.triangleIndex,
      circle: bestRimCircle,
      ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
    };
  }

  return {
    point: hit.point,
    rawPoint: hit.point,
    snapKind: 'surface',
    geometricNormal,
    triangleIndex: hit.triangleIndex,
    ...(hitFaceClusterId >= 0 ? { faceClusterId: hitFaceClusterId } : {}),
  };
}

/**
 * Computes Center, Min, and Max spacing between two detected circles/holes.
 * Restricts analytic Min/Max strictly to parallel coplanar circles (handles concentric
 * circles with `|r1 - r2|` and disables Min/Max on skewed or coaxial offset pairs).
 */
export function computeCirclePairSpacing(
  c1: DetectedCircleFeature,
  c2: DetectedCircleFeature
): CirclePairSpacing {
  const centerDist = vec3Distance(c1.center, c2.center);
  const parallel = Math.abs(vec3Dot(c1.normal, c2.normal)) >= 0.999;
  const maxR = Math.max(c1.radius, c2.radius, 1);
  const planeOffset = Math.abs(vec3Dot(vec3Sub(c2.center, c1.center), c1.normal));
  const coplanar = planeOffset <= Math.max(0.05, 0.01 * maxR);

  if (!parallel || !coplanar) {
    return { centerDist, minDist: null, maxDist: null, relation: 'skewed' };
  }

  if (centerDist < 1e-3) {
    return {
      centerDist: 0,
      minDist: Math.abs(c1.radius - c2.radius),
      maxDist: c1.radius + c2.radius,
      relation: 'concentric',
    };
  }

  if (centerDist > c1.radius + c2.radius) {
    return {
      centerDist,
      minDist: centerDist - c1.radius - c2.radius,
      maxDist: centerDist + c1.radius + c2.radius,
      relation: 'disjoint',
    };
  }

  return {
    centerDist,
    minDist: Math.max(0, Math.abs(c1.radius - c2.radius) - centerDist),
    maxDist: centerDist + c1.radius + c2.radius,
    relation: 'nested',
  };
}

/**
 * Applies Free / X / Y / Z orthogonal axis lock to a 2-point measurement.
 */
export function applyAxisLock(
  p1: Vec3,
  p2Raw: Vec3,
  axisLock: MeasureAxisLock
): AxisLockedMeasureResult {
  const rawDx = p2Raw[0] - p1[0];
  const rawDy = p2Raw[1] - p1[1];
  const rawDz = p2Raw[2] - p1[2];

  let p2Effective: Vec3 = p2Raw;
  if (axisLock === 'x') {
    p2Effective = [p2Raw[0], p1[1], p1[2]];
  } else if (axisLock === 'y') {
    p2Effective = [p1[0], p2Raw[1], p1[2]];
  } else if (axisLock === 'z') {
    p2Effective = [p1[0], p1[1], p2Raw[2]];
  }

  const dx = p2Effective[0] - p1[0];
  const dy = p2Effective[1] - p1[1];
  const dz = p2Effective[2] - p1[2];
  const distance = Math.hypot(dx, dy, dz);

  return {
    p1,
    p2Raw,
    p2Effective,
    axisLock,
    distance,
    dx: axisLock === 'free' ? rawDx : dx,
    dy: axisLock === 'free' ? rawDy : dy,
    dz: axisLock === 'free' ? rawDz : dz,
  };
}

/**
 * Hardened 1-click Wall-Thickness Probe using unflipped outward `geometricNormal`.
 * Fires an inward ray along `-geometricNormal` with in-loop exit-face filtering
 * (`dot(inwardDir, candNormal) > 0.05`) and optional `#7` clipPlane check.
 * Returns `null` cleanly on open or inverted-winding meshes.
 */
export function measureWallThickness(
  hit: Pick<RaycastHit, 'point' | 'triangleIndex' | 'geometricNormal'>,
  positions: Float32Array,
  boundsRadius: number,
  bvh?: FlatBvh | null,
  clipPlane?: ClipPlaneVec4 | null
): WallThicknessResult | null {
  const entryNormal = hit.geometricNormal;
  if (!entryNormal) return null;

  const inwardDir: Vec3 = [-entryNormal[0], -entryNormal[1], -entryNormal[2]];
  const eps = Math.max(1e-4, boundsRadius * 1e-5);
  const rayOrigin = vec3Add(hit.point, vec3Scale(inwardDir, eps));
  const inwardRay: Ray = { origin: rayOrigin, direction: inwardDir };

  const acceptExit = (
    triIdx: number,
    dist: number,
    _pt: Vec3,
    candNormal: Vec3
  ): boolean => {
    if (dist <= 1e-7 || triIdx === hit.triangleIndex) {
      return false;
    }
    // Exit face must face roughly along inwardDir (rejects grazing coplanar & intermediate front walls)
    return vec3Dot(inwardDir, candNormal) > 0.05;
  };

  let exitHit: RaycastHit | null = null;
  if (bvh && bvh.nodeCount > 0) {
    exitHit = raycastFlatBvh(inwardRay, positions, bvh, {
      clipPlane,
      acceptHit: acceptExit,
    });
  } else {
    // Filtered linear scan for small meshes (<= 2_000 tris)
    const EPS = 1e-7;
    const ox = rayOrigin[0], oy = rayOrigin[1], oz = rayOrigin[2];
    const dx = inwardDir[0], dy = inwardDir[1], dz = inwardDir[2];
    const triCount = Math.floor(positions.length / 9);
    let closestT = Infinity;
    let bestTri = -1;
    let bestNorm: Vec3 = [0, 0, 1];

    for (let t = 0; t < triCount; t++) {
      if (t === hit.triangleIndex) continue;
      const base = t * 9;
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
      if (clipPlane && clipPlane[0] * px + clipPlane[1] * py + clipPlane[2] * pz + clipPlane[3] < 0) {
        continue;
      }

      const gn = measComputeTriangleNormal(positions, t);
      if (!acceptExit(t, dist, [px, py, pz], gn)) continue;

      closestT = dist;
      bestTri = t;
      bestNorm = gn;
    }

    if (bestTri >= 0) {
      exitHit = {
        point: [ox + dx * closestT, oy + dy * closestT, oz + dz * closestT],
        distance: closestT,
        triangleIndex: bestTri,
        geometricNormal: bestNorm,
      };
    }
  }

  if (!exitHit || !exitHit.geometricNormal) {
    return null;
  }

  return {
    entryPoint: hit.point,
    exitPoint: exitHit.point,
    entryNormal,
    exitNormal: exitHit.geometricNormal,
    thickness: vec3Distance(hit.point, exitHit.point),
  };
}

/**
 * Automatic 2-face angle (`∠ θ°`) and parallel-face clearance (`⊥ Dist`).
 * Uses unflipped `geometricNormal`s and strict parallel cutoff `|dot| >= 0.99999` (~0.26 deg).
 */
export function computeFaceAngleAndClearance(
  p1: Vec3,
  n1: Vec3,
  p2: Vec3,
  n2: Vec3
): FaceAngleResult {
  const u1 = vec3Normalize(n1);
  const u2 = vec3Normalize(n2);
  const dot = Math.max(-1, Math.min(1, vec3Dot(u1, u2)));
  const absDot = Math.abs(dot);
  const normalAngleDeg = Math.acos(dot) * MEAS_RAD_TO_DEG;

  if (absDot >= MEAS_PARALLEL_DOT_THRESHOLD) {
    const perpDistance = Math.abs(vec3Dot(vec3Sub(p2, p1), u1));
    return {
      isParallel: true,
      isNearParallel: false,
      angleDeg: 0,
      normalAngleDeg,
      perpDistance,
    };
  }

  const angleDeg = Math.acos(absDot) * MEAS_RAD_TO_DEG;
  return {
    isParallel: false,
    isNearParallel: angleDeg <= MEAS_NEAR_PARALLEL_DEG,
    angleDeg,
    normalAngleDeg,
    perpDistance: null,
  };
}

/**
 * Formats a length in mm or inches (`2` decimals for mm, `3` decimals for inches).
 */
export function formatMeasureLength(mm: number, unit: MeasureUnit, withUnit = true): string {
  if (!Number.isFinite(mm)) return withUnit ? `0.00 ${unit}` : '0.00';
  if (unit === 'in') {
    const val = (mm / MEAS_MM_PER_INCH).toFixed(3);
    return withUnit ? `${val} in` : val;
  }
  const val = mm.toFixed(2);
  return withUnit ? `${val} mm` : val;
}

export function cycleAxisLock(
  current: MeasureAxisLock,
  reverse = false,
  is2d = false
): MeasureAxisLock {
  const order: readonly MeasureAxisLock[] = is2d ? ['free', 'x', 'y'] : ['free', 'x', 'y', 'z'];
  const idx = Math.max(0, order.indexOf(current));
  const next = reverse
    ? (idx - 1 + order.length) % order.length
    : (idx + 1) % order.length;
  return order[next];
}

export function cycleMeasureSubMode(current: MeasureSubMode): MeasureSubMode {
  if (current === '2pt') return 'wall';
  if (current === 'wall') return 'angle';
  return '2pt';
}

/**
 * Computes the exact 3-point protractor angle at `apex` between arms `apex -> p1` and `apex -> p2`.
 * Returns `null` cleanly if either arm is degenerate (p1 === apex or p2 === apex).
 */
export function computeThreePointAngle(
  p1: Vec3,
  apex: Vec3,
  p2: Vec3
): ThreePointAngleResult | null {
  const v1 = vec3Sub(p1, apex);
  const v2 = vec3Sub(p2, apex);
  const len1 = vec3Length(v1);
  const len2 = vec3Length(v2);
  if (len1 < 1e-6 || len2 < 1e-6) {
    return null;
  }
  const u1: Vec3 = [v1[0] / len1, v1[1] / len1, v1[2] / len1];
  const u2: Vec3 = [v2[0] / len2, v2[1] / len2, v2[2] / len2];
  const dot = Math.max(-1, Math.min(1, vec3Dot(u1, u2)));
  const angleDeg = Math.acos(dot) * MEAS_RAD_TO_DEG;
  return {
    p1,
    apex,
    p2,
    angleDeg,
    reflexAngleDeg: 360 - angleDeg,
    arm1Length: len1,
    arm2Length: len2,
  };
}

/**
 * Tessellates a smooth 3D circular arc in the plane of `(p1, apex, p2)` for WebGL2 line rendering.
 * Returns `segments + 1` points along the arc, or `[]` if degenerate.
 */
export function tessellateAngleArc(
  p1: Vec3,
  apex: Vec3,
  p2: Vec3,
  segments = 16
): Vec3[] {
  const v1 = vec3Sub(p1, apex);
  const v2 = vec3Sub(p2, apex);
  const len1 = vec3Length(v1);
  const len2 = vec3Length(v2);
  if (len1 < 1e-6 || len2 < 1e-6) return [];

  const u1: Vec3 = [v1[0] / len1, v1[1] / len1, v1[2] / len1];
  const u2: Vec3 = [v2[0] / len2, v2[1] / len2, v2[2] / len2];
  const dot = Math.max(-1, Math.min(1, vec3Dot(u1, u2)));
  const theta = Math.acos(dot);
  if (theta < 1e-4) return [];

  // Orthonormal second basis vector in the (u1, u2) plane
  const proj: Vec3 = [u2[0] - dot * u1[0], u2[1] - dot * u1[1], u2[2] - dot * u1[2]];
  const projLen = vec3Length(proj);
  let perp: Vec3;
  if (projLen > 1e-6) {
    perp = [proj[0] / projLen, proj[1] / projLen, proj[2] / projLen];
  } else {
    // 180-degree straight angle: pick arbitrary perpendicular axis
    const ref: Vec3 = Math.abs(u1[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    perp = vec3Normalize(vec3Cross(u1, ref));
  }

  const radius = Math.min(len1, len2) * 0.35;
  const safeSegs = Math.max(4, Math.min(64, Math.floor(segments)));
  const pts: Vec3[] = [];
  for (let i = 0; i <= safeSegs; i++) {
    const a = (i / safeSegs) * theta;
    const ca = Math.cos(a) * radius;
    const sa = Math.sin(a) * radius;
    pts.push([
      apex[0] + u1[0] * ca + perp[0] * sa,
      apex[1] + u1[1] * ca + perp[1] * sa,
      apex[2] + u1[2] * ca + perp[2] * sa,
    ]);
  }
  return pts;
}

/**
 * Allocates the next available `M1`..`M5` kept-measurement badge ID (never collides with `#1`..`#N` Spatial Pins).
 */
export function nextKeptMeasurementId(existing: readonly KeptMeasurement[]): string | null {
  if (existing.length >= MAX_KEPT_MEASUREMENTS) return null;
  const used = new Set(existing.map((m) => m.id));
  for (let i = 1; i <= MAX_KEPT_MEASUREMENTS; i++) {
    const id = `M${i}`;
    if (!used.has(id)) return id;
  }
  return null;
}

/**
 * Detects whether a 2-Pt measurement between two snapped points measures the radius
 * (`Center <-> Rim`) of the same detected circle feature.
 */
export function detectCircleRadiusMeasurement(
  p1Kind: MeasureSnapKind | null,
  p1Circle: DetectedCircleFeature | null,
  p2Kind: MeasureSnapKind | null,
  p2Circle: DetectedCircleFeature | null
): CircleRadiusResult | null {
  if (!p1Circle || !p2Circle || p1Circle.id !== p2Circle.id) return null;
  if (p1Kind === 'center' && p2Kind === 'rim') {
    return {
      circle: p1Circle,
      radius: p1Circle.radius,
      diameter: p1Circle.diameter,
      relation: 'center_to_rim',
    };
  }
  if (p1Kind === 'rim' && p2Kind === 'center') {
    return {
      circle: p1Circle,
      radius: p1Circle.radius,
      diameter: p1Circle.diameter,
      relation: 'rim_to_center',
    };
  }
  return null;
}

/**
 * Classifies the 3D plane formed by `(p1, apex, p2)` into a concise CAD label.
 */
export function classifyAnglePlaneLabel(normal: Vec3 | null, apex: Vec3): string {
  if (!normal) return 'Collinear';
  const ax = Math.abs(normal[0]);
  const ay = Math.abs(normal[1]);
  const az = Math.abs(normal[2]);
  if (az > 0.995) return `XY Plane (Z=${apex[2].toFixed(1)})`;
  if (ay > 0.995) return `XZ Plane (Y=${apex[1].toFixed(1)})`;
  if (ax > 0.995) return `YZ Plane (X=${apex[0].toFixed(1)})`;
  return 'Oblique 3D Plane';
}

function measClipSegmentToAngleTriangle(
  q0: Vec3,
  q1: Vec3,
  apex: Vec3,
  a: Vec3,
  b: Vec3,
  d00: number,
  d01: number,
  d11: number,
  denom: number
): [Vec3, Vec3] | null {
  const w0 = vec3Sub(q0, apex);
  const u0 = (d11 * vec3Dot(w0, a) - d01 * vec3Dot(w0, b)) / denom;
  const v0 = (d00 * vec3Dot(w0, b) - d01 * vec3Dot(w0, a)) / denom;
  const w1 = vec3Sub(q1, apex);
  const u1 = (d11 * vec3Dot(w1, a) - d01 * vec3Dot(w1, b)) / denom;
  const v1 = (d00 * vec3Dot(w1, b) - d01 * vec3Dot(w1, a)) / denom;

  let t0 = 0;
  let t1 = 1;
  const constraints: Array<[number, number]> = [
    [u0, u1 - u0],
    [v0, v1 - v0],
    [1 - u0 - v0, -(u1 - u0) - (v1 - v0)],
  ];
  for (let i = 0; i < constraints.length; i++) {
    const [val0, dVal] = constraints[i];
    const p = -dVal;
    const q = val0 + 0.004;
    if (Math.abs(p) < 1e-8) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
  }
  if (t1 - t0 < 1e-4) return null;
  const dq = vec3Sub(q1, q0);
  return [vec3Add(q0, vec3Scale(dq, t0)), vec3Add(q0, vec3Scale(dq, t1))];
}

/**
 * Computes the complete 3D Angle Plane surface geometry for `(p1, apex, p2)`:
 * - Translucent plane triangle (`planeTriangles`)
 * - 3D in-plane grid lines (`planeGridLines`)
 * - 3D circular arc sector (`arcSectorTriangles`) & rim curve (`arcCurvePoints`)
 * - Analytical plane-vs-mesh intersection seam lines (`seamLines`) clipped inside the angle triangle
 */
export function computeAnglePlaneGeometry(
  p1: Vec3,
  apex: Vec3,
  p2: Vec3,
  meshPositions?: Float32Array | null,
  gridSubdivisions = 5,
  arcSegments = 24
): AnglePlaneGeometry | null {
  const a = vec3Sub(p1, apex);
  const b = vec3Sub(p2, apex);
  const la = vec3Length(a);
  const lb = vec3Length(b);
  if (la < 1e-6 || lb < 1e-6) return null;

  const ua: Vec3 = [a[0] / la, a[1] / la, a[2] / la];
  const ub: Vec3 = [b[0] / lb, b[1] / lb, b[2] / lb];
  const dot = Math.max(-1, Math.min(1, vec3Dot(ua, ub)));
  const rad = Math.acos(dot);

  const cross = vec3Cross(ua, ub);
  const crossLen = vec3Length(cross);
  const normal: Vec3 | null =
    crossLen > 1e-6 ? [cross[0] / crossLen, cross[1] / crossLen, cross[2] / crossLen] : null;
  const planeLabel = classifyAnglePlaneLabel(normal, apex);

  const planeTriangles = new Float32Array([
    p1[0], p1[1], p1[2],
    apex[0], apex[1], apex[2],
    p2[0], p2[1], p2[2],
  ]);

  // 3D in-plane grid lines parallel to both legs
  const gridArr: number[] = [];
  const steps = Math.max(2, Math.min(10, Math.floor(gridSubdivisions)));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const aStart = vec3Add(apex, vec3Scale(a, t));
    const aEnd = vec3Add(aStart, vec3Scale(b, 1 - t));
    gridArr.push(aStart[0], aStart[1], aStart[2], aEnd[0], aEnd[1], aEnd[2]);

    const bStart = vec3Add(apex, vec3Scale(b, t));
    const bEnd = vec3Add(bStart, vec3Scale(a, 1 - t));
    gridArr.push(bStart[0], bStart[1], bStart[2], bEnd[0], bEnd[1], bEnd[2]);
  }

  // Orthonormal in-plane second basis vector for true 3D arc sector
  const proj = vec3Sub(ub, vec3Scale(ua, dot));
  const projLen = vec3Length(proj);
  let vOrtho: Vec3 | null = null;
  if (projLen > 1e-6) {
    vOrtho = [proj[0] / projLen, proj[1] / projLen, proj[2] / projLen];
  }

  const arcR = Math.min(la, lb) * 0.30;
  const arcCurvePoints: Vec3[] = [];
  const sectorArr: number[] = [];
  let badgeAnchor: Vec3 = [apex[0], apex[1], apex[2]];

  if (vOrtho && rad > 1e-4) {
    const segs = Math.max(6, Math.min(48, Math.floor(arcSegments)));
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * rad;
      const dir = vec3Add(vec3Scale(ua, Math.cos(theta)), vec3Scale(vOrtho, Math.sin(theta)));
      const pt = vec3Add(apex, vec3Scale(dir, arcR));
      arcCurvePoints.push(pt);
      if (i > 0) {
        const prev = arcCurvePoints[i - 1];
        sectorArr.push(
          apex[0], apex[1], apex[2],
          prev[0], prev[1], prev[2],
          pt[0], pt[1], pt[2]
        );
      }
    }
    const halfT = rad * 0.5;
    const bis = vec3Add(vec3Scale(ua, Math.cos(halfT)), vec3Scale(vOrtho, Math.sin(halfT)));
    badgeAnchor = vec3Add(apex, vec3Scale(bis, arcR * 1.45));
  }

  // Analytical plane-vs-mesh intersection seams clipped inside the angle triangle
  const seamArr: number[] = [];
  if (normal && meshPositions && meshPositions.length >= 9) {
    const dPlane = vec3Dot(normal, apex);
    const d00 = vec3Dot(a, a);
    const d01 = vec3Dot(a, b);
    const d11 = vec3Dot(b, b);
    const denom = d00 * d11 - d01 * d01;
    if (Math.abs(denom) > 1e-6) {
      const triCount = Math.floor(meshPositions.length / 9);
      // Cap seam iteration on gigantic meshes to keep interactive 60fps
      const maxTris = Math.min(triCount, 60_000);
      for (let t = 0; t < maxTris; t++) {
        const base = t * 9;
        const v0: Vec3 = [meshPositions[base], meshPositions[base + 1], meshPositions[base + 2]];
        const v1: Vec3 = [meshPositions[base + 3], meshPositions[base + 4], meshPositions[base + 5]];
        const v2: Vec3 = [meshPositions[base + 6], meshPositions[base + 7], meshPositions[base + 8]];

        const ds0 = vec3Dot(normal, v0) - dPlane;
        const ds1 = vec3Dot(normal, v1) - dPlane;
        const ds2 = vec3Dot(normal, v2) - dPlane;

        // Fast reject: all vertices strictly on same side of plane
        if ((ds0 > 1e-5 && ds1 > 1e-5 && ds2 > 1e-5) || (ds0 < -1e-5 && ds1 < -1e-5 && ds2 < -1e-5)) {
          continue;
        }
        // Skip triangles coplanar with the angle plane
        const tn = measComputeTriangleNormal(meshPositions, t);
        if (Math.abs(vec3Dot(tn, normal)) > 0.992) {
          continue;
        }

        const triPts: [Vec3, Vec3, Vec3] = [v0, v1, v2];
        const ds: [number, number, number] = [ds0, ds1, ds2];
        const hits: Vec3[] = [];
        for (let i = 0; i < 3; i++) {
          const j = (i + 1) % 3;
          if ((ds[i] > 0 && ds[j] < 0) || (ds[i] < 0 && ds[j] > 0)) {
            const frac = ds[i] / (ds[i] - ds[j]);
            hits.push(vec3Add(triPts[i], vec3Scale(vec3Sub(triPts[j], triPts[i]), frac)));
          } else if (Math.abs(ds[i]) <= 1e-5) {
            hits.push(triPts[i]);
          }
        }
        if (hits.length >= 2) {
          const clipped = measClipSegmentToAngleTriangle(
            hits[0],
            hits[1],
            apex,
            a,
            b,
            d00,
            d01,
            d11,
            denom
          );
          if (clipped) {
            seamArr.push(
              clipped[0][0], clipped[0][1], clipped[0][2],
              clipped[1][0], clipped[1][1], clipped[1][2]
            );
          }
        }
      }
    }
  }

  return {
    planeLabel,
    normal,
    planeTriangles,
    planeGridLines: new Float32Array(gridArr),
    arcSectorTriangles: new Float32Array(sectorArr),
    arcCurvePoints,
    seamLines: new Float32Array(seamArr),
    badgeAnchor,
  };
}

/**
 * Computes 4-tier Mark 7 snap marker opacity & scale:
 * Tier 1: Baseline compact dots (`baselineDotOpacity`)
 * Tier 2: Face Auto-Reveal elevation (`onHoveredFace`)
 * Tier 3: Invisible Proximity Boost (`cursorDistPx <= proximityRadiusPx`)
 * Tier 4: Magnetic Lock (`isLocked`)
 */
export function computeSnapMarkerVisibility(
  settings: Pick<MeasureVisualSettings, 'baselineDotOpacity' | 'faceAutoReveal' | 'proximityRadiusPx'>,
  isLocked: boolean,
  onHoveredFace: boolean,
  cursorDistPx: number
): { opacity: number; scale: number } {
  if (isLocked) {
    return { opacity: 1.0, scale: 1.22 };
  }
  let opacity = Math.max(0, Math.min(0.85, settings.baselineDotOpacity));
  let scale = 0.56;

  if (settings.faceAutoReveal && onHoveredFace) {
    opacity = Math.max(opacity, 0.92);
    scale = Math.max(scale, 0.98);
  }
  const radius = Math.max(20, settings.proximityRadiusPx);
  if (Number.isFinite(cursorDistPx) && cursorDistPx <= radius) {
    const proxT = Math.max(0, 1 - cursorDistPx / radius);
    opacity = Math.max(opacity, Math.min(1.0, 0.55 + proxT * 0.5));
    scale = Math.max(scale, 0.88 + proxT * 0.27);
  }
  return { opacity, scale };
}

/**
 * Formats a kept M1–M5 measurement label in the requested display unit (`mm` or `in`),
 * reusing `radiusMm`, `angleDeg`, `distance`, and `circleDiameter`.
 */
export function formatKeptMeasurementLabel(
  km: Pick<
    KeptMeasurement,
    'mode' | 'p2' | 'distance' | 'angleDeg' | 'circleDiameter' | 'radiusMm' | 'label'
  >,
  unit: MeasureUnit
): string {
  if (km.mode === 'angle' && typeof km.angleDeg === 'number' && Number.isFinite(km.angleDeg)) {
    return `∠${km.angleDeg.toFixed(1)}°`;
  }
  if (typeof km.radiusMm === 'number' && Number.isFinite(km.radiusMm)) {
    return `R ${formatMeasureLength(km.radiusMm, unit)}`;
  }
  if (km.mode === 'wall' && typeof km.distance === 'number' && Number.isFinite(km.distance)) {
    return `Wall ${formatMeasureLength(km.distance, unit)}`;
  }
  if (km.p2 === null && typeof km.circleDiameter === 'number' && Number.isFinite(km.circleDiameter)) {
    return `Ø${formatMeasureLength(km.circleDiameter, unit)}`;
  }
  if (typeof km.distance === 'number' && Number.isFinite(km.distance)) {
    return formatMeasureLength(km.distance, unit);
  }
  return km.label;
}
