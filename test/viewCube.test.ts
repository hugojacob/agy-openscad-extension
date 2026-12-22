// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { OrbitCamera, vec3Dot, vec3Length, vec3Normalize, type Ray, type Vec3 } from '../src/shared/math3d.ts';
import {
  VIEWCUBE_FACE_TOPOLOGY,
  VIEWCUBE_POLE_EPS,
  VIEWCUBE_PRESET_TO_REGION,
  VIEWCUBE_REGIONS,
  pickViewCubeRegion,
  vcComputeCameraBasis,
  vcComputeCssMatrix3d,
  vcComputeCssMatrixValues,
  vcComputeFaceShade,
  vcComputePoleRollTarget,
  vcComputeViewportTier,
  vcIsPoleView,
  vcProjectTriadAxes,
  vcResolveEffectiveRegion,
  vcResolveRegionAtUv,
  vcShortestAngleDelta,
  type ViewCubeFaceId,
  type ViewCubeRegionId,
} from '../src/shared/viewCube.ts';

function det3x3ColumnMajor(m: number[]): number {
  const a00 = m[0], a10 = m[1], a20 = m[2];
  const a01 = m[4], a11 = m[5], a21 = m[6];
  const a02 = m[8], a12 = m[9], a22 = m[10];
  return (
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  );
}

function mat3TransposeMulColumnMajor(m: number[]): number[][] {
  const cols: Vec3[] = [
    [m[0], m[1], m[2]],
    [m[4], m[5], m[6]],
    [m[8], m[9], m[10]],
  ];
  return cols.map((c1) => cols.map((c2) => vec3Dot(c1, c2)));
}

