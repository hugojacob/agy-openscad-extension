// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mat4Invert,
  mat4Multiply,
  mat4Perspective,
  OrbitCamera,
  raycastMesh,
  vec3Distance,
} from '../src/shared/math3d.ts';
import type { BoundingBox } from '../src/shared/protocol.ts';

function makeBounds(center: [number, number, number], radius: number): BoundingBox {
  const half = radius / Math.sqrt(3);
  return {
    min: [center[0] - half, center[1] - half, center[2] - half],
    max: [center[0] + half, center[1] + half, center[2] + half],
    size: [half * 2, half * 2, half * 2],
    center,
    radius,
  };
}

test('mat4Invert produces exact inverse of perspective matrix', () => {
  const p = mat4Perspective(Math.PI / 4, 16 / 9, 0.1, 1000);
  const inv = mat4Invert(p);
  assert.ok(inv);
  const prod = mat4Multiply(p, inv);
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const expected = row === col ? 1 : 0;
      assert.ok(
        Math.abs(prod[col * 4 + row] - expected) < 1e-5,
        `M[${row},${col}] = ${prod[col * 4 + row]}, expected ${expected}`
      );
    }
  }
});

test('OrbitCamera presets and fitToBounds account for narrow aspect ratio', () => {
  const cam = new OrbitCamera();
  const bounds = {
    min: [0, 0, 0] as [number, number, number],
    max: [20, 20, 20] as [number, number, number],
    size: [20, 20, 20] as [number, number, number],
    center: [10, 10, 10] as [number, number, number],
    radius: Math.hypot(20, 20, 20) * 0.5,
  };

  cam.fitToBounds(bounds, 1.0);
  const wideDist = cam.distance;
  cam.fitToBounds(bounds, 0.5);
  const narrowDist = cam.distance;
  assert.ok(narrowDist > wideDist, 'Narrow viewport should zoom out further to avoid horizontal clipping');

  cam.setPreset('top');
  const topPos = cam.getPosition();
  assert.ok(topPos[2] > cam.target[2] + cam.distance * 0.99);

  cam.setPreset('front');
  const frontPos = cam.getPosition();
  assert.ok(frontPos[1] < cam.target[1] - cam.distance * 0.99);
});

test('raycastMesh intersects triangle accurately and computes 2-point distance', () => {
  const positions = new Float32Array([
    0, 0, 5,
    10, 0, 5,
    0, 10, 5,
  ]);

  const hit1 = raycastMesh({ origin: [2, 2, 20], direction: [0, 0, -1] }, positions);
  assert.ok(hit1);
  assert.ok(Math.abs(hit1.point[0] - 2) < 1e-5);
  assert.ok(Math.abs(hit1.point[1] - 2) < 1e-5);
  assert.ok(Math.abs(hit1.point[2] - 5) < 1e-5);

  const hit2 = raycastMesh({ origin: [6, 2, 20], direction: [0, 0, -1] }, positions);
  assert.ok(hit2);
  assert.ok(Math.abs(vec3Distance(hit1.point, hit2.point) - 4) < 1e-5);

  const miss = raycastMesh({ origin: [9, 9, 20], direction: [0, 0, -1] }, positions);
  assert.equal(miss, null);
});

test('OrbitCamera.screenToRay casts accurately in both perspective and orthographic modes', () => {
  const cam = new OrbitCamera();
  cam.target = [0, 0, 0];
  cam.distance = 50;
  cam.setPreset('front');

  for (const mode of ['perspective', 'orthographic'] as const) {
    cam.projection = mode;
    const ray = cam.screenToRay(0, 0, 1.0);
    assert.ok(ray, `Expected valid ray in ${mode} mode`);
    assert.ok(Math.abs(ray.direction[0]) < 1e-5);
    assert.ok(Math.abs(ray.direction[1] - 1) < 1e-5);
    assert.ok(Math.abs(ray.direction[2]) < 1e-5);
  }
});

