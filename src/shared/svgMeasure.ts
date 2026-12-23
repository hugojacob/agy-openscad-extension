// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  MEAS_CIRCLE_MAX_RADIAL_ERR_RATIO,
  MEAS_CIRCLE_MIN_SEGMENTS,
  MEAS_SNAP_CENTER_PX,
  MEAS_SNAP_MIDPOINT_PX,
  MEAS_SNAP_VERTEX_PX,
  fitCircle2d,
  type MeasureAxisLock,
  type MeasureSnapKind,
} from './cadMeasure.ts';

export type Vec2 = [number, number];

export interface SvgCircleFeature {
  readonly id: number;
  /** Center in raw SVG viewBox coordinates */
  readonly svgCenter: Vec2;
  /** Center in OpenSCAD physical mm coordinates (scadY = -svgY) */
  readonly scadCenter: Vec2;
  readonly radiusMm: number;
  readonly diameterMm: number;
  readonly svgRadius: number;
  readonly segments: number;
  readonly lowResolution: boolean;
}

export interface SvgEdgeMidpoint {
  readonly svgMidpoint: Vec2;
  readonly svgA: Vec2;
  readonly svgB: Vec2;
}

export interface SvgMeasureFeatures {
  readonly vertices: readonly Vec2[];
  readonly midpoints: readonly SvgEdgeMidpoint[];
  readonly circles: readonly SvgCircleFeature[];
  readonly unitToMm: number;
}

export interface SvgSnappedPoint {
  /** Coordinates in raw SVG viewBox space (for rendering overlays inside the SVG) */
  readonly svgPoint: Vec2;
  /** Coordinates in OpenSCAD physical mm space (scadX = svgX * unitToMm, scadY = -svgY * unitToMm) */
  readonly scadPoint: Vec2;
  readonly snapKind: MeasureSnapKind;
  readonly circle?: SvgCircleFeature;
}

export interface SvgAxisLockedResult {
  readonly p1Svg: Vec2;
  readonly p2SvgEffective: Vec2;
  readonly p1Scad: Vec2;
  readonly p2ScadEffective: Vec2;
  readonly distanceMm: number;
  readonly dxMm: number;
  readonly dyMm: number;
}

const SVG_MEAS_UNIT_TO_MM: Readonly<Record<string, number>> = {
  '': 1,
  mm: 1,
  cm: 10,
  in: 25.4,
  pt: 25.4 / 72,
  pc: 25.4 / 6,
  px: 1,
};

/**
 * Computes the physical mm-per-SVG-viewBox-unit scale factor from `<svg width="..." viewBox="...">`.
 */
export function svgMeasComputeUnitToMm(
  widthAttr: string | null | undefined,
  viewBoxAttr: string | null | undefined
): number {
  if (!widthAttr || !viewBoxAttr) return 1;
  const wMatch = widthAttr.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|cm|in|pt|pc|px)?$/i);
  if (!wMatch) return 1;
  const physVal = parseFloat(wMatch[1]);
  const unit = (wMatch[2] || '').toLowerCase();
  const unitScale = SVG_MEAS_UNIT_TO_MM[unit] ?? 1;
  const vbParts = viewBoxAttr
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vbParts.length !== 4 || !Number.isFinite(vbParts[2]) || vbParts[2] <= 0) {
    return unitScale;
  }
  const mmWidth = physVal * unitScale;
  const ratio = mmWidth / vbParts[2];
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * Converts a raw SVG viewBox coordinate to OpenSCAD physical 2D mm coordinates.
 * OpenSCAD's SVG exporter inverts the Y axis (`y_svg = -y_scad`), so `scadY = -svgY * unitToMm`.
 */
export function svgMeasToScadCoords(svgX: number, svgY: number, unitToMm = 1): Vec2 {
  const x = svgX * unitToMm;
  const y = -svgY * unitToMm;
  return [x === 0 ? 0 : x, y === 0 ? 0 : y];
}

/**
 * Parses an SVG `<path d="...">` string into discrete polygon subpaths.
 * Handles OpenSCAD's compound `M...L...z M...L...z` output as well as relative
 * commands (`m/l/h/v`), `H/V`, curve endpoint extraction (`C/S/Q/T/A`), commas,
 * newlines, and scientific notation.
 */
