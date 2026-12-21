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
import { computeCompactUnifiedDiff } from '../src/shared/iterationHistory.ts';
import { mat4Multiply, OrbitCamera } from '../src/shared/math3d.ts';
import type { BoundingBox } from '../src/shared/protocol.ts';
import {
  MAX_HISTORICAL_DIFFS_CHARS,
  MAX_SPATIAL_PINS,
  SNAPSHOT_MAX_WIDTH,
  classifyCardinalFace,
  computeBoundsOffsets,
  computeCalloutLeaderGeometry,
  computeDownscaledDimensions,
  computeIdlePinTagOffset,
  describeCameraPose,
  formatPinProvenanceTag,
  formatSpatialPromptPayload,
  formatUserVisiblePinMessage,
  isPinBackFacing,
  isPinOccludedByMesh,
  projectWorldToScreen,
  summarizePinCountsByIteration,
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

test('formatPinProvenanceTag implements exact precedence, whitespace sanitization, and diffRole validation', () => {
  assert.equal(formatPinProvenanceTag({}), '');
  assert.equal(formatPinProvenanceTag({ iterationLabel: '   ', diffRangeLabel: '\n\t' }), '');
  assert.equal(formatPinProvenanceTag({ iterationLabel: 'v2' }), '[v2]');
  assert.equal(formatPinProvenanceTag({ iterationLabel: 'HEAD' }), '[HEAD]');
  assert.equal(formatPinProvenanceTag({ diffRangeLabel: 'v3→v8' }), '[v3→v8]');
  assert.equal(formatPinProvenanceTag({ diffRole: 'removed' }), '[removed]');
  assert.equal(
    formatPinProvenanceTag({ diffRangeLabel: 'v3→v8', diffRole: 'removed' }),
    '[v3→v8, removed]'
  );
  assert.equal(
    formatPinProvenanceTag({ iterationLabel: 'v2', diffRole: 'added' }),
    '[v2, added]'
  );
  // diffRangeLabel supersedes iterationLabel to avoid duplicating scope
  assert.equal(
    formatPinProvenanceTag({
      diffRangeLabel: 'v3→v8',
      iterationLabel: 'v3',
      diffRole: 'removed',
    }),
    '[v3→v8, removed]'
  );
  assert.equal(
    formatPinProvenanceTag({ diffRangeLabel: 'v3→v8', iterationLabel: 'v8' }),
    '[v3→v8]'
  );
  // Whitespace/newline collapsing and runtime invalid diffRole guard
  assert.equal(
    formatPinProvenanceTag({
      iterationLabel: ' v2\n  draft ',
      diffRole: 'invalid' as unknown as SpatialPin['diffRole'],
    }),
    '[v2 draft]'
  );
});

test('formatUserVisiblePinMessage formats mixed iteration/diff pin provenance while keeping chat clean', () => {
  const basePin = {
    point: [10, 10, 10] as [number, number, number],
    normal: [0, 0, 1] as [number, number, number],
    faceLabel: '+Z top',
    boundsOffsets: null,
    priorTurn: false,
  };
  const pins: SpatialPin[] = [
    { ...basePin, uid: 'p1', number: 1, iterationLabel: 'v2', note: 'Keep boss height' },
    {
      ...basePin,
      uid: 'p2',
      number: 2,
      diffRangeLabel: 'v3→v8',
      iterationLabel: 'v3',
      diffRole: 'removed',
      note: 'Restore drilled hole',
    },
    {
      ...basePin,
      uid: 'p3',
      number: 3,
      iterationLabel: 'v2',
      diffRole: 'added',
      note: 'Add chamfer',
    },
    { ...basePin, uid: 'p4', number: 4, iterationLabel: 'HEAD', note: '   ' },
  ];

  const msg = formatUserVisiblePinMessage({
    displayName: 'bracket.scad',
    pins,
  });

  assert.equal(
    msg,
    [
      '#1 [v2]: Keep boss height',
      '#2 [v3→v8, removed]: Restore drilled hole',
      '#3 [v2, added]: Add chamfer',
      '#4 [HEAD] (+Z top)',
    ].join('\n')
  );
  assert.ok(!msg.includes('pos='));
  assert.ok(!msg.includes('normal='));
  assert.ok(!msg.includes('## Historical Source Diffs'));
});

test('formatSpatialPromptPayload emits iteration/diff provenance, fence-safe diffs, and strict char bounds while keeping legacy parity', () => {
  const bounds: BoundingBox = {
    min: [0, 0, 0],
    max: [20, 20, 10],
    size: [20, 20, 10],
    center: [10, 10, 5],
    radius: 15,
  };
  const legacyPayload = formatSpatialPromptPayload({
    displayName: 'part.scad',
    mode: '3d',
    bounds,
    triangleCount: 24,
    cameraPose: null,
    pins: [],
    overrides: {},
    measurement: null,
  });
  assert.ok(!legacyPayload.includes('Active view:'));
  assert.ok(!legacyPayload.includes('Active iteration:'));
  assert.ok(!legacyPayload.includes('## Historical Source Diffs'));

  const singleIterPayload = formatSpatialPromptPayload({
    displayName: 'part.scad',
    mode: '3d',
    bounds,
    triangleCount: 24,
    cameraPose: null,
    pins: [],
    overrides: {},
    measurement: null,
    activeIterationLabel: 'v2',
    historicalCodeDiffs: [{ iterationLabel: 'v2', targetLabel: 'v5', unifiedDiff: '   \n\t ' }],
  });
  assert.ok(singleIterPayload.includes('Active iteration: v2'));
  assert.ok(!singleIterPayload.includes('## Historical Source Diffs'));

  const diffPayload = formatSpatialPromptPayload({
    displayName: 'part.scad',
    mode: '3d',
    bounds,
    triangleCount: 24,
    cameraPose: null,
    pins: [
      {
        uid: 'p1',
        number: 1,
        point: [5, 5, 10],
        normal: [0, 0, 1],
        faceLabel: '+Z top',
        boundsOffsets: null,
        note: 'Keep this boss',
        priorTurn: false,
        iterationLabel: 'v2',
      },
      {
        uid: 'p2',
        number: 2,
        point: [12, 8, 5],
        normal: [1, 0, 0],
        faceLabel: '+X right',
        boundsOffsets: null,
        note: 'Restore hole',
        priorTurn: true,
        diffRangeLabel: 'v3→v8',
        iterationLabel: 'v3',
        diffRole: 'removed',
        capturedSnapshotId: 'snap_9',
      },
    ],
    overrides: {},
    measurement: null,
    activeIterationLabel: 'v8',
    diffRangeLabel: 'v3→v8',
    snapshotPath: '/tmp/snaps/snap_9.png',
    historicalCodeDiffs: [
      {
        iterationLabel: 'v2',
        targetLabel: 'v8',
        unifiedDiff:
          '\n module body() {\n // fence test ``` backticks\n-  cube(10);\n+  cube(20);\n }\n',
      },
    ],
    userPrompt: 'Please update the model accordingly.',
  });

  assert.ok(diffPayload.includes('Active view: Diff v3→v8 (iteration v8)'));
  assert.ok(diffPayload.includes('- Pin #1 [v2]: pos=[5.00, 5.00, 10.00] mm'));
  assert.ok(
    diffPayload.includes(
      '- Pin #2 [v3→v8, removed] [prior turn]: pos=[12.00, 8.00, 5.00] mm | normal=[1.000, 0.000, 0.000] (+X right) | source iteration: v3 | snapshot: snap_9'
    ),
    diffPayload
  );
  assert.ok(diffPayload.includes('## Historical Source Diffs'));
  assert.ok(diffPayload.includes('### v2 → v8'));
  // Backtick breakout defense: triple backticks in content require 4-backtick fence
  assert.ok(diffPayload.includes('````diff\n module body() {'), diffPayload);
  assert.ok(diffPayload.includes('\n````\n'), diffPayload);
  // Ordering: Annotated Snapshot -> Historical Source Diffs -> userPrompt
  const snapIdx = diffPayload.indexOf('Annotated Snapshot: /tmp/snaps/snap_9.png');
  const diffsIdx = diffPayload.indexOf('## Historical Source Diffs');
  const promptIdx = diffPayload.indexOf('Please update the model accordingly.');
  assert.ok(snapIdx > 0 && diffsIdx > snapIdx && promptIdx > diffsIdx);

  // Oversized diffs obey MAX_HISTORICAL_DIFFS_CHARS budget and omit overflow entries cleanly
  assert.equal(MAX_HISTORICAL_DIFFS_CHARS, 8_000);
  const hugeLine = '+// ' + 'x'.repeat(180);
  const hugeDiff = Array.from({ length: 60 }, () => hugeLine).join('\n'); // > 10,800 chars
  const boundedPayload = formatSpatialPromptPayload({
    displayName: 'part.scad',
    mode: '3d',
    bounds: null,
    triangleCount: 0,
    cameraPose: null,
    pins: [],
    overrides: {},
    measurement: null,
    historicalCodeDiffs: [
      { iterationLabel: 'v1', targetLabel: 'v8', unifiedDiff: hugeDiff },
      { iterationLabel: 'v2', targetLabel: 'v8', unifiedDiff: '-cube(1);\n+cube(2);' },
    ],
  });
  assert.ok(boundedPayload.includes('... (truncated)'), boundedPayload);
  assert.ok(
    boundedPayload.includes('... (1 more historical diff(s) omitted due to size budget)'),
    boundedPayload
  );
  assert.ok(boundedPayload.length < MAX_HISTORICAL_DIFFS_CHARS + 500);
});

test('summarizePinCountsByIteration aggregates safely and rejects prototype-pollution keys', () => {
  const basePin = {
    point: [0, 0, 0] as [number, number, number],
    normal: [0, 0, 1] as [number, number, number],
    faceLabel: '+Z top',
    boundsOffsets: null,
    note: '',
    priorTurn: false,
  };

  assert.deepEqual(summarizePinCountsByIteration([]), {});

  const pins: SpatialPin[] = [
    { ...basePin, uid: 'p1', number: 1, iterationId: 'iter_1' },
    { ...basePin, uid: 'p2', number: 2, iterationId: ' iter_1 ' },
    { ...basePin, uid: 'p3', number: 3, iterationId: 'iter_2' },
    { ...basePin, uid: 'p4', number: 4, iterationId: 'git_head' },
    { ...basePin, uid: 'p5', number: 5, iterationId: '   ' },
    { ...basePin, uid: 'p6', number: 6 },
    { ...basePin, uid: 'p7', number: 7, iterationId: '__proto__' },
    { ...basePin, uid: 'p8', number: 8, iterationId: 'constructor' },
    { ...basePin, uid: 'p9', number: 9, iterationId: 'prototype' },
    { ...basePin, uid: 'p10', number: 10, iterationId: 'toString' },
  ];

  const counts = summarizePinCountsByIteration(pins);
  assert.deepEqual(counts, {
    iter_1: 2,
    iter_2: 1,
    git_head: 1,
    toString: 1,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(counts, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(counts, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(counts, 'prototype'), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('regression C1-D3: formatSpatialPromptPayload preserves trailing blank context lines (" ") in unified diffs', () => {
  const rawDiff = computeCompactUnifiedDiff('a = 1;\nb = 2;\n\n', 'a = 1;\nb = 3;\n\n', {
    fromLabel: 'v1',
    toLabel: 'v2',
    contextLines: 1,
  });
  assert.ok(rawDiff.endsWith('\n '), `Expected rawDiff to end with blank context line: ${JSON.stringify(rawDiff)}`);

  const payload = formatSpatialPromptPayload({
    displayName: 'part.scad',
    mode: '3d',
    bounds: null,
    triangleCount: 0,
    cameraPose: null,
    pins: [],
    overrides: {},
    measurement: null,
    historicalCodeDiffs: [
      { iterationLabel: 'v1', targetLabel: 'v2', unifiedDiff: `${rawDiff}\r\n` },
    ],
  });

  const expectedFenceBlock = `\`\`\`diff\n${rawDiff}\n\`\`\``;
  assert.ok(
    payload.includes(expectedFenceBlock),
    `Expected exact blank context line preserved inside diff fence.\nExpected:\n${JSON.stringify(expectedFenceBlock)}\nActual:\n${JSON.stringify(payload)}`
  );
});

test('regression C1-D4 & C1-D5: formatSpatialPromptPayload enforces strict total section budget and never silently truncates', () => {
  const extractHistoricalSection = (payload: string): string => {
    const start = payload.indexOf('## Historical Source Diffs');
    assert.ok(start >= 0, 'Expected ## Historical Source Diffs header');
    return payload.slice(start);
  };

  const makeCtx = (historicalCodeDiffs: Array<{ iterationLabel: string; targetLabel: string; unifiedDiff: string }>) =>
    formatSpatialPromptPayload({
      displayName: 'part.scad',
      mode: '3d',
      bounds: null,
      triangleCount: 0,
      cameraPose: null,
      pins: [],
      overrides: {},
      measurement: null,
      historicalCodeDiffs,
    });

  // C1-D4: tiny remaining budget (1..16 chars left after earlier diff) omits cleanly instead of silent truncation
  const secondDiff = '--- v2\n+++ v8\n@@ -1,1 +1,1 @@\n-cube(1);\n+cube(2);';
  for (const fillerLen of [7880, 7885, 7889, 7895, 7905, 7990]) {
    const payload = makeCtx([
      { iterationLabel: 'v1', targetLabel: 'v8', unifiedDiff: 'x'.repeat(fillerLen) },
      { iterationLabel: 'v2', targetLabel: 'v8', unifiedDiff: secondDiff },
      { iterationLabel: 'v3', targetLabel: 'v8', unifiedDiff: '+sphere(5);' },
    ]);
    const section = extractHistoricalSection(payload);
    assert.ok(
      section.length <= MAX_HISTORICAL_DIFFS_CHARS,
      `fillerLen=${fillerLen}: section.length=${section.length} exceeded ${MAX_HISTORICAL_DIFFS_CHARS}`
    );

    // Every emitted v2 block MUST either contain the full secondDiff or explicitly include '... (truncated)'
    const v2Idx = section.indexOf('### v2 → v8');
    if (v2Idx !== -1) {
      const afterV2 = section.slice(v2Idx);
      assert.ok(
        afterV2.includes(secondDiff) || afterV2.includes('... (truncated)'),
        `fillerLen=${fillerLen}: silent truncation detected in v2 block:\n${afterV2}`
      );
    } else {
      assert.ok(
        section.includes('omitted due to size budget'),
        `fillerLen=${fillerLen}: expected omission notice when v2 is omitted`
      );
    }
  }

  // C1-D5a: 20 x 400-backtick diffs (dynamic fence inflation attack)
  const backtickDiffs = Array.from({ length: 20 }, (_, i) => ({
    iterationLabel: `v${i + 1}`,
    targetLabel: 'v21',
    unifiedDiff: '`'.repeat(400),
  }));
  const backtickSection = extractHistoricalSection(makeCtx(backtickDiffs));
  assert.ok(
    backtickSection.length <= MAX_HISTORICAL_DIFFS_CHARS,
    `Backtick section overflowed: ${backtickSection.length} > ${MAX_HISTORICAL_DIFFS_CHARS}`
  );
  assert.ok(backtickSection.includes('omitted due to size budget'), backtickSection);
  // Verify every fenced block in backtickSection has a strictly longer fence than any backtick run inside its body
  const fenceMatches = [...backtickSection.matchAll(/^(`{3,})diff\n([\s\S]*?)\n\1$/gm)];
  assert.ok(fenceMatches.length >= 1, 'Expected at least 1 fenced backtick block');
  for (const m of fenceMatches) {
    const fenceLen = m[1].length;
    const bodyRuns = m[2].match(/`+/g) ?? [];
    for (const run of bodyRuns) {
      assert.ok(run.length < fenceLen, `Fence breakout: body run ${run.length} >= fence ${fenceLen}`);
    }
  }

  // C1-D5b: 1000 tiny '+a' diffs (heading/fence overhead attack)
  const tinyDiffs = Array.from({ length: 1000 }, (_, i) => ({
    iterationLabel: `v${i + 1}`,
    targetLabel: 'v1001',
    unifiedDiff: '+a',
  }));
  const tinySection = extractHistoricalSection(makeCtx(tinyDiffs));
  assert.ok(
    tinySection.length <= MAX_HISTORICAL_DIFFS_CHARS,
    `1000-tiny-diffs section overflowed: ${tinySection.length} > ${MAX_HISTORICAL_DIFFS_CHARS}`
  );
  assert.ok(tinySection.includes('omitted due to size budget'));

  // C1-D5c: 20 x 1000-char-label diffs (label inflation attack)
  const longLabelDiffs = Array.from({ length: 20 }, () => ({
    iterationLabel: 'v'.repeat(1000),
    targetLabel: 't'.repeat(1000),
    unifiedDiff: '+a',
  }));
  const longLabelSection = extractHistoricalSection(makeCtx(longLabelDiffs));
  assert.ok(
    longLabelSection.length <= MAX_HISTORICAL_DIFFS_CHARS,
    `Long-label section overflowed: ${longLabelSection.length} > ${MAX_HISTORICAL_DIFFS_CHARS}`
  );
  assert.ok(longLabelSection.includes('omitted due to size budget'));

  // C1-D5d: single entry whose heading alone exceeds MAX_HISTORICAL_DIFFS_CHARS
  const giantLabelSection = extractHistoricalSection(
    makeCtx([{ iterationLabel: 'v'.repeat(9000), targetLabel: 'v2', unifiedDiff: '+a' }])
  );
  assert.ok(
    giantLabelSection.length <= MAX_HISTORICAL_DIFFS_CHARS,
    `Giant-label section overflowed: ${giantLabelSection.length}`
  );
  assert.ok(giantLabelSection.includes('1 more historical diff(s) omitted due to size budget'));
});