describe('Fusion-Exact 26-Region ViewCube Geometry & Math', () => {
  it('defines exactly 26 regions (6 faces + 12 beveled edges + 8 iso corners) and aligns default OrbitCamera with iso preset', () => {
    const regions = Object.values(VIEWCUBE_REGIONS);
    assert.equal(regions.length, 26);

    const faces = regions.filter((r) => r.kind === 'face');
    const edges = regions.filter((r) => r.kind === 'edge');
    const corners = regions.filter((r) => r.kind === 'corner');
    assert.equal(faces.length, 6);
    assert.equal(edges.length, 12);
    assert.equal(corners.length, 8);

    // Every one of the 26 regions appears in VIEWCUBE_FACE_TOPOLOGY grids:
    // faces appear 1x, edges appear 2x, corners appear 3x -> 6*1 + 12*2 + 8*3 = 54 cells
    const counts = new Map<ViewCubeRegionId, number>();
    for (const face of VIEWCUBE_FACE_TOPOLOGY) {
      assert.equal(face.grid.length, 9);
      for (const regionId of face.grid) {
        counts.set(regionId, (counts.get(regionId) ?? 0) + 1);
      }
    }
    assert.equal(counts.size, 26);
    for (const reg of regions) {
      const expected = reg.kind === 'face' ? 1 : reg.kind === 'edge' ? 2 : 3;
      assert.equal(
        counts.get(reg.id),
        expected,
        `Region ${reg.id} (${reg.kind}) must appear ${expected} times across the 6 faces`
      );
    }

    // OrbitCamera default angles must exactly match setPreset('iso') and corner-top-front-right
    const freshCam = new OrbitCamera();
    const isoCam = new OrbitCamera();
    isoCam.setPreset('iso');
    assert.ok(Math.abs(freshCam.theta - isoCam.theta) < 1e-9);
    assert.ok(Math.abs(freshCam.phi - isoCam.phi) < 1e-9);
    assert.ok(Math.abs(freshCam.theta - VIEWCUBE_REGIONS['corner-top-front-right'].theta) < 1e-9);
    assert.ok(Math.abs(freshCam.phi - VIEWCUBE_REGIONS['corner-top-front-right'].phi) < 1e-9);

    // All 7 CameraPresets map to valid regions whose angles match OrbitCamera.setPreset()
    for (const [preset, regionId] of Object.entries(VIEWCUBE_PRESET_TO_REGION)) {
      const cam = new OrbitCamera();
      cam.setPreset(preset as keyof typeof VIEWCUBE_PRESET_TO_REGION);
      const reg = VIEWCUBE_REGIONS[regionId];
      assert.ok(reg, `Missing region for preset ${preset}`);
      assert.ok(
        Math.abs(cam.theta - reg.theta) < 1e-6,
        `Preset ${preset} theta mismatch: ${cam.theta} vs ${reg.theta}`
      );
      assert.ok(
        Math.abs(cam.phi - reg.phi) < 0.01,
        `Preset ${preset} phi mismatch: ${cam.phi} vs ${reg.phi}`
      );
    }
  });

  it('produces proper orthonormal rotation matrices (M^T M = I, det = +1) for all 26 regions and cardinal camera poses', () => {
    for (const reg of Object.values(VIEWCUBE_REGIONS)) {
      const basis = vcComputeCameraBasis(reg.theta, reg.phi);
      assert.ok(Math.abs(vec3Length(basis.forward) - 1) < 1e-6);
      assert.ok(Math.abs(vec3Length(basis.right) - 1) < 1e-6);
      assert.ok(Math.abs(vec3Length(basis.up) - 1) < 1e-6);
      assert.ok(Math.abs(vec3Dot(basis.right, basis.up)) < 1e-6);
      assert.ok(Math.abs(vec3Dot(basis.right, basis.forward)) < 1e-6);
      assert.ok(Math.abs(vec3Dot(basis.up, basis.forward)) < 1e-6);

      const m = vcComputeCssMatrixValues(basis);
      assert.equal(m.length, 16);
      const det = det3x3ColumnMajor(m);
      assert.ok(
        Math.abs(det - 1) < 1e-6,
        `Expected det=+1 for ${reg.id}, got ${det}`
      );

      const mtm = mat3TransposeMulColumnMajor(m);
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const expected = i === j ? 1 : 0;
          assert.ok(
            Math.abs(mtm[i][j] - expected) < 1e-6,
            `Expected (M^T M)[${i}][${j}] = ${expected} for ${reg.id}, got ${mtm[i][j]}`
          );
        }
      }

      const css = vcComputeCssMatrix3d(basis);
      assert.ok(css.startsWith('matrix3d(') && css.endsWith(')'));
      assert.equal(css.split(',').length, 16);
    }

    // Verify FRONT view maps cube +Z (front face) straight toward viewer (+screenZ) and +X right
    const frontM = vcComputeCssMatrixValues(vcComputeCameraBasis(VIEWCUBE_REGIONS.front.theta, VIEWCUBE_REGIONS.front.phi));
    assert.ok(Math.abs(frontM[0] - 1) < 1e-6 && Math.abs(frontM[1]) < 1e-6 && Math.abs(frontM[2]) < 1e-6);
    assert.ok(Math.abs(frontM[4]) < 1e-6 && Math.abs(frontM[5] - 1) < 1e-6 && Math.abs(frontM[6]) < 1e-6);
    assert.ok(Math.abs(frontM[8]) < 1e-6 && Math.abs(frontM[9]) < 1e-6 && Math.abs(frontM[10] - 1) < 1e-6);
  });

  it('achieves 0.00% dead zones across dense UV and ray-AABB sweeps in both 26-region and 14-region collapsed modes', () => {
    const faces: ViewCubeFaceId[] = ['front', 'right', 'back', 'left', 'top', 'bottom'];
    const seen26 = new Set<ViewCubeRegionId>();
    const seen14 = new Set<ViewCubeRegionId>();

    // Dense 21x21 UV sweep per face -> 2,646 samples, zero null/invalid hits
    for (const face of faces) {
      for (let iu = 0; iu <= 20; iu++) {
        const u = -0.5 + (iu / 20);
        for (let iv = 0; iv <= 20; iv++) {
          const v = -0.5 + (iv / 20);
          const r26 = vcResolveRegionAtUv(face, u, v, false);
          assert.ok(VIEWCUBE_REGIONS[r26]);
          seen26.add(r26);

          const r14 = vcResolveRegionAtUv(face, u, v, true);
          assert.ok(VIEWCUBE_REGIONS[r14]);
          assert.notEqual(VIEWCUBE_REGIONS[r14].kind, 'edge', '14-region mode must collapse edges to faces');
          seen14.add(r14);
        }
      }
    }
    assert.equal(seen26.size, 26, 'Dense UV sweep must hit all 26 regions');
    assert.equal(seen14.size, 14, 'Collapsed UV sweep must hit exactly 14 regions (6 faces + 8 corners)');

    // Dense 3D ray-AABB sweep targeting all 6 faces of the unit cube [-0.5, 0.5]^3
    const raySeen26 = new Set<ViewCubeRegionId>();
    const faceOrigins: Array<{ face: ViewCubeFaceId; origin: Vec3; target: (u: number, v: number) => Vec3 }> = [
      { face: 'front', origin: [0, -3, 0], target: (u, v) => [u, -0.5, v] },
      { face: 'back', origin: [0, 3, 0], target: (u, v) => [-u, 0.5, v] },
      { face: 'right', origin: [3, 0, 0], target: (u, v) => [0.5, u, v] },
      { face: 'left', origin: [-3, 0, 0], target: (u, v) => [-0.5, -u, v] },
      { face: 'top', origin: [0, 0, 3], target: (u, v) => [u, v, 0.5] },
      { face: 'bottom', origin: [0, 0, -3], target: (u, v) => [u, -v, -0.5] },
    ];

    for (const spec of faceOrigins) {
      for (let iu = 0; iu <= 10; iu++) {
        const u = -0.48 + (iu / 10) * 0.96;
        for (let iv = 0; iv <= 10; iv++) {
          const v = -0.48 + (iv / 10) * 0.96;
          const pt = spec.target(u, v);
          const dir = vec3Normalize([
            pt[0] - spec.origin[0],
            pt[1] - spec.origin[1],
            pt[2] - spec.origin[2],
          ]);
          const ray: Ray = { origin: spec.origin, direction: dir };
          const hit = pickViewCubeRegion(ray, false);
          assert.ok(hit, `Expected ray hit on ${spec.face} at (${u.toFixed(2)}, ${v.toFixed(2)})`);
          assert.equal(hit.faceId, spec.face);
          raySeen26.add(hit.regionId);
        }
      }
    }
    assert.equal(raySeen26.size, 26, 'Ray-AABB sweep must reach all 26 regions with 0% dead zones');

    // Ray missing cube returns null cleanly
    assert.equal(
      pickViewCubeRegion({ origin: [5, 5, 5], direction: [1, 0, 0] }),
      null
    );
  });

  it('handles shortest-angle wraparound, pole roll, viewport responsive tiers, edge collapse, directional face shading, and depth-sorted RGB triad', () => {
    // Shortest angle delta wraps cleanly across +-PI boundary without 340-degree spin-around
    assert.ok(Math.abs(vcShortestAngleDelta(Math.PI * 0.95, -Math.PI * 0.95) - Math.PI * 0.1) < 1e-6);
    assert.ok(Math.abs(vcShortestAngleDelta(-Math.PI * 0.95, Math.PI * 0.95) + Math.PI * 0.1) < 1e-6);
    assert.ok(Math.abs(vcShortestAngleDelta(0, Math.PI * 0.5) - Math.PI * 0.5) < 1e-6);

    assert.ok(Math.abs(vcComputePoleRollTarget(0, VIEWCUBE_POLE_EPS, 'cw') - Math.PI / 2) < 1e-6);
    assert.ok(Math.abs(vcComputePoleRollTarget(0, VIEWCUBE_POLE_EPS, 'ccw') + Math.PI / 2) < 1e-6);
    // Bottom pole reverses sign so on-screen roll stays visually CW/CCW
    assert.ok(Math.abs(vcComputePoleRollTarget(0, Math.PI - VIEWCUBE_POLE_EPS, 'cw') + Math.PI / 2) < 1e-6);
    assert.ok(Math.abs(vcComputePoleRollTarget(0, Math.PI - VIEWCUBE_POLE_EPS, 'ccw') - Math.PI / 2) < 1e-6);

    assert.equal(vcIsPoleView(VIEWCUBE_POLE_EPS), true);
    assert.equal(vcIsPoleView(Math.PI - VIEWCUBE_POLE_EPS), true);
    assert.equal(vcIsPoleView(Math.PI * 0.5), false);
    assert.equal(vcIsPoleView(Math.PI * 0.32), false);

    // Viewport tier thresholds & <480px edge-strip collapse
    assert.equal(vcComputeViewportTier(640), 'standard');
    assert.equal(vcComputeViewportTier(480), 'standard');
    assert.equal(vcComputeViewportTier(479), 'compact');
    assert.equal(vcComputeViewportTier(320), 'compact');
    assert.equal(vcComputeViewportTier(319), 'micro');

    assert.equal(vcResolveEffectiveRegion('edge-top-front', 'front', 'standard'), 'edge-top-front');
    assert.equal(vcResolveEffectiveRegion('edge-top-front', 'front', 'compact'), 'front');
    assert.equal(vcResolveEffectiveRegion('edge-top-front', 'top', 'micro'), 'top');
    assert.equal(vcResolveEffectiveRegion('corner-top-front-right', 'front', 'compact'), 'corner-top-front-right');
    assert.equal(vcResolveEffectiveRegion('corner-top-front-right', 'front', 'micro'), 'corner-top-front-right');

    // Directional face shading stays in sensible brightness range and brighter on lit top face than bottom
    const topDark = vcComputeFaceShade([0, 0, 1], false);
    const botDark = vcComputeFaceShade([0, 0, -1], false);
    const topLight = vcComputeFaceShade([0, 0, 1], true);
    const botLight = vcComputeFaceShade([0, 0, -1], true);
    assert.ok(topDark > botDark && botDark > 0.4 && topDark < 1.3);
    assert.ok(topLight > botLight && botLight > 0.7 && topLight < 1.2);

    // Depth-sorted RGB triad at iso camera returns back-to-front sorted X, Y, Z axes
    const isoBasis = vcComputeCameraBasis(
      VIEWCUBE_REGIONS['corner-top-front-right'].theta,
      VIEWCUBE_REGIONS['corner-top-front-right'].phi
    );
    const triad = vcProjectTriadAxes(isoBasis, 14, 70, 12.5);
    assert.equal(triad.length, 3);
    assert.ok(triad[0].depth <= triad[1].depth && triad[1].depth <= triad[2].depth);
    assert.deepEqual(new Set(triad.map((a) => a.id)), new Set(['x', 'y', 'z']));
    // Y points away from the top-front-right camera (-Y is front), so Y has lowest depth and dimmed opacity
    assert.equal(triad[0].id, 'y');
    assert.ok(triad[0].opacity < 0.6);
  });
});