test('OrbitCamera.reframePreservingOrientation preserves orientation, target, and distance within <= 2.5x threshold', () => {
  const cam = new OrbitCamera();
  cam.theta = 1.234;
  cam.phi = 0.876;
  cam.fovYRad = (35 * Math.PI) / 180;
  cam.projection = 'orthographic';
  cam.target = [3, -4, 5];
  cam.distance = 123.4;

  const prev = makeBounds([0, 0, 0], 10);

  // Minor edit (1.5x scale, small shift)
  assert.equal(cam.reframePreservingOrientation(prev, makeBounds([5, 0, 0], 15)), false);
  assert.equal(cam.theta, 1.234);
  assert.equal(cam.phi, 0.876);
  assert.equal(cam.projection, 'orthographic');
  assert.deepEqual(cam.target, [3, -4, 5]);
  assert.equal(cam.distance, 123.4);
  assert.equal(cam.modelRadius, 15);

  // Exact upper boundary (2.5x scale)
  assert.equal(cam.reframePreservingOrientation(prev, makeBounds([0, 0, 0], 25)), false);
  assert.deepEqual(cam.target, [3, -4, 5]);
  assert.equal(cam.distance, 123.4);
  assert.equal(cam.modelRadius, 25);

  // Exact lower boundary (0.4x = 1/2.5 scale)
  assert.equal(cam.reframePreservingOrientation(prev, makeBounds([0, 0, 0], 4)), false);
  assert.deepEqual(cam.target, [3, -4, 5]);
  assert.equal(cam.distance, 123.4);
  assert.equal(cam.modelRadius, 4);

  // Exact centroid shift boundary (2.5 * prevRadius = 25)
  assert.equal(cam.reframePreservingOrientation(prev, makeBounds([25, 0, 0], 10)), false);
  assert.deepEqual(cam.target, [3, -4, 5]);
  assert.equal(cam.distance, 123.4);
  assert.equal(cam.modelRadius, 10);
});

test('OrbitCamera.reframePreservingOrientation reframes target/distance beyond > 2.5x threshold while preserving orientation', () => {
  const prev = makeBounds([0, 0, 0], 10);

  // Scale growth 2.6x
  const camGrow = new OrbitCamera();
  camGrow.theta = -0.9;
  camGrow.phi = 1.1;
  camGrow.projection = 'orthographic';
  camGrow.target = [1, 2, 3];
  camGrow.distance = 50;
  assert.equal(camGrow.reframePreservingOrientation(prev, makeBounds([2, 3, 4], 26)), true);
  assert.equal(camGrow.theta, -0.9);
  assert.equal(camGrow.phi, 1.1);
  assert.equal(camGrow.projection, 'orthographic');
  assert.deepEqual(camGrow.target, [2, 3, 4]);
  assert.equal(camGrow.modelRadius, 26);
  assert.ok(camGrow.distance > 50);

  // Scale shrink 0.35x (< 1/2.5)
  const camShrink = new OrbitCamera();
  camShrink.theta = 0.7;
  camShrink.phi = 0.5;
  camShrink.distance = 200;
  assert.equal(camShrink.reframePreservingOrientation(prev, makeBounds([0, 0, 0], 3.5)), true);
  assert.equal(camShrink.theta, 0.7);
  assert.equal(camShrink.phi, 0.5);
  assert.equal(camShrink.modelRadius, 3.5);
  assert.ok(camShrink.distance < 200);

  // Centroid shift 2.6 * prevRadius
  const camShift = new OrbitCamera();
  camShift.theta = 2.1;
  camShift.phi = 0.6;
  assert.equal(camShift.reframePreservingOrientation(prev, makeBounds([26, 0, 0], 10)), true);
  assert.equal(camShift.theta, 2.1);
  assert.equal(camShift.phi, 0.6);
  assert.deepEqual(camShift.target, [26, 0, 0]);

  // Custom scaleThreshold = 1.5
  const camCustom = new OrbitCamera();
  assert.equal(camCustom.reframePreservingOrientation(prev, makeBounds([0, 0, 0], 14), 1.5), false);
  assert.equal(camCustom.reframePreservingOrientation(prev, makeBounds([0, 0, 0], 16), 1.5), true);

  // Narrow aspect = 0.5 reframes further back than aspect = 1.0
  const camWide = new OrbitCamera();
  const camNarrow = new OrbitCamera();
  camWide.theta = camNarrow.theta = 0.42;
  camWide.phi = camNarrow.phi = 0.88;
  assert.equal(camWide.reframePreservingOrientation(null, makeBounds([0, 0, 0], 20), 2.5, 1.0), true);
  assert.equal(camNarrow.reframePreservingOrientation(null, makeBounds([0, 0, 0], 20), 2.5, 0.5), true);
  assert.ok(camNarrow.distance > camWide.distance);
  assert.equal(camNarrow.theta, 0.42);
  assert.equal(camNarrow.phi, 0.88);
});

