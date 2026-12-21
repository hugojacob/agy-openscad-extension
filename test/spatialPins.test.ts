// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  MAX_SNAPSHOT_PNG_BYTES,
  SNAPSHOT_FIFO_LIMIT,
  resolveSnapshotDir,
  saveSnapshotPng,
  validatePngBuffer,
} from '../src/mcp-app/snapshotStore.ts';
import { mat4Multiply, OrbitCamera } from '../src/shared/math3d.ts';
import type { BoundingBox } from '../src/shared/protocol.ts';
import {
  MAX_SPATIAL_PINS,
  SNAPSHOT_MAX_WIDTH,
  classifyCardinalFace,
  computeBoundsOffsets,
  computeCalloutLeaderGeometry,
  computeDownscaledDimensions,
  computeIdlePinTagOffset,
  describeCameraPose,
  formatSpatialPromptPayload,
  formatUserVisiblePinMessage,
  isPinBackFacing,
  isPinOccludedByMesh,
  projectWorldToScreen,
  type SpatialPin,
} from '../src/shared/spatialPins.ts';

/** Builds a minimal structurally valid PNG buffer with signature, IHDR, and IEND chunks. */
function makeMinimalPng(width = 4, height = 3, extraPaddingBytes = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdrCrc = Buffer.alloc(4);

  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  const parts = [sig, ihdrLen, ihdrType, ihdrData, ihdrCrc];
  if (extraPaddingBytes > 0) {
    parts.push(Buffer.alloc(extraPaddingBytes));
  }
  parts.push(iend);
  return Buffer.concat(parts);
}

test('classifyCardinalFace labels all 6 Z-up cardinal faces and oblique faces accurately', () => {
  assert.equal(classifyCardinalFace([1, 0, 0]), '+X right');
  assert.equal(classifyCardinalFace([-1, 0, 0]), '-X left');
  assert.equal(classifyCardinalFace([0, 1, 0]), '+Y back');
  assert.equal(classifyCardinalFace([0, -1, 0]), '-Y front');
  assert.equal(classifyCardinalFace([0, 0, 1]), '+Z top');
  assert.equal(classifyCardinalFace([0, 0, -1]), '-Z bottom');

  // Slight tilt within ~23° still classifies cleanly as cardinal
  assert.equal(classifyCardinalFace([0.1, -0.05, 0.99]), '+Z top');

  // 45° chamfer between +X and +Z
  const chamfer = classifyCardinalFace([1, 0, 1]);
  assert.ok(chamfer.includes('+X'), `Expected +X in "${chamfer}"`);
  assert.ok(chamfer.includes('+Z'), `Expected +Z in "${chamfer}"`);
  assert.ok(chamfer.includes('oblique'), `Expected oblique in "${chamfer}"`);
});

test('computeBoundsOffsets computes exact distances to all 6 bounding-box faces', () => {
  const bounds: BoundingBox = {
    min: [-10, 0, 0],
    max: [30, 20, 15],
    size: [40, 20, 15],
    center: [10, 10, 7.5],
    radius: 23.6,
  };
  const offsets = computeBoundsOffsets([5, 4, 15], bounds);
  assert.equal(offsets.fromMinX, 15);
  assert.equal(offsets.fromMaxX, 25);
  assert.equal(offsets.fromMinY, 4);
  assert.equal(offsets.fromMaxY, 16);
  assert.equal(offsets.fromMinZ, 15);
  assert.equal(offsets.fromMaxZ, 0);
});

test('projectWorldToScreen maps camera target to viewport center and rejects behind-camera points', () => {
  const cam = new OrbitCamera();
  cam.target = [0, 0, 0];
  cam.distance = 100;
  cam.setPreset('front'); // camera at (0, -100, 0) looking at origin
  const vp = mat4Multiply(cam.getProjectionMatrix(16 / 9), cam.getViewMatrix());

  const center = projectWorldToScreen([0, 0, 0], vp, 800, 450);
  assert.equal(center.inView, true);
  assert.ok(Math.abs(center.x - 400) < 1e-2, `center.x=${center.x}`);
  assert.ok(Math.abs(center.y - 225) < 1e-2, `center.y=${center.y}`);

  // Point strictly behind the front camera (y = -200 when camera is at y = -100)
  const behind = projectWorldToScreen([0, -200, 0], vp, 800, 450);
  assert.equal(behind.inView, false);
});