export function svgMeasParsePathSubpaths(
  d: string
): Array<{ points: Vec2[]; closed: boolean }> {
  const tokens = d.match(/[a-zA-Z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!tokens || tokens.length === 0) return [];

  const subpaths: Array<{ points: Vec2[]; closed: boolean }> = [];
  let currentPts: Vec2[] = [];
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let cmd = '';
  let i = 0;

  const isCmd = (t: string): boolean => /^[a-zA-Z]$/.test(t);
  const nextNum = (): number => (i < tokens.length ? parseFloat(tokens[i++]) : NaN);

  const flushSubpath = (closed: boolean): void => {
    if (currentPts.length >= 2) {
      // Remove duplicate closing point matching first point
      if (closed && currentPts.length > 2) {
        const first = currentPts[0];
        const last = currentPts[currentPts.length - 1];
        if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 1e-6) {
          currentPts.pop();
        }
      }
      subpaths.push({ points: currentPts, closed });
    }
    currentPts = [];
  };

  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      break;
    }

    if (cmd === 'Z' || cmd === 'z') {
      curX = startX;
      curY = startY;
      flushSubpath(true);
      cmd = '';
      continue;
    }

    if (cmd === 'M' || cmd === 'm') {
      if (currentPts.length > 0) flushSubpath(false);
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      if (cmd === 'm') {
        curX += x;
        curY += y;
      } else {
        curX = x;
        curY = y;
      }
      startX = curX;
      startY = curY;
      currentPts = [[curX, curY]];
      // Subsequent coordinate pairs after M/m are implicit L/l
      cmd = cmd === 'm' ? 'l' : 'L';
      continue;
    }

    if (cmd === 'L' || cmd === 'l') {
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      if (cmd === 'l') {
        curX += x;
        curY += y;
      } else {
        curX = x;
        curY = y;
      }
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'H' || cmd === 'h') {
      const x = nextNum();
      if (!Number.isFinite(x)) break;
      curX = cmd === 'h' ? curX + x : x;
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'V' || cmd === 'v') {
      const y = nextNum();
      if (!Number.isFinite(y)) break;
      curY = cmd === 'v' ? curY + y : y;
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'C' || cmd === 'c') {
      nextNum(); nextNum(); nextNum(); nextNum();
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      curX = cmd === 'c' ? curX + x : x;
      curY = cmd === 'c' ? curY + y : y;
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'S' || cmd === 's' || cmd === 'Q' || cmd === 'q') {
      nextNum(); nextNum();
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      curX = cmd === 's' || cmd === 'q' ? curX + x : x;
      curY = cmd === 's' || cmd === 'q' ? curY + y : y;
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'T' || cmd === 't') {
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      curX = cmd === 't' ? curX + x : x;
      curY = cmd === 't' ? curY + y : y;
      currentPts.push([curX, curY]);
      continue;
    }

    if (cmd === 'A' || cmd === 'a') {
      nextNum(); nextNum(); nextNum(); nextNum(); nextNum();
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      curX = cmd === 'a' ? curX + x : x;
      curY = cmd === 'a' ? curY + y : y;
      currentPts.push([curX, curY]);
      continue;
    }

    break;
  }

  if (currentPts.length > 0) {
    flushSubpath(false);
  }
  return subpaths;
}

/**
 * Extracts 2D snap vertices, edge midpoints, and circle/hole centers directly from raw SVG markup
 * (zero DOM dependency — runs identically in Node tests and Browser Viewer2D).
 */