test('OrbitCamera.reframePreservingOrientation handles null, degenerate, non-finite, and invalid-threshold edge cases safely', () => {
  // prevBounds === null frames valid nextBounds while preserving angle and cloning center
  const cam = new OrbitCamera();
  cam.theta = 1.5;
  cam.phi = 0.9;
  cam.projection = 'orthographic';
  const next = makeBounds([10, 5, 5], 20);
  assert.equal(cam.reframePreservingOrientation(null, next), true);
  assert.equal(cam.theta, 1.5);
  assert.equal(cam.phi, 0.9);
  assert.equal(cam.projection, 'orthographic');
  assert.deepEqual(cam.target, [10, 5, 5]);
  assert.equal(cam.modelRadius, 20);
  next.center[0] = 999;
  assert.deepEqual(cam.target, [10, 5, 5]);

  // Degenerate prevBounds (radius = 0) reframes without divide-by-zero
  const degPrev = makeBounds([0, 0, 0], 0);
  assert.equal(cam.reframePreservingOrientation(degPrev, makeBounds([0, 0, 0], 20)), true);
  assert.equal(Number.isFinite(cam.distance), true);

  // Degenerate nextBounds (radius = 0) does NOT zoom onto empty point, clamps modelRadius = 1
  const savedTarget: [number, number, number] = [...cam.target];
  const savedDist = cam.distance;
  assert.equal(cam.reframePreservingOrientation(makeBounds([0, 0, 0], 10), makeBounds([0, 0, 0], 0)), false);
  assert.deepEqual(cam.target, savedTarget);
  assert.equal(cam.distance, savedDist);
  assert.equal(cam.modelRadius, 1);

  // Non-finite nextBounds leaves camera state uncorrupted
  cam.modelRadius = 12;
  assert.equal(
    cam.reframePreservingOrientation(makeBounds([0, 0, 0], 10), makeBounds([Number.NaN, 0, 0], 10)),
    false
  );
  assert.equal(
    cam.reframePreservingOrientation(makeBounds([0, 0, 0], 10), makeBounds([0, 0, 0], Number.POSITIVE_INFINITY)),
    false
  );
  assert.deepEqual(cam.target, savedTarget);
  assert.equal(cam.distance, savedDist);
  assert.equal(cam.modelRadius, 12);

  // Invalid scaleThreshold values fall back to default 2.5
  const prev10 = makeBounds([0, 0, 0], 10);
  for (const badThreshold of [0, -3, 0.5, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(cam.reframePreservingOrientation(prev10, makeBounds([0, 0, 0], 20), badThreshold), false);
    assert.equal(cam.reframePreservingOrientation(prev10, makeBounds([0, 0, 0], 30), badThreshold), true);
  }
});

test('regression C2-D3: exact 1/threshold shrink sweep has zero IEEE-754 spurious reframes and malformed null center never throws', () => {
  // Exact r -> r / 2.5 lower boundary sweep across r in [1..50] (including 3->1.2, 6->2.4, 7->2.8, 14->5.6)
  for (let r = 1; r <= 50; r++) {
    const cam = new OrbitCamera();
    cam.theta = 0.65;
    cam.phi = 0.95;
    cam.target = [1, 2, 3];
    cam.distance = 88;
    const prev = makeBounds([0, 0, 0], r);
    const exactBoundary = makeBounds([0, 0, 0], r / 2.5);
    assert.equal(
      cam.reframePreservingOrientation(prev, exactBoundary, 2.5),
      false,
      `Spurious reframe at exact lower boundary ${r} -> ${r / 2.5}`
    );
    assert.deepEqual(cam.target, [1, 2, 3]);
    assert.equal(cam.distance, 88);

    // Strictly past lower boundary (r / 2.5 - 1e-6) MUST reframe
    const pastBoundary = makeBounds([0, 0, 0], r / 2.5 - 1e-6);
    assert.equal(
      cam.reframePreservingOrientation(prev, pastBoundary, 2.5),
      true,
      `Expected reframe strictly past lower boundary ${r} -> ${r / 2.5 - 1e-6}`
    );
    assert.equal(cam.theta, 0.65);
    assert.equal(cam.phi, 0.95);
  }

  // Malformed runtime JSON bounds with null / undefined / short center never throw TypeError
  const camNull = new OrbitCamera();
  camNull.target = [4, 5, 6];
  camNull.distance = 77;
  const malformedNext = {
    min: [0, 0, 0],
    max: [10, 10, 10],
    size: [10, 10, 10],
    center: null,
    radius: 10,
  } as unknown as BoundingBox;
  assert.equal(camNull.reframePreservingOrientation(makeBounds([0, 0, 0], 10), malformedNext), false);
  assert.deepEqual(camNull.target, [4, 5, 6]);
  assert.equal(camNull.distance, 77);

  const shortCenterNext = {
    ...malformedNext,
    center: [1, 2],
  } as unknown as BoundingBox;
  assert.equal(camNull.reframePreservingOrientation(makeBounds([0, 0, 0], 10), shortCenterNext), false);

  const malformedPrev = {
    min: [0, 0, 0],
    max: [10, 10, 10],
    size: [10, 10, 10],
    center: null,
    radius: 10,
  } as unknown as BoundingBox;
  assert.equal(camNull.reframePreservingOrientation(malformedPrev, makeBounds([2, 3, 4], 10)), true);
  assert.deepEqual(camNull.target, [2, 3, 4]);

  // 4-element runtime center tuple is rejected cleanly by reframePreservingOrientation
  const camTuple = new OrbitCamera();
  camTuple.target = [7, 8, 9];
  camTuple.distance = 65;
  const fourElemNext = {
    min: [0, 0, 0],
    max: [10, 10, 10],
    size: [10, 10, 10],
    center: [1, 2, 3, 4],
    radius: 10,
  } as unknown as BoundingBox;
  assert.equal(
    camTuple.reframePreservingOrientation(makeBounds([0, 0, 0], 10), fourElemNext),
    false
  );
  assert.equal(camTuple.target.length, 3);
  assert.deepEqual(camTuple.target, [7, 8, 9]);
  assert.equal(camTuple.distance, 65);

  // 4-element prevBounds center falls back to clean reframing onto valid nextBounds
  assert.equal(
    camTuple.reframePreservingOrientation(fourElemNext, makeBounds([5, 6, 7], 10)),
    true
  );
  assert.equal(camTuple.target.length, 3);
  assert.deepEqual(camTuple.target, [5, 6, 7]);

  // fitToBounds itself always stores strictly a 3-element tuple
  camTuple.fitToBounds(fourElemNext, 1.0);
  assert.equal(camTuple.target.length, 3);
  assert.deepEqual(camTuple.target, [1, 2, 3]);
});


