// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  applyAxisLock,
  buildMeshMeasureCache,
  classifyAnglePlaneLabel,
  computeAnglePlaneGeometry,
  computeCirclePairSpacing,
  computeFaceAngleAndClearance,
  computeMmPerPixelAtPoint,
  computeSnapMarkerVisibility,
  computeThreePointAngle,
  cycleAxisLock,
  cycleMeasureSubMode,
  DEFAULT_MEASURE_SNAP_FILTERS,
  DEFAULT_MEASURE_VISUAL_SETTINGS,
  detectCircleRadiusMeasurement,
  fitCircle2d,
  formatMeasureLength,
  MAX_KEPT_MEASUREMENTS,
  measureWallThickness,
  nextKeptMeasurementId,
  projectPointOntoCircleRim,
  snapMeasurementHit,
  tessellateAngleArc,
  type DetectedCircleFeature,
  type KeptMeasurement,
} from '../src/shared/cadMeasure.ts';
import { raycastMesh, type Vec3 } from '../src/shared/math3d.ts';
import { parseOffMesh, type ParsedMesh } from '../src/shared/offParser.ts';
import { formatSpatialPromptPayload } from '../src/shared/spatialPins.ts';

function buildCylinderOff(radius: number, height: number, segments: number, cx = 0, cy = 0): string {
  const verts: Array<[number, number, number]> = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    verts.push([cx + radius * Math.cos(a), cy + radius * Math.sin(a), 0]);
  }
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    verts.push([cx + radius * Math.cos(a), cy + radius * Math.sin(a), height]);
  }
  const faces: number[][] = [];
  // Bottom cap (outward -Z)
  const bot: number[] = [];
  for (let i = segments - 1; i >= 0; i--) bot.push(i);
  faces.push(bot);
  // Top cap (outward +Z)
  const top: number[] = [];
  for (let i = 0; i < segments; i++) top.push(segments + i);
  faces.push(top);
  // Side quads (triangulated to mimic Manifold CSG)
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    faces.push([i, j, segments + j]);
    faces.push([i, segments + j, segments + i]);
  }
  const lines = [`OFF`, `${verts.length} ${faces.length} 0`];
  for (const v of verts) lines.push(`${v[0]} ${v[1]} ${v[2]}`);
  for (const f of faces) lines.push(`${f.length} ${f.join(' ')}`);
  return lines.join('\n');
}

function buildTriangulatedBoxOff(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  invertWinding = false
): string {
  const verts = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const tris: Array<[number, number, number]> = [
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 3, 2], [0, 2, 1], // -Z
    [0, 1, 5], [0, 5, 4], // -Y
    [2, 3, 7], [2, 7, 6], // +Y
    [1, 2, 6], [1, 6, 5], // +X
    [3, 0, 4], [3, 4, 7], // -X
  ];
  const lines = [`OFF`, `${verts.length} ${tris.length} 0`];
  for (const v of verts) lines.push(v.join(' '));
  for (const [a, b, c] of tris) {
    lines.push(invertWinding ? `3 ${a} ${c} ${b}` : `3 ${a} ${b} ${c}`);
  }
  return lines.join('\n');
}

