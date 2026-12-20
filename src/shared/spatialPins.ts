// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  raycastMesh,
  vec3Add,
  vec3Distance,
  vec3Dot,
  vec3Length,
  vec3Normalize,
  vec3Scale,
  vec3Sub,
  type Vec3,
} from './math3d.ts';
import type { BoundingBox, ProjectionMode } from './protocol.ts';

export const MAX_SPATIAL_PINS = 8;
export const SNAPSHOT_MAX_WIDTH = 1280;

export interface BoundsOffsets {
  fromMinX: number;
  fromMaxX: number;
  fromMinY: number;
  fromMaxY: number;
  fromMinZ: number;
  fromMaxZ: number;
}

export interface SpatialPin {
  /** Stable internal unique key for UI focus/popover binding */
  uid: string;
  /** 1-based display badge number (#1..#8) */
  number: number;
  /** World-space surface point in millimeters [x, y, z] */
  point: Vec3;
  /** Unit outward surface normal */
  normal: Vec3;
  /** Human-readable cardinal/oblique face classification (e.g. "+Z top", "-Y front") */
  faceLabel: string;
  /** Distance from active bounding box faces in mm */
  boundsOffsets: BoundsOffsets | null;
  /** User-authored annotation note for the agent */
  note: string;
  /** True after an incoming tool-result so user can verify geometry changes before clearing */
  priorTurn: boolean;
}

export interface CameraPoseSummary {
  position: Vec3;
  target: Vec3;
  distance: number;
  azimuthDeg: number;
  elevationDeg: number;
  projection: ProjectionMode;
  viewLabel: string;
}

export interface PinProjection {
  /** Viewport CSS pixel X coordinate */
  x: number;
  /** Viewport CSS pixel Y coordinate */
  y: number;
  ndcX: number;
  ndcY: number;
  ndcZ: number;
  /** True when the point is inside the camera clip frustum */
  inView: boolean;
}

export interface VisiblePinCallout {
  number: number;
  /** Normalized horizontal coordinate [0..1] across the canvas */
  normX: number;
  /** Normalized vertical coordinate [0..1] across the canvas */
  normY: number;
  priorTurn?: boolean;
}

export interface SpatialMeasurementVector {
  p1: Vec3 | null;
  p2: Vec3 | null;
  distance: number | null;
}

export interface PinPromptContext {
  displayName: string;
  mode: '3d' | '2d';
  bounds: BoundingBox | null;
  triangleCount: number;
  cameraPose: CameraPoseSummary | null;
  pins: SpatialPin[];
  overrides: Record<string, number | boolean | string | number[]>;
  measurement: SpatialMeasurementVector | null;
  xrayMode?: boolean;
  snapshotPath?: string | null;
  userPrompt?: string;
}

const CARDINAL_FACE_AXES: ReadonlyArray<{
  axis: 0 | 1 | 2;
  posSign: string;
  negSign: string;
  posName: string;
  negName: string;
}> = [
  { axis: 0, posSign: '+X', negSign: '-X', posName: 'right', negName: 'left' },
  { axis: 1, posSign: '+Y', negSign: '-Y', posName: 'back', negName: 'front' },
  { axis: 2, posSign: '+Z', negSign: '-Z', posName: 'top', negName: 'bottom' },
];

/**
 * Classifies a Z-up OpenSCAD outward surface normal into a cardinal face label
 * (e.g. "+Z top", "-Y front", "+X right") or an oblique composite label.
 */
export function classifyCardinalFace(normal: Vec3): string {
  const n = vec3Normalize(normal);
  const abs = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])];

  let maxIdx: 0 | 1 | 2 = 0;
  if (abs[1] > abs[maxIdx]) maxIdx = 1;
  if (abs[2] > abs[maxIdx]) maxIdx = 2;

  // Within ~23 deg of a cardinal axis -> crisp cardinal label
  if (abs[maxIdx] >= 0.92) {
    const info = CARDINAL_FACE_AXES[maxIdx];
    const positive = n[maxIdx] >= 0;
    return positive ? `${info.posSign} ${info.posName}` : `${info.negSign} ${info.negName}`;
  }

  const components = CARDINAL_FACE_AXES.map((info) => ({
    mag: Math.abs(n[info.axis]),
    sign: n[info.axis] >= 0 ? info.posSign : info.negSign,
    name: n[info.axis] >= 0 ? info.posName : info.negName,
  }))
    .filter((c) => c.mag >= 0.32)
    .sort((a, b) => b.mag - a.mag);

  if (components.length === 0) {
    return 'oblique';
  }
  if (components.length === 1) {
    return `${components[0].sign} ${components[0].name}`;
  }
  const signs = components.map((c) => c.sign).join('/');
  const names = components.map((c) => c.name).join('-');
  return `${signs} oblique (${names})`;
}