test('isPinBackFacing and isPinOccludedByMesh dim rear-facing and geometry-occluded pins in perspective and ortho', () => {
  // Two stacked horizontal plates: lower plate at z=0, upper occluding roof at z=10
  // Roof covers X in [-10, 10], Y in [-10, 10]
  const roofPositions = new Float32Array([
    -10, -10, 10, 10, -10, 10, 10, 10, 10,
    -10, -10, 10, 10, 10, 10, -10, 10, 10,
  ]);
  const camTop: [number, number, number] = [0, 0, 50];
  const target: [number, number, number] = [0, 0, 5];

  // Top-facing pin on top roof -> visible
  assert.equal(isPinBackFacing([0, 0, 1], camTop, [0, 0, 10]), false);
  assert.equal(isPinOccludedByMesh([0, 0, 10], [0, 0, 1], camTop, roofPositions, 'perspective'), false);

  // Bottom-facing pin (normal points away from top camera) -> back-facing & occluded
  assert.equal(isPinBackFacing([0, 0, -1], camTop, [0, 0, 0]), true);
  assert.equal(isPinOccludedByMesh([0, 0, 0], [0, 0, -1], camTop, roofPositions, 'perspective'), true);

  // Front-facing pin (+Z normal) on lower plate underneath the z=10 roof:
  // Not back-facing, but raycast hits the z=10 roof in both perspective and orthographic modes!
  assert.equal(isPinBackFacing([0, 0, 1], camTop, [0, 0, 0]), false);
  assert.equal(
    isPinOccludedByMesh([0, 0, 0], [0, 0, 1], camTop, roofPositions, 'perspective', target),
    true
  );
  assert.equal(
    isPinOccludedByMesh([0, 0, 0], [0, 0, 1], camTop, roofPositions, 'orthographic', target),
    true
  );

  // Pin outside roof footprint (x=20) on lower plate -> unoccluded!
  assert.equal(
    isPinOccludedByMesh([20, 0, 0], [0, 0, 1], camTop, roofPositions, 'perspective', target),
    false
  );
});

test('computeDownscaledDimensions caps HiDPI landscape and portrait canvases to maxWidth=1280', () => {
  assert.equal(SNAPSHOT_MAX_WIDTH, 1280);
  assert.equal(MAX_SPATIAL_PINS, 8);

  const retina = computeDownscaledDimensions(2560, 1440);
  assert.deepEqual(retina, { width: 1280, height: 720, scale: 0.5 });

  const portrait = computeDownscaledDimensions(1200, 2400);
  assert.deepEqual(portrait, { width: 640, height: 1280, scale: 1280 / 2400 });

  const small = computeDownscaledDimensions(800, 600);
  assert.deepEqual(small, { width: 800, height: 600, scale: 1 });
});

test('formatSpatialPromptPayload includes pins, face normals, bounds offsets, camera pose, overrides, measurement vector, and snapshot path', () => {
  const bounds: BoundingBox = {
    min: [0, 0, 0],
    max: [40, 20, 12],
    size: [40, 20, 12],
    center: [20, 10, 6],
    radius: 23,
  };
  const cameraPose = describeCameraPose([60, -60, 50], [20, 10, 6], 'perspective');
  const pins: SpatialPin[] = [
    {
      uid: 'pin_1',
      number: 1,
      point: [10, 10, 12],
      normal: [0, 0, 1],
      faceLabel: '+Z top',
      boundsOffsets: computeBoundsOffsets([10, 10, 12], bounds),
      note: 'Add M3 countersink hole here',
      priorTurn: false,
    },
    {
      uid: 'pin_2',
      number: 2,
      point: [40, 5, 6],
      normal: [1, 0, 0],
      faceLabel: '+X right',
      boundsOffsets: computeBoundsOffsets([40, 5, 6], bounds),
      note: 'Check flange clearance',
      priorTurn: true,
    },
  ];

  const text = formatSpatialPromptPayload({
    displayName: 'bracket.scad',
    mode: '3d',
    bounds,
    triangleCount: 1248,
    cameraPose,
    pins,
    overrides: { wall: 3.2, holes: true },
    measurement: {
      p1: [0, 0, 0],
      p2: [10, 5, 12],
      distance: Math.hypot(10, 5, 12),
    },
    xrayMode: true,
    snapshotPath: '/tmp/plugin-data/snapshots/snap-1234-bracket.png',
  });

  assert.ok(text.includes('OpenSCAD Model: bracket.scad (3D)'));
  assert.ok(text.includes('40.00 × 20.00 × 12.00 mm'));
  assert.ok(text.includes('Camera:'));
  assert.ok(text.includes('Render mode: X-Ray'));
  assert.ok(text.includes('wall=3.2, holes=true'));
  assert.ok(text.includes('P1=[0.00, 0.00, 0.00] mm → P2=[10.00, 5.00, 12.00] mm'));
  assert.ok(text.includes('ΔXYZ=(+10.00, +5.00, +12.00) mm'));
  assert.ok(text.includes('Pin #1: pos=[10.00, 10.00, 12.00] mm | normal=[0.000, 0.000, 1.000] (+Z top)'));
  assert.ok(text.includes('"Add M3 countersink hole here"'));
  assert.ok(text.includes('Pin #2 [prior turn]: pos=[40.00, 5.00, 6.00] mm'));
  assert.ok(text.includes('Annotated Snapshot: /tmp/plugin-data/snapshots/snap-1234-bracket.png'));

  const solidText = formatSpatialPromptPayload({
    displayName: 'bracket.scad',
    mode: '3d',
    bounds,
    triangleCount: 1248,
    cameraPose,
    pins: [],
    overrides: {},
    measurement: null,
    xrayMode: false,
  });
  assert.ok(!solidText.includes('Render mode: X-Ray'));
});