function buildUvSphereOff(radius: number, lonSegs: number, latSegs: number): string {
  const verts: Array<[number, number, number]> = [];
  verts.push([0, 0, radius]); // 0: north pole
  for (let lat = 1; lat < latSegs; lat++) {
    const phi = (lat / latSegs) * Math.PI;
    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    for (let lon = 0; lon < lonSegs; lon++) {
      const th = (lon / lonSegs) * Math.PI * 2;
      verts.push([radius * sinP * Math.cos(th), radius * sinP * Math.sin(th), radius * cosP]);
    }
  }
  const southIdx = verts.length;
  verts.push([0, 0, -radius]);

  const tris: Array<[number, number, number]> = [];
  for (let lon = 0; lon < lonSegs; lon++) {
    const next = (lon + 1) % lonSegs;
    tris.push([0, 1 + lon, 1 + next]);
  }
  for (let lat = 1; lat < latSegs - 1; lat++) {
    const r0 = 1 + (lat - 1) * lonSegs;
    const r1 = 1 + lat * lonSegs;
    for (let lon = 0; lon < lonSegs; lon++) {
      const next = (lon + 1) % lonSegs;
      tris.push([r0 + lon, r1 + lon, r1 + next]);
      tris.push([r0 + lon, r1 + next, r0 + next]);
    }
  }
  const lastRing = 1 + (latSegs - 2) * lonSegs;
  for (let lon = 0; lon < lonSegs; lon++) {
    const next = (lon + 1) % lonSegs;
    tris.push([lastRing + lon, southIdx, lastRing + next]);
  }

  const lines = [`OFF`, `${verts.length} ${tris.length} 0`];
  for (const v of verts) lines.push(v.join(' '));
  for (const t of tris) lines.push(`3 ${t.join(' ')}`);
  return lines.join('\n');
}