/**
 * Computes signed distances from a world-space point to each face of the model bounding box.
 */
export function computeBoundsOffsets(point: Vec3, bounds: BoundingBox): BoundsOffsets {
  return {
    fromMinX: point[0] - bounds.min[0],
    fromMaxX: bounds.max[0] - point[0],
    fromMinY: point[1] - bounds.min[1],
    fromMaxY: bounds.max[1] - point[1],
    fromMinZ: point[2] - bounds.min[2],
    fromMaxZ: bounds.max[2] - point[2],
  };
}

/**
 * Projects a 3D world-space point into 2D viewport CSS coordinates using a column-major
 * WebGL view-projection matrix.
 */
export function projectWorldToScreen(
  point: Vec3,
  viewProj: Float32Array,
  width: number,
  height: number
): PinProjection {
  const x = point[0];
  const y = point[1];
  const z = point[2];

  const cx = viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12];
  const cy = viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13];
  const cz = viewProj[2] * x + viewProj[6] * y + viewProj[10] * z + viewProj[14];
  const cw = viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15];

  if (!Number.isFinite(cw) || cw <= 1e-6) {
    return { x: -9999, y: -9999, ndcX: 0, ndcY: 0, ndcZ: 2, inView: false };
  }

  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  const inView =
    ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1 && ndcZ >= -1 && ndcZ <= 1;

  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    ndcX,
    ndcY,
    ndcZ,
    inView,
  };
}

/**
 * Fast back-face check: returns true when dot(normal, viewDir) < 0, meaning the surface
 * normal points away from the viewer.
 */
export function isPinBackFacing(
  normal: Vec3,
  cameraPos: Vec3,
  point: Vec3,
  projection: ProjectionMode = 'perspective',
  target?: Vec3
): boolean {
  const viewDir =
    projection === 'orthographic' && target
      ? vec3Normalize(vec3Sub(cameraPos, target))
      : vec3Normalize(vec3Sub(cameraPos, point));
  return vec3Dot(vec3Normalize(normal), viewDir) < 0;
}

/**
 * Full occlusion test combining fast back-face normal check with raycast visibility check
 * from the surface point toward the camera so pins behind front geometry are dimmed/excluded.
 */
export function isPinOccludedByMesh(
  point: Vec3,
  normal: Vec3,
  cameraPos: Vec3,
  positions: Float32Array,
  projection: ProjectionMode = 'perspective',
  target?: Vec3
): boolean {
  const unitNormal = vec3Normalize(normal);
  if (isPinBackFacing(unitNormal, cameraPos, point, projection, target)) {
    return true;
  }

  if (projection === 'orthographic' && target) {
    const dir = vec3Normalize(vec3Sub(cameraPos, target));
    const eps = 1e-3;
    const origin = vec3Add(point, vec3Scale(unitNormal, eps));
    const hit = raycastMesh({ origin, direction: dir }, positions);
    return hit !== null && hit.distance > eps;
  }

  const toCamera = vec3Sub(cameraPos, point);
  const distToCam = vec3Length(toCamera);
  if (distToCam < 1e-4) {
    return false;
  }
  const dir = vec3Scale(toCamera, 1 / distToCam);
  const eps = Math.max(1e-3, distToCam * 1e-4);
  const origin = vec3Add(point, vec3Scale(unitNormal, eps));
  const hit = raycastMesh({ origin, direction: dir }, positions);
  return hit !== null && hit.distance < distToCam - eps * 2;
}

/**
 * Summarizes the active Z-up orbit camera pose for agent context.
 */
export function describeCameraPose(
  cameraPos: Vec3,
  target: Vec3,
  projection: ProjectionMode
): CameraPoseSummary {
  const delta = vec3Sub(cameraPos, target);
  const distance = vec3Distance(cameraPos, target);
  const azimuthDeg = Math.round((Math.atan2(delta[1], delta[0]) * 180) / Math.PI);
  const horiz = Math.hypot(delta[0], delta[1]);
  const elevationDeg = Math.round((Math.atan2(delta[2], horiz) * 180) / Math.PI);
  const viewLabel = classifyCardinalFace(delta);

  return {
    position: [cameraPos[0], cameraPos[1], cameraPos[2]],
    target: [target[0], target[1], target[2]],
    distance,
    azimuthDeg,
    elevationDeg,
    projection,
    viewLabel,
  };
}

/**
 * Computes HiDPI-safe downscaled snapshot dimensions capping the longest side (and width)
 * to maxWidth (default 1280 px) while preserving aspect ratio.
 */
export function computeDownscaledDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth = SNAPSHOT_MAX_WIDTH
): { width: number; height: number; scale: number } {
  const safeW = Math.max(1, Math.round(srcWidth));
  const safeH = Math.max(1, Math.round(srcHeight));
  const safeMax = Math.max(1, Math.round(maxWidth));
  const longest = Math.max(safeW, safeH);
  if (longest <= safeMax) {
    return { width: safeW, height: safeH, scale: 1 };
  }
  const scale = safeMax / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
    scale,
  };
}

