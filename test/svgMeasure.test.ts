// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  svgMeasApplyAxisLock,
  svgMeasComputeUnitToMm,
  svgMeasExtractFeatures,
  svgMeasParsePathSubpaths,
  svgMeasSnapPoint,
  svgMeasToScadCoords,
} from '../src/shared/svgMeasure.ts';

function buildCirclePathD(cx: number, cy: number, r: number, segs: number): string {
  const parts: string[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const x = (cx + r * Math.cos(a)).toFixed(4);
    const y = (cy + r * Math.sin(a)).toFixed(4);
    parts.push(i === 0 ? `M ${x},${y}` : `L ${x},${y}`);
  }
  parts.push('z');
  return parts.join(' ');
}

describe('2D SVG Measurement Parity Engine (src/shared/svgMeasure.ts)', () => {
  it('parses OpenSCAD compound <path d="M...L...z M...L...z"> subpaths and detects 2D circles with inverted Y', () => {
    const outerRect = 'M 0,0 L 80,0 L 80,-40 L 0,-40 z';
    // Hole at OpenSCAD (25, 10) is exported by OpenSCAD SVG at (25, -10)
    const hole16 = buildCirclePathD(25, -10, 4, 16);
    const hex6 = buildCirclePathD(60, -20, 4, 6);
    const svg = `<svg width="80mm" height="40mm" viewBox="0 -40 80 40" xmlns="http://www.w3.org/2000/svg"><path d="${outerRect} ${hole16} ${hex6}" fill="none" stroke="black"/></svg>`;

    const subpaths = svgMeasParsePathSubpaths(`${outerRect} ${hole16} ${hex6}`);
    assert.equal(subpaths.length, 3);
    assert.equal(subpaths[0].closed, true);
    assert.equal(subpaths[0].points.length, 4);
    assert.equal(subpaths[1].points.length, 16);

    const features = svgMeasExtractFeatures(svg);
    assert.equal(features.unitToMm, 1);
    // Only the 16-gon hole passes N >= 8; the 4-gon rect and 6-gon hex are rejected
    assert.equal(features.circles.length, 1);
    const c = features.circles[0];
    assert.ok(Math.abs(c.diameterMm - 8) < 1e-2);
    // OpenSCAD Y inversion: svgY = -10 -> scadY = +10!
    assert.ok(Math.abs(c.scadCenter[0] - 25) < 1e-2);
    assert.ok(Math.abs(c.scadCenter[1] - 10) < 1e-2);
  });

  it('normalizes non-mm physical SVG units (cm, in) and negates Y for OpenSCAD parity', () => {
    assert.ok(Math.abs(svgMeasComputeUnitToMm('2in', '0 0 2 1') - 25.4) < 1e-6);
    assert.ok(Math.abs(svgMeasComputeUnitToMm('10cm', '0 0 100 50') - 1) < 1e-6);
    assert.deepEqual(svgMeasToScadCoords(25, -10, 1), [25, 10]);
  });

  it('snaps to 2D vertices, circle centers, and midpoints and applies Free/X/Y axis lock', () => {
    const hole = buildCirclePathD(20, -15, 5, 16);
    const svg = `<svg width="50mm" height="30mm" viewBox="0 -30 50 30"><path d="M 0,0 L 50,0 L 50,-30 L 0,-30 z ${hole}"/></svg>`;
    const features = svgMeasExtractFeatures(svg);

    // Near vertex (0, 0) -> snaps to vertex
    const vtx = svgMeasSnapPoint(0.2, -0.2, features, 0.1, true);
    assert.equal(vtx.snapKind, 'vertex');
    assert.deepEqual(vtx.scadPoint, [0, 0]);

    // Near hole center (20, -15) -> snaps to center with scadPoint [20, 15]
    const cen = svgMeasSnapPoint(20.1, -15.1, features, 0.1, true);
    assert.equal(cen.snapKind, 'center');
    assert.ok(Math.abs(cen.scadPoint[0] - 20) < 1e-2);
    assert.ok(Math.abs(cen.scadPoint[1] - 15) < 1e-2);

    // Near bottom-edge midpoint (25, 0) -> snaps to midpoint
    const mid = svgMeasSnapPoint(25.1, 0.1, features, 0.1, true);
    assert.equal(mid.snapKind, 'midpoint');
    assert.deepEqual(mid.scadPoint, [25, 0]);

    // X-lock & Y-lock preserve signed OpenSCAD ΔY (upward in OpenSCAD = negative svgY = positive ΔY!)
    const lockY = svgMeasApplyAxisLock([10, 0], [30, -20], 'y', 1);
    assert.equal(lockY.dxMm, 0);
    assert.equal(lockY.dyMm, 20);
    assert.equal(lockY.distanceMm, 20);
  });
});