describe('Precision 3D CAD Measurement Engine (Phase 1)', () => {
  it('retains indexed geometry in parseOffMesh and excludes 0-degree CSG diagonals from featureMidpoints', () => {
    const mesh = parseOffMesh(buildTriangulatedBoxOff(0, 0, 0, 20, 10, 5));
    assert.ok(mesh.uniqueVertices && mesh.uniqueVertices.length === 8 * 3);
    assert.ok(mesh.triangleVertexIndices && mesh.triangleVertexIndices.length === 12 * 3);
    assert.ok(mesh.boundaryEdgeIndices && mesh.boundaryEdgeIndices.length >= 12 * 2);

    const cache = buildMeshMeasureCache(mesh);
    // A triangulated box has 18 total edges: 12 sharp 90° edges + 6 flat 0° face diagonals.
    // Dihedral filter (> 15°) MUST keep only the 12 real box edges!
    assert.equal(cache.featureMidpoints.length, 12);
    assert.equal(cache.circles.length, 0);
  });

  it('detects circles/holes across $fn=8, 12, 16, 32 via plane-constrained loop tracing and rejects hexes, squares, and UV sphere bands', () => {
    for (const segs of [8, 12, 16, 32]) {
      const cyl = parseOffMesh(buildCylinderOff(5, 10, segs, 15, -8));
      const cache = buildMeshMeasureCache(cyl);
      assert.equal(cache.circles.length, 2, `Expected top & bottom rims for $fn=${segs}`);
      for (const c of cache.circles) {
        assert.ok(Math.abs(c.diameter - 10) < 1e-3, `Expected Ø10 for $fn=${segs}, got ${c.diameter}`);
        assert.ok(Math.abs(c.center[0] - 15) < 1e-3);
        assert.ok(Math.abs(c.center[1] - (-8)) < 1e-3);
        assert.equal(c.segments, segs);
        assert.equal(c.lowResolution, segs < 16);
      }
    }

    // $fn=6 hex nut MUST be rejected (N < 8)
    const hex = parseOffMesh(buildCylinderOff(5, 10, 6));
    assert.equal(buildMeshMeasureCache(hex).circles.length, 0);

    // Smooth UV sphere latitude rings MUST be rejected (sphere-band exclusion)
    const sphere = parseOffMesh(buildUvSphereOff(10, 16, 12));
    assert.equal(buildMeshMeasureCache(sphere).circles.length, 0);

    // Direct fitCircle2d accuracy check
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      pts.push([3 + 4 * Math.cos(a), -2 + 4 * Math.sin(a)]);
    }
    const fit = fitCircle2d(pts);
    assert.ok(fit);
    assert.ok(Math.abs(fit.cx - 3) < 1e-6);
    assert.ok(Math.abs(fit.cy - (-2)) < 1e-6);
    assert.ok(Math.abs(fit.radius - 4) < 1e-6);
  });

  it('computes coplanar-guarded Ctr | Min | Max circle spacing and disables Min/Max for skewed/non-coplanar pairs', () => {
    const mkCircle = (center: Vec3, radius: number, normal: Vec3 = [0, 0, 1]): DetectedCircleFeature => ({
      id: 1,
      center,
      normal,
      radius,
      diameter: radius * 2,
      segments: 32,
      lowResolution: false,
      flatToFlatErrorPct: 0.48,
      rimPoints: [],
    });

    // Disjoint coplanar holes (center dist 20, r1=4, r2=3 -> min=13, max=27)
    const disjoint = computeCirclePairSpacing(mkCircle([0, 0, 5], 4), mkCircle([20, 0, 5], 3));
    assert.equal(disjoint.relation, 'disjoint');
    assert.ok(Math.abs(disjoint.centerDist - 20) < 1e-6);
    assert.ok(Math.abs((disjoint.minDist ?? 0) - 13) < 1e-6);
    assert.ok(Math.abs((disjoint.maxDist ?? 0) - 27) < 1e-6);

    // Concentric counterbore (center dist 0, r1=5, r2=2 -> min=|r1-r2|=3, max=7)
    const concentric = computeCirclePairSpacing(mkCircle([0, 0, 5], 5), mkCircle([0, 0, 5], 2));
    assert.equal(concentric.relation, 'concentric');
    assert.equal(concentric.centerDist, 0);
    assert.ok(Math.abs((concentric.minDist ?? 0) - 3) < 1e-6);
    assert.ok(Math.abs((concentric.maxDist ?? 0) - 7) < 1e-6);

    // Coaxial non-coplanar (Z=0 vs Z=10) -> minDist & maxDist MUST be null
    const coaxial = computeCirclePairSpacing(mkCircle([0, 0, 0], 5), mkCircle([0, 0, 10], 5));
    assert.equal(coaxial.relation, 'skewed');
    assert.equal(coaxial.minDist, null);
    assert.equal(coaxial.maxDist, null);
  });

  it('snaps to vertices, feature midpoints, and circle centers using depthAlongView mmPerPx', () => {
    const mesh = parseOffMesh(buildTriangulatedBoxOff(0, 0, 0, 20, 10, 5));
    const cache = buildMeshMeasureCache(mesh);

    const mmPerPx = computeMmPerPixelAtPoint(
      [10, 5, 5],
      [10, 5, 55],
      [0, 0, -1],
      50,
      Math.PI / 4,
      'perspective',
      500
    );
    assert.ok(mmPerPx > 0.05 && mmPerPx < 0.2);

    // Near corner (0,0,5) -> snaps to exact vertex
    const vtxHit = raycastMesh({ origin: [0.2, 0.2, 20], direction: [0, 0, -1] }, mesh.positions);
    assert.ok(vtxHit);
    const snappedVtx = snapMeasurementHit(vtxHit, cache, mmPerPx, true);
    assert.equal(snappedVtx.snapKind, 'vertex');
    assert.deepEqual(snappedVtx.point, [0, 0, 5]);

    // Near midpoint (10, 0, 5) of sharp top-front edge -> snaps to midpoint
    const midHit = raycastMesh({ origin: [10.1, 0.1, 20], direction: [0, 0, -1] }, mesh.positions);
    assert.ok(midHit);
    const snappedMid = snapMeasurementHit(midHit, cache, mmPerPx, true);
    assert.equal(snappedMid.snapKind, 'midpoint');
    assert.deepEqual(snappedMid.point, [10, 0, 5]);

    // Center of top face (10, 5, 5) snaps to Mark 7 geometric face_center (NOT a diagonal midpoint)
    const diagHit = raycastMesh({ origin: [10, 5, 20], direction: [0, 0, -1] }, mesh.positions);
    assert.ok(diagHit);
    const snappedFace = snapMeasurementHit(diagHit, cache, mmPerPx, true);
    assert.equal(snappedFace.snapKind, 'face_center');
    assert.ok(Math.abs(snappedFace.point[0] - 10) < 1e-6);
    assert.ok(Math.abs(snappedFace.point[1] - 5) < 1e-6);
    assert.ok(Math.abs(snappedFace.point[2] - 5) < 1e-6);

    // Disabling faceCenter filter falls back to raw 'surface' (never the flat 0-deg diagonal!)
    const snappedNoFac = snapMeasurementHit(diagHit, cache, mmPerPx, true, {
      filters: { ...DEFAULT_MEASURE_SNAP_FILTERS, faceCenter: false },
    });
    assert.equal(snappedNoFac.snapKind, 'surface');

    // Off-center interior point on top face stays 'surface'
    const offCenterHit = raycastMesh({ origin: [4.2, 7.3, 20], direction: [0, 0, -1] }, mesh.positions);
    assert.ok(offCenterHit);
    const snappedOffCenter = snapMeasurementHit(offCenterHit, cache, mmPerPx, true);
    assert.equal(snappedOffCenter.snapKind, 'surface');

    // snapEnabled = false bypasses vertex snap
    const unsnapped = snapMeasurementHit(vtxHit, cache, mmPerPx, false);
    assert.equal(unsnapped.snapKind, 'surface');
  });

  it('measures wall thickness accurately using unflipped geometricNormal, handles large radius, and returns null on inverted/open meshes', () => {
    // Solid 20x10x5 box: top face at Z=5 -> opposite bottom face at Z=0 => 5.00 mm
    const box = parseOffMesh(buildTriangulatedBoxOff(0, 0, 0, 20, 10, 5));
    const topHit = raycastMesh({ origin: [10, 5, 20], direction: [0, 0, -1] }, box.positions);
    assert.ok(topHit);
    const wall = measureWallThickness(topHit, box.positions, box.bounds.radius);
    assert.ok(wall);
    assert.ok(Math.abs(wall.thickness - 5.0) < 1e-4, `Expected 5.00 mm, got ${wall.thickness}`);

    // Large-radius thin plate (R ~ 510, thickness = 2.00 mm) preserves sub-micron precision via vec3Distance
    const bigPlate = parseOffMesh(buildTriangulatedBoxOff(-500, -500, 0, 500, 500, 2));
    const bigHit = raycastMesh({ origin: [0, 0, 50], direction: [0, 0, -1] }, bigPlate.positions);
    assert.ok(bigHit);
    const bigWall = measureWallThickness(bigHit, bigPlate.positions, bigPlate.bounds.radius);
    assert.ok(bigWall);
    assert.ok(Math.abs(bigWall.thickness - 2.0) < 1e-4, `Expected 2.00 mm on big plate, got ${bigWall.thickness}`);

    // Inverted-winding box MUST return null cleanly (not shoot outward!)
    const inverted = parseOffMesh(buildTriangulatedBoxOff(0, 0, 0, 20, 10, 5, true));
    const invHit = raycastMesh({ origin: [10, 5, 20], direction: [0, 0, -1] }, inverted.positions);
    assert.ok(invHit);
    assert.equal(measureWallThickness(invHit, inverted.positions, inverted.bounds.radius), null);
  });

  it('applies Free/X/Y/Z axis lock, computes 2-face parallel clearance & angles, and formats mm/in + rich Agent telemetry', () => {
    const p1: Vec3 = [1, 2, 3];
    const p2: Vec3 = [11, 7, 15];
    assert.ok(Math.abs(applyAxisLock(p1, p2, 'x').distance - 10) < 1e-6);
    assert.ok(Math.abs(applyAxisLock(p1, p2, 'y').distance - 5) < 1e-6);
    assert.ok(Math.abs(applyAxisLock(p1, p2, 'z').distance - 12) < 1e-6);
    assert.equal(cycleAxisLock('free'), 'x');
    assert.equal(cycleAxisLock('z'), 'free');
    assert.equal(cycleAxisLock('free', true), 'z');

    // Parallel faces (|dot| >= 0.99999)
    const par = computeFaceAngleAndClearance([0, 0, 0], [0, 0, 1], [10, 10, 6], [0, 0, -1]);
    assert.equal(par.isParallel, true);
    assert.ok(Math.abs((par.perpDistance ?? 0) - 6) < 1e-6);

    // 45-degree chamfer face
    const s2 = Math.SQRT1_2;
    const ang45 = computeFaceAngleAndClearance([0, 0, 0], [0, 0, 1], [5, 0, 5], [s2, 0, s2]);
    assert.equal(ang45.isParallel, false);
    assert.ok(Math.abs(ang45.angleDeg - 45) < 1e-4);

    // 1-degree near-parallel face is NOT parallel (strict 0.99999 cutoff!), flagged isNearParallel
    const rad1 = (1 * Math.PI) / 180;
    const nearPar = computeFaceAngleAndClearance([0, 0, 0], [0, 0, 1], [10, 0, 5], [Math.sin(rad1), 0, Math.cos(rad1)]);
    assert.equal(nearPar.isParallel, false);
    assert.equal(nearPar.isNearParallel, true);

    assert.equal(formatMeasureLength(25.4, 'mm'), '25.40 mm');
    assert.equal(formatMeasureLength(25.4, 'in'), '1.000 in');

    // Rich Agent telemetry formatting
    const wallPayload = formatSpatialPromptPayload({
      displayName: 'shell.scad',
      mode: '3d',
      bounds: null,
      triangleCount: 12,
      cameraPose: null,
      pins: [],
      overrides: {},
      measurement: {
        p1: [10, 5, 5],
        p2: [10, 5, 3],
        distance: 2,
        mode: 'wall',
        wallNormal: [0, 0, 1],
      },
    });
    assert.ok(wallPayload.includes('Wall thickness at [10.00, 5.00, 5.00] mm'));
    assert.ok(wallPayload.includes('2.00 mm'));
  });

  it('computes 3-point Protractor angles, tessellates 16-segment arcs, allocates M1-M5 IDs with 5/5 cap, and formats Phase 2 Agent telemetry', () => {
    const rightAng = computeThreePointAngle([10, 0, 0], [0, 0, 0], [0, 10, 0]);
    assert.ok(rightAng);
    assert.ok(Math.abs(rightAng.angleDeg - 90) < 1e-6);
    assert.ok(Math.abs(rightAng.reflexAngleDeg - 270) < 1e-6);

    const ang45 = computeThreePointAngle([10, 0, 0], [0, 0, 0], [10, 10, 0]);
    assert.ok(ang45);
    assert.ok(Math.abs(ang45.angleDeg - 45) < 1e-5);

    // Degenerate p1 === apex returns null cleanly
    assert.equal(computeThreePointAngle([0, 0, 0], [0, 0, 0], [10, 0, 0]), null);

    const arcPts = tessellateAngleArc([10, 0, 0], [0, 0, 0], [0, 10, 0], 16);
    assert.equal(arcPts.length, 17);
    for (const pt of arcPts) {
      assert.ok(Math.abs(Math.hypot(pt[0], pt[1], pt[2]) - 3.5) < 1e-5);
    }
    assert.equal(tessellateAngleArc([0, 0, 0], [0, 0, 0], [10, 0, 0]).length, 0);

    // W cycle: 2pt -> wall -> angle -> 2pt
    assert.equal(cycleMeasureSubMode('2pt'), 'wall');
    assert.equal(cycleMeasureSubMode('wall'), 'angle');
    assert.equal(cycleMeasureSubMode('angle'), '2pt');

    // M1-M5 ID allocation and 5/5 cap
    const kept: KeptMeasurement[] = [];
    for (let i = 1; i <= MAX_KEPT_MEASUREMENTS; i++) {
      const id = nextKeptMeasurementId(kept);
      assert.equal(id, `M${i}`);
      kept.push({
        id: id!,
        mode: '2pt',
        p1: [0, 0, 0],
        p2: [i * 5, 0, 0],
        distance: i * 5,
        label: `${(i * 5).toFixed(2)} mm`,
        anchor: [i * 2.5, 0, 0],
      });
    }
    assert.equal(nextKeptMeasurementId(kept), null);
    // Deleting M2 allows M2 to be cleanly reused
    const withoutM2 = kept.filter((k) => k.id !== 'M2');
    assert.equal(nextKeptMeasurementId(withoutM2), 'M2');

    // Phase 2 Protractor + M1..M5 Agent telemetry
    const payload = formatSpatialPromptPayload({
      displayName: 'bracket.scad',
      mode: '3d',
      bounds: null,
      triangleCount: 12,
      cameraPose: null,
      pins: [],
      overrides: {},
      measurement: {
        p1: [10, 0, 0],
        apex: [0, 0, 0],
        p2: [0, 10, 0],
        distance: null,
        mode: 'angle',
        angleDeg: 90,
      },
      keptMeasurements: kept.slice(0, 2),
    });
    assert.ok(payload.includes('Protractor Angle:'));
    assert.ok(payload.includes('∠=90.0°'));
    assert.ok(payload.includes('Saved Measurements (2):'));
    assert.ok(payload.includes('- M1: 5.00 mm'));
  });

  it('Mark 7: extracts planar face clusters with area-weighted centroids and boundary edges', () => {
    const mesh = parseOffMesh(buildTriangulatedBoxOff(0, 0, 0, 20, 10, 6));
    const cache = buildMeshMeasureCache(mesh);
    assert.equal(cache.faceClusters.length, 6, 'Box should have 6 planar face clusters');
    assert.equal(cache.triToFaceCluster.length, 12);

    const topCluster = cache.faceClusters.find((c) => c.normal[2] > 0.99);
    assert.ok(topCluster);
    assert.ok(Math.abs(topCluster.centroid[0] - 10) < 1e-4);
    assert.ok(Math.abs(topCluster.centroid[1] - 5) < 1e-4);
    assert.ok(Math.abs(topCluster.centroid[2] - 6) < 1e-4);
    assert.equal(topCluster.boundaryEdges.length, 4, 'Top face should have 4 sharp boundary edges');
  });

  it('Mark 7: snaps to circle rim continuously and detects Cen<->Rim radius measurements in 2-Pt mode', () => {
    const cyl = parseOffMesh(buildCylinderOff(8.0, 10.0, 48, 0, 0));
    const cache = buildMeshMeasureCache(cyl);
    const topCircle = cache.circles.find((c) => c.center[2] > 9.9);
    assert.ok(topCircle, 'Top cylinder circle must be detected');

    // projectPointOntoCircleRim projects cleanly onto the 3D circle perimeter
    const rimPt = projectPointOntoCircleRim([5.0, 0.0, 10.0], topCircle);
    assert.ok(Math.abs(rimPt[0] - 8.0) < 1e-3);
    assert.ok(Math.abs(rimPt[1]) < 1e-3);
    assert.ok(Math.abs(rimPt[2] - 10.0) < 1e-3);

    // Hit near the rim with preferRimForCircleId -> snaps directly to 'rim'
    const rimHit = raycastMesh({ origin: [7.8, 0.1, 20], direction: [0, 0, -1] }, cyl.positions);
    assert.ok(rimHit);
    const snappedRim = snapMeasurementHit(rimHit, cache, 0.08, true, {
      preferRimForCircleId: topCircle.id,
    });
    assert.equal(snappedRim.snapKind, 'rim');
    assert.equal(snappedRim.circle?.id, topCircle.id);

    // Cen -> Rim and Rim -> Cen both detect a CircleRadiusResult
    const radFwd = detectCircleRadiusMeasurement('center', topCircle, 'rim', topCircle, topCircle.center, rimPt);
    assert.ok(radFwd);
    assert.ok(Math.abs(radFwd.radius - 8.0) < 1e-2);
    assert.ok(Math.abs(radFwd.diameter - 16.0) < 2e-2);

    const radRev = detectCircleRadiusMeasurement('rim', topCircle, 'center', topCircle, rimPt, topCircle.center);
    assert.ok(radRev);
    assert.ok(Math.abs(radRev.radius - 8.0) < 1e-2);

    // Non-radius pair returns null
    assert.equal(detectCircleRadiusMeasurement('vertex', null, 'vertex', null, [0, 0, 0], [8, 0, 0]), null);
  });

  it('Mark 7: computes 3D Angle Plane geometry, plane classification, and analytical mesh intersection seams', () => {
    assert.equal(classifyAnglePlaneLabel([0, 0, 1], [0, 0, 5]), 'XY Plane (Z=5.0)');
    assert.equal(classifyAnglePlaneLabel([0, 1, 0], [0, 2, 0]), 'XZ Plane (Y=2.0)');
    assert.equal(classifyAnglePlaneLabel([1, 0, 0], [3, 0, 0]), 'YZ Plane (X=3.0)');
    assert.equal(classifyAnglePlaneLabel([0.577, 0.577, 0.577], [0, 0, 0]), 'Oblique 3D Plane');

    // A 10x10x10 boss centered around X=[5..15], Y=[5..15], Z=[0..10]
    const boss = parseOffMesh(buildTriangulatedBoxOff(5, 5, 0, 15, 15, 10));
    // Horizontal XY angle plane at Z=5 slicing right through the boss!
    const plane = computeAnglePlaneGeometry([20, 0, 5], [0, 0, 5], [0, 20, 5], boss.positions);
    assert.ok(plane);
    assert.equal(plane.planeLabel, 'XY Plane (Z=5.0)');
    assert.equal(plane.planeTriangles.length, 9);
    assert.ok(plane.planeGridLines.length > 0);
    assert.ok(plane.arcSectorTriangles.length > 0);
    assert.ok(plane.arcCurvePoints.length >= 4);
    assert.ok(
      plane.seamLines.length > 0,
      'Angle plane slicing through the boss MUST produce analytical seam segments'
    );
  });

  it('Mark 7: computes 4-tier snap marker visibility and formats Radius + Angle Plane in spatial prompt payload', () => {
    const s = DEFAULT_MEASURE_VISUAL_SETTINGS;
    const locked = computeSnapMarkerVisibility(s, true, false, 0);
    assert.equal(locked.opacity, 1);
    assert.ok(locked.scale > 1.1);

    const prox = computeSnapMarkerVisibility(s, false, false, 40);
    assert.ok(prox.opacity > s.baselineDotOpacity);

    const faceRevealed = computeSnapMarkerVisibility(s, false, true, 300);
    assert.ok(faceRevealed.opacity > s.baselineDotOpacity);

    const hiddenBaseline = computeSnapMarkerVisibility(
      { ...s, baselineDotOpacity: 0 },
      false,
      false,
      300
    );
    assert.equal(hiddenBaseline.opacity, 0);

    // Spatial prompt telemetry includes Radius and Angle Plane label
    const radPayload = formatSpatialPromptPayload({
      displayName: 'part.scad',
      mode: '3d',
      bounds: null,
      triangleCount: 12,
      cameraPose: null,
      pins: [],
      overrides: {},
      measurement: {
        p1: [0, 0, 10],
        p2: [8, 0, 10],
        distance: 8,
        mode: '2pt',
        radiusMm: 8,
        snap1: 'center',
        snap2: 'rim',
      },
    });
    assert.ok(radPayload.includes('R=8.00 mm'));

    const angPayload = formatSpatialPromptPayload({
      displayName: 'part.scad',
      mode: '3d',
      bounds: null,
      triangleCount: 12,
      cameraPose: null,
      pins: [],
      overrides: {},
      measurement: {
        p1: [10, 0, 5],
        apex: [0, 0, 5],
        p2: [0, 10, 12],
        distance: null,
        mode: 'angle',
        angleDeg: 62.4,
        anglePlaneLabel: 'Oblique 3D Plane',
      },
    });
    assert.ok(angPayload.includes('Oblique 3D Plane'));
  });
});