function formatVec3Mm(v: Vec3): string {
  return `[${v[0].toFixed(2)}, ${v[1].toFixed(2)}, ${v[2].toFixed(2)}]`;
}

function formatNormalVec3(n: Vec3): string {
  return `[${n[0].toFixed(3)}, ${n[1].toFixed(3)}, ${n[2].toFixed(3)}]`;
}

/**
 * Formats complete spatial model context (bounds, camera pose, active Customizer overrides,
 * full P1/P2/ΔXYZ measurement vector, numbered 3D pins, and saved annotated snapshot path)
 * for direct agent dispatch (ui/message) or chat context attachment (ui/update-model-context).
 */
export function formatSpatialPromptPayload(ctx: PinPromptContext): string {
  const lines: string[] = [`OpenSCAD Model: ${ctx.displayName} (${ctx.mode.toUpperCase()})`];

  if (ctx.bounds) {
    const [sx, sy, sz] = ctx.bounds.size;
    const [minX, minY, minZ] = ctx.bounds.min;
    const [maxX, maxY, maxZ] = ctx.bounds.max;
    lines.push(
      `Dimensions: ${sx.toFixed(2)} × ${sy.toFixed(2)} × ${sz.toFixed(2)} mm ` +
        `(X: [${minX.toFixed(2)}, ${maxX.toFixed(2)}], ` +
        `Y: [${minY.toFixed(2)}, ${maxY.toFixed(2)}], ` +
        `Z: [${minZ.toFixed(2)}, ${maxZ.toFixed(2)}]; ` +
        `${ctx.triangleCount.toLocaleString()} triangles)`
    );
  }

  if (ctx.cameraPose) {
    const c = ctx.cameraPose;
    lines.push(
      `Camera: ${c.viewLabel}, ${c.projection}, pos=${formatVec3Mm(c.position)} mm, ` +
        `target=${formatVec3Mm(c.target)} mm (az=${c.azimuthDeg}°, el=${c.elevationDeg}°, dist=${c.distance.toFixed(1)} mm)`
    );
  }

  if (ctx.xrayMode) {
    lines.push('Render mode: X-Ray');
  }

  const overrideEntries = Object.entries(ctx.overrides);
  if (overrideEntries.length > 0) {
    lines.push(
      `Active Customizer overrides: ${overrideEntries
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ')}`
    );
  }

  if (ctx.measurement?.p1 && ctx.measurement?.p2 && ctx.measurement.distance !== null) {
    const p1 = ctx.measurement.p1;
    const p2 = ctx.measurement.p2;
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const dz = p2[2] - p1[2];
    lines.push(
      `Measurement: P1=${formatVec3Mm(p1)} mm → P2=${formatVec3Mm(p2)} mm | ` +
        `distance=${ctx.measurement.distance.toFixed(2)} mm | ` +
        `ΔXYZ=(${dx >= 0 ? '+' : ''}${dx.toFixed(2)}, ${dy >= 0 ? '+' : ''}${dy.toFixed(2)}, ${dz >= 0 ? '+' : ''}${dz.toFixed(2)}) mm ` +
        `(|ΔX|=${Math.abs(dx).toFixed(2)}, |ΔY|=${Math.abs(dy).toFixed(2)}, |ΔZ|=${Math.abs(dz).toFixed(2)} mm)`
    );
  } else if (ctx.measurement?.p1) {
    lines.push(`Measurement P1: ${formatVec3Mm(ctx.measurement.p1)} mm`);
  }

  if (ctx.pins.length > 0) {
    lines.push(`Spatial Pins (${ctx.pins.length}):`);
    for (const pin of ctx.pins) {
      const priorTag = pin.priorTurn ? ' [prior turn]' : '';
      let line =
        `- Pin #${pin.number}${priorTag}: pos=${formatVec3Mm(pin.point)} mm | ` +
        `normal=${formatNormalVec3(pin.normal)} (${pin.faceLabel})`;
      if (pin.boundsOffsets) {
        const o = pin.boundsOffsets;
        line +=
          ` | bounds offset: minX+${o.fromMinX.toFixed(2)}/maxX-${o.fromMaxX.toFixed(2)}, ` +
          `minY+${o.fromMinY.toFixed(2)}/maxY-${o.fromMaxY.toFixed(2)}, ` +
          `minZ+${o.fromMinZ.toFixed(2)}/maxZ-${o.fromMaxZ.toFixed(2)} mm`;
      }
      const trimmedNote = pin.note.trim();
      if (trimmedNote) {
        line += ` | note: ${JSON.stringify(trimmedNote)}`;
      }
      lines.push(line);
    }
  }

  if (ctx.snapshotPath) {
    lines.push(`Annotated Snapshot: ${ctx.snapshotPath}`);
  }

  if (ctx.userPrompt && ctx.userPrompt.trim()) {
    lines.push('');
    lines.push(ctx.userPrompt.trim());
  }

  return lines.join('\n');
}