export function svgMeasExtractFeatures(svgText: string): SvgMeasureFeatures {
  const svgTagMatch = svgText.match(/<svg\b([^>]*)>/i);
  const svgAttrs = svgTagMatch ? svgTagMatch[1] : '';
  const widthAttr = svgAttrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i)?.[1] ?? null;
  const viewBoxAttr = svgAttrs.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1] ?? null;
  const unitToMm = svgMeasComputeUnitToMm(widthAttr, viewBoxAttr);

  const vertices: Vec2[] = [];
  const seenVerts = new Set<string>();
  const midpoints: SvgEdgeMidpoint[] = [];
  const circles: SvgCircleFeature[] = [];

  const addVertex = (x: number, y: number): void => {
    const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
    if (!seenVerts.has(key)) {
      seenVerts.add(key);
      vertices.push([x, y]);
    }
  };

  const addPolyline = (pts: readonly Vec2[], closed: boolean): void => {
    if (pts.length < 2) return;
    for (const [x, y] of pts) addVertex(x, y);
    const edgeCount = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < edgeCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) continue;
      midpoints.push({
        svgMidpoint: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5],
        svgA: a,
        svgB: b,
      });
    }

    // Attempt shared circle fit on closed subpaths (N >= 8)
    if (closed && pts.length >= MEAS_CIRCLE_MIN_SEGMENTS) {
      const fit = fitCircle2d(pts);
      if (fit && fit.radius > 1e-4) {
        const maxErr = fit.radius * MEAS_CIRCLE_MAX_RADIAL_ERR_RATIO;
        let ok = true;
        const angles: number[] = [];
        for (const [px, py] of pts) {
          const d = Math.hypot(px - fit.cx, py - fit.cy);
          if (Math.abs(d - fit.radius) > maxErr) {
            ok = false;
            break;
          }
          angles.push(Math.atan2(py - fit.cy, px - fit.cx));
        }
        if (ok) {
          angles.sort((a, b) => a - b);
          let maxGap = 0;
          for (let i = 0; i < angles.length; i++) {
            const nextA = i + 1 < angles.length ? angles[i + 1] : angles[0] + Math.PI * 2;
            if (nextA - angles[i] > maxGap) maxGap = nextA - angles[i];
          }
          if (maxGap <= ((Math.PI * 2) / pts.length) * 1.5) {
            const radiusMm = fit.radius * unitToMm;
            circles.push({
              id: circles.length + 1,
              svgCenter: [fit.cx, fit.cy],
              scadCenter: svgMeasToScadCoords(fit.cx, fit.cy, unitToMm),
              radiusMm,
              diameterMm: radiusMm * 2,
              svgRadius: fit.radius,
              segments: pts.length,
              lowResolution: pts.length < 16,
            });
          }
        }
      }
    }
  };

  // 1. Parse <path d="..."> (OpenSCAD's primary 2D export format!)
  const pathRe = /<path\b[^>]*\bd\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = pathRe.exec(svgText)) !== null) {
    const subpaths = svgMeasParsePathSubpaths(m[1]);
    for (const sp of subpaths) {
      addPolyline(sp.points, sp.closed);
    }
  }

  // 2. Parse <polygon> / <polyline>
  const polyRe = /<(polygon|polyline)\b[^>]*\bpoints\s*=\s*["']([^"']+)["'][^>]*>/gi;
  while ((m = polyRe.exec(svgText)) !== null) {
    const closed = m[1].toLowerCase() === 'polygon';
    const nums = m[2].match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
    if (!nums) continue;
    const pts: Vec2[] = [];
    for (let k = 0; k + 1 < nums.length; k += 2) {
      pts.push([parseFloat(nums[k]), parseFloat(nums[k + 1])]);
    }
    addPolyline(pts, closed);
  }

  // 3. Parse <rect>
  const rectRe = /<rect\b([^>]*)>/gi;
  while ((m = rectRe.exec(svgText)) !== null) {
    const attrs = m[1];
    const x = parseFloat(attrs.match(/\bx\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const y = parseFloat(attrs.match(/\by\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const w = parseFloat(attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const h = parseFloat(attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      addPolyline([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true);
    }
  }

  // 4. Parse <circle>
  const circleRe = /<circle\b([^>]*)>/gi;
  while ((m = circleRe.exec(svgText)) !== null) {
    const attrs = m[1];
    const cx = parseFloat(attrs.match(/\bcx\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const cy = parseFloat(attrs.match(/\bcy\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const r = parseFloat(attrs.match(/\br\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0) {
      const radiusMm = r * unitToMm;
      circles.push({
        id: circles.length + 1,
        svgCenter: [cx, cy],
        scadCenter: svgMeasToScadCoords(cx, cy, unitToMm),
        radiusMm,
        diameterMm: radiusMm * 2,
        svgRadius: r,
        segments: 64,
        lowResolution: false,
      });
    }
  }

  // 5. Parse <line>
  const lineRe = /<line\b([^>]*)>/gi;
  while ((m = lineRe.exec(svgText)) !== null) {
    const attrs = m[1];
    const x1 = parseFloat(attrs.match(/\bx1\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const y1 = parseFloat(attrs.match(/\by1\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const x2 = parseFloat(attrs.match(/\bx2\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    const y2 = parseFloat(attrs.match(/\by2\s*=\s*["']([^"']+)["']/i)?.[1] ?? '0');
    if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
      addPolyline([[x1, y1], [x2, y2]], false);
    }
  }

  return { vertices, midpoints, circles, unitToMm };
}

/**
 * Snaps a raw 2D SVG point to the highest-priority target (`Vtx` > `Cen` > `Mid` > `Surf`).
 */
export function svgMeasSnapPoint(
  svgX: number,
  svgY: number,
  features: SvgMeasureFeatures,
  svgUnitsPerPx: number,
  snapEnabled: boolean
): SvgSnappedPoint {
  const u = features.unitToMm;
  if (!snapEnabled) {
    return {
      svgPoint: [svgX, svgY],
      scadPoint: svgMeasToScadCoords(svgX, svgY, u),
      snapKind: 'surface',
    };
  }

  const vtxR = MEAS_SNAP_VERTEX_PX * svgUnitsPerPx;
  const cenR = MEAS_SNAP_CENTER_PX * svgUnitsPerPx;
  const midR = MEAS_SNAP_MIDPOINT_PX * svgUnitsPerPx;

  let bestCircle: SvgCircleFeature | null = null;
  let bestCircleDist = Infinity;
  for (const c of features.circles) {
    const dCenter = Math.hypot(svgX - c.svgCenter[0], svgY - c.svgCenter[1]);
    if (dCenter <= cenR && dCenter < bestCircleDist) {
      bestCircleDist = dCenter;
      bestCircle = c;
      continue;
    }
    const dRim = Math.abs(dCenter - c.svgRadius);
    if (dRim <= cenR && dRim < bestCircleDist) {
      bestCircleDist = dRim;
      bestCircle = c;
    }
  }

  let bestVtx: Vec2 | null = null;
  let bestVtxDist = vtxR;
  for (const v of features.vertices) {
    const d = Math.hypot(svgX - v[0], svgY - v[1]);
    if (d <= bestVtxDist) {
      bestVtxDist = d;
      bestVtx = v;
    }
  }

  let bestMid: Vec2 | null = null;
  let bestMidDist = midR;
  for (const edge of features.midpoints) {
    const d = Math.hypot(svgX - edge.svgMidpoint[0], svgY - edge.svgMidpoint[1]);
    if (d <= bestMidDist) {
      bestMidDist = d;
      bestMid = edge.svgMidpoint;
    }
  }

  if (bestCircle && (!bestVtx || bestCircleDist <= vtxR * 0.65)) {
    return {
      svgPoint: bestCircle.svgCenter,
      scadPoint: bestCircle.scadCenter,
      snapKind: 'center',
      circle: bestCircle,
    };
  }
  if (bestVtx) {
    return {
      svgPoint: bestVtx,
      scadPoint: svgMeasToScadCoords(bestVtx[0], bestVtx[1], u),
      snapKind: 'vertex',
    };
  }
  if (bestCircle) {
    return {
      svgPoint: bestCircle.svgCenter,
      scadPoint: bestCircle.scadCenter,
      snapKind: 'center',
      circle: bestCircle,
    };
  }
  if (bestMid) {
    return {
      svgPoint: bestMid,
      scadPoint: svgMeasToScadCoords(bestMid[0], bestMid[1], u),
      snapKind: 'midpoint',
    };
  }

  return {
    svgPoint: [svgX, svgY],
    scadPoint: svgMeasToScadCoords(svgX, svgY, u),
    snapKind: 'surface',
  };
}

/**
 * Applies Free / X / Y orthogonal axis lock to a 2D SVG measurement with exact OpenSCAD Y-inversion.
 */
export function svgMeasApplyAxisLock(
  p1Svg: Vec2,
  p2SvgRaw: Vec2,
  axisLock: MeasureAxisLock,
  unitToMm = 1
): SvgAxisLockedResult {
  let p2SvgEffective: Vec2 = p2SvgRaw;
  if (axisLock === 'x') {
    p2SvgEffective = [p2SvgRaw[0], p1Svg[1]];
  } else if (axisLock === 'y') {
    p2SvgEffective = [p1Svg[0], p2SvgRaw[1]];
  }
  const p1Scad = svgMeasToScadCoords(p1Svg[0], p1Svg[1], unitToMm);
  const p2ScadEffective = svgMeasToScadCoords(p2SvgEffective[0], p2SvgEffective[1], unitToMm);
  const dxMm = p2ScadEffective[0] - p1Scad[0];
  const dyMm = p2ScadEffective[1] - p1Scad[1];
  return {
    p1Svg,
    p2SvgEffective,
    p1Scad,
    p2ScadEffective,
    distanceMm: Math.hypot(dxMm, dyMm),
    dxMm,
    dyMm,
  };
}
