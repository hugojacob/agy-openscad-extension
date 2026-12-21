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