export interface CalloutLeaderGeometry {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  visible: boolean;
}

export interface UserVisiblePinMessageContext {
  displayName: string;
  pins: SpatialPin[];
  measurement?: SpatialMeasurementVector | null;
  snapshotPath?: string | null;
  includeSnapshotPathFallback?: boolean;
}

const IDLE_PIN_TAG_ANGLES: ReadonlyArray<number> = [
  (-135 * Math.PI) / 180,
  (-45 * Math.PI) / 180,
  (135 * Math.PI) / 180,
  (45 * Math.PI) / 180,
  (-160 * Math.PI) / 180,
  (-20 * Math.PI) / 180,
  (160 * Math.PI) / 180,
  (20 * Math.PI) / 180,
];

/**
 * Computes an edge-safe offset position for an idle pin's `#N` badge connected by a short
 * dotted leader stem from the exact surface target ring, keeping the clicked feature unobstructed.
 */
export function computeIdlePinTagOffset(
  pinIndex: number,
  pinX: number,
  pinY: number,
  viewportWidth: number,
  viewportHeight: number,
  stemLength = 26,
  margin = 14
): { x: number; y: number } {
  const angle = IDLE_PIN_TAG_ANGLES[Math.abs(pinIndex) % IDLE_PIN_TAG_ANGLES.length];
  let dx = Math.cos(angle) * stemLength;
  let dy = Math.sin(angle) * stemLength;

  if (pinX + dx < margin || pinX + dx > viewportWidth - margin) {
    dx = -dx;
  }
  if (pinY + dy < margin || pinY + dy > viewportHeight - margin) {
    dy = -dy;
  }

  return {
    x: Math.max(margin, Math.min(Math.max(margin, viewportWidth - margin), pinX + dx)),
    y: Math.max(margin, Math.min(Math.max(margin, viewportHeight - margin), pinY + dy)),
  };
}

/**
 * Computes the straight dotted leader segment from the outer perimeter of the surface target
 * ring at (pinX, pinY) to the cleanest anchor edge on the floating callout card.
 */
export function computeCalloutLeaderGeometry(
  pinX: number,
  pinY: number,
  ringRadius: number,
  cardRect: { left: number; top: number; width: number; height: number }
): CalloutLeaderGeometry {
  const right = cardRect.left + cardRect.width;
  const bottom = cardRect.top + cardRect.height;
  const headerAnchorY = cardRect.top + Math.min(22, Math.max(12, cardRect.height * 0.2));

  let endX: number;
  let endY: number;

  if (pinX < cardRect.left) {
    endX = cardRect.left;
    endY = headerAnchorY;
  } else if (pinX > right) {
    endX = right;
    endY = headerAnchorY;
  } else if (pinY < cardRect.top) {
    endX = Math.max(cardRect.left + 16, Math.min(right - 16, pinX));
    endY = cardRect.top;
  } else {
    endX = Math.max(cardRect.left + 16, Math.min(right - 16, pinX));
    endY = bottom;
  }

  const dx = endX - pinX;
  const dy = endY - pinY;
  const dist = Math.hypot(dx, dy);
  if (dist <= ringRadius + 4) {
    return { startX: pinX, startY: pinY, endX, endY, visible: false };
  }

  return {
    startX: pinX + (dx / dist) * ringRadius,
    startY: pinY + (dy / dist) * ringRadius,
    endX,
    endY,
    visible: true,
  };
}

/**
 * Formats the concise, user-facing Antigravity chat message body containing ONLY the
 * pin annotations (no raw coordinate/camera telemetry, which is injected silently via
 * ui/update-model-context).
 */
export function formatUserVisiblePinMessage(ctx: UserVisiblePinMessageContext): string {
  const lines: string[] = [];

  if (ctx.pins.length > 0) {
    for (const pin of ctx.pins) {
      const note = pin.note.trim();
      lines.push(note ? `#${pin.number}: ${note}` : `#${pin.number} (${pin.faceLabel})`);
    }
  } else if (ctx.measurement?.p1 && ctx.measurement?.p2 && ctx.measurement.distance !== null) {
    lines.push(`${ctx.displayName} — Measured ${ctx.measurement.distance.toFixed(2)} mm`);
  } else {
    lines.push(ctx.displayName);
  }

  if (ctx.includeSnapshotPathFallback && ctx.snapshotPath) {
    lines.push(`Snapshot: ${ctx.snapshotPath}`);
  }

  return lines.join('\n');
}