test('snapshotStore validates PNG magic/IHDR/1 MiB cap, stores outside repo, and enforces FIFO-20 retention', () => {
  assert.equal(MAX_SNAPSHOT_PNG_BYTES, 1024 * 1024);
  assert.equal(SNAPSHOT_FIFO_LIMIT, 20);

  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-snap-store-'));
  try {
    const resolvedWithEnv = resolveSnapshotDir({ PLUGIN_DATA: tmpPluginData });
    assert.equal(resolvedWithEnv, join(resolve(tmpPluginData), 'snapshots'));

    const resolvedDefault = resolveSnapshotDir({});
    assert.equal(resolvedDefault, join(tmpdir(), 'openscad-snapshots'));

    // Valid PNG passes validation
    const validBuf = makeMinimalPng(640, 480);
    assert.deepEqual(validatePngBuffer(validBuf), { width: 640, height: 480 });

    // Reject bad magic bytes
    assert.throws(
      () => saveSnapshotPng({ pngBase64: Buffer.from('not-a-png-at-all-12345678901234567890').toString('base64'), snapshotDir: resolvedWithEnv }),
      /magic signature/i
    );

    // Reject corrupt IHDR chunk type
    const badIhdr = Buffer.from(validBuf);
    badIhdr.write('BAD!', 12, 'ascii');
    assert.throws(() => validatePngBuffer(badIhdr), /IHDR/i);

    // Reject zero dimensions
    const zeroDim = makeMinimalPng(0, 100);
    assert.throws(() => validatePngBuffer(zeroDim), /dimensions/i);

    // Reject > 1 MiB PNG payload
    const oversized = makeMinimalPng(100, 100, MAX_SNAPSHOT_PNG_BYTES);
    assert.ok(oversized.byteLength > MAX_SNAPSHOT_PNG_BYTES);
    assert.throws(
      () => saveSnapshotPng({ pngBase64: oversized.toString('base64'), snapshotDir: resolvedWithEnv }),
      /1 MiB/i
    );

    // Write 23 valid PNGs and verify FIFO-20 eviction deletes the oldest 3
    const writtenPaths: string[] = [];
    const validBase64 = validBuf.toString('base64');
    for (let i = 1; i <= 23; i++) {
      const saved = saveSnapshotPng({
        pngBase64: validBase64,
        displayName: `part_${i}.scad`,
        snapshotDir: resolvedWithEnv,
      });
      assert.ok(existsSync(saved.path));
      assert.equal(saved.width, 640);
      assert.equal(saved.height, 480);
      assert.equal(readFileSync(saved.path).byteLength, validBuf.byteLength);
      writtenPaths.push(saved.path);
    }

    const remaining = readdirSync(resolvedWithEnv).filter((f) => f.endsWith('.png'));
    assert.equal(remaining.length, 20);
    // Oldest 3 evicted, newest 20 retained
    assert.equal(existsSync(writtenPaths[0]), false);
    assert.equal(existsSync(writtenPaths[1]), false);
    assert.equal(existsSync(writtenPaths[2]), false);
    assert.equal(existsSync(writtenPaths[3]), true);
    assert.equal(existsSync(writtenPaths[22]), true);
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
  }
});

test('computeIdlePinTagOffset offsets badges away from click point and flips safely inside viewport bounds', () => {
  const centerTag = computeIdlePinTagOffset(0, 400, 300, 800, 600, 28, 14);
  const dist = Math.hypot(centerTag.x - 400, centerTag.y - 300);
  assert.ok(Math.abs(dist - 28) < 1e-3, `Expected stem distance 28, got ${dist}`);

  // Pin near top-left corner should flip inward instead of clipping negative
  const cornerTag = computeIdlePinTagOffset(0, 10, 10, 800, 600, 28, 14);
  assert.ok(cornerTag.x >= 14 && cornerTag.x <= 786);
  assert.ok(cornerTag.y >= 14 && cornerTag.y <= 586);
  assert.ok(cornerTag.x > 10 && cornerTag.y > 10, 'Top-left corner pin must flip inward');
});

test('computeCalloutLeaderGeometry connects ring perimeter to nearest floating card edge', () => {
  const card = { left: 260, top: 80, width: 274, height: 170 };

  // Pin to the left of the floating card -> anchors on card left edge at header height
  const leftLeader = computeCalloutLeaderGeometry(160, 110, 7.5, card);
  assert.equal(leftLeader.visible, true);
  assert.equal(leftLeader.endX, 260);
  assert.equal(leftLeader.endY, 102);
  const startDist = Math.hypot(leftLeader.startX - 160, leftLeader.startY - 110);
  assert.ok(Math.abs(startDist - 7.5) < 1e-3, `Leader should start on ring edge (dist=${startDist})`);

  // Pin to the right of the floating card -> anchors on card right edge
  const rightLeader = computeCalloutLeaderGeometry(600, 120, 7.5, card);
  assert.equal(rightLeader.visible, true);
  assert.equal(rightLeader.endX, 260 + 274);
  assert.equal(rightLeader.endY, 102);

  // Pin right on top of the card edge -> hides overlapping degenerate leader
  const overlapLeader = computeCalloutLeaderGeometry(258, 102, 7.5, card);
  assert.equal(overlapLeader.visible, false);
});

test('formatUserVisiblePinMessage renders only clean pin notes without raw CAD telemetry', () => {
  const pins: SpatialPin[] = [
    {
      uid: 'pin_1',
      number: 1,
      point: [12.4, 8.2, 12.0],
      normal: [0, 0, 1],
      faceLabel: '+Z top',
      boundsOffsets: null,
      note: 'Add M3 countersink hole here',
      priorTurn: false,
    },
    {
      uid: 'pin_2',
      number: 2,
      point: [40, 5, 6],
      normal: [1, 0, 0],
      faceLabel: '+X right',
      boundsOffsets: null,
      note: '   ',
      priorTurn: false,
    },
  ];

  const clean = formatUserVisiblePinMessage({
    displayName: 'bracket.scad',
    pins,
    snapshotPath: '/tmp/snapshots/snap-1.png',
    includeSnapshotPathFallback: false,
  });

  assert.equal(clean, '#1: Add M3 countersink hole here\n#2 (+X right)');
  assert.ok(!clean.includes('pos='));
  assert.ok(!clean.includes('normal='));
  assert.ok(!clean.includes('Dimensions:'));
  assert.ok(!clean.includes('Camera:'));
  assert.ok(!clean.includes('/tmp/snapshots/snap-1.png'));

  const withFallbackPath = formatUserVisiblePinMessage({
    displayName: 'bracket.scad',
    pins,
    snapshotPath: '/tmp/snapshots/snap-1.png',
    includeSnapshotPathFallback: true,
  });
  assert.equal(
    withFallbackPath,
    '#1: Add M3 countersink hole here\n#2 (+X right)\nSnapshot: /tmp/snapshots/snap-1.png'
  );

  // When no pins exist, falls back cleanly to measurement or displayName
  assert.equal(
    formatUserVisiblePinMessage({
      displayName: 'bracket.scad',
      pins: [],
      measurement: { p1: [0, 0, 0], p2: [3, 4, 0], distance: 5 },
    }),
    'bracket.scad — Measured 5.00 mm'
  );
});

