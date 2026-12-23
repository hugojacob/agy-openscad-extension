// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { BoundingBox, CameraPreset, ProjectionMode } from './protocol.ts';

export type Vec3 = [number, number, number];

function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vec3Scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function vec3Length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function vec3Distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function vec3Normalize(a: Vec3): Vec3 {
  const len = vec3Length(a);
  if (len < 1e-12) {
    return [0, 0, 1];
  }
  return [a[0] / len, a[1] / len, a[2] / len];
}

/** Column-major 4x4 matrix operations matching WebGL / GLSL conventions. */
export function mat4Identity(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

export function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

export function mat4Perspective(
  fovYRad: number,
  aspect: number,
  near: number,
  far: number
): Float32Array {
  const f = 1.0 / Math.tan(fovYRad * 0.5);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 1e-4);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

export function mat4Orthographic(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number
): Float32Array {
  const lr = 1 / (left - right);
  const bt = 1 / (bottom - top);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = -2 * lr;
  out[5] = -2 * bt;
  out[10] = 2 * nf;
  out[12] = (left + right) * lr;
  out[13] = (top + bottom) * bt;
  out[14] = (far + near) * nf;
  out[15] = 1;
  return out;
}

export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Float32Array {
  const zAxis = vec3Normalize(vec3Sub(eye, target));
  let xAxis = vec3Cross(up, zAxis);
  if (vec3Length(xAxis) < 1e-6) {
    // Fallback when looking straight down/up along Z axis
    xAxis = vec3Cross([0, 1, 0], zAxis);
  }
  xAxis = vec3Normalize(xAxis);
  const yAxis = vec3Cross(zAxis, xAxis);

  const out = new Float32Array(16);
  out[0] = xAxis[0];
  out[1] = yAxis[0];
  out[2] = zAxis[0];
  out[3] = 0;

  out[4] = xAxis[1];
  out[5] = yAxis[1];
  out[6] = zAxis[1];
  out[7] = 0;

  out[8] = xAxis[2];
  out[9] = yAxis[2];
  out[10] = zAxis[2];
  out[11] = 0;

  out[12] = -vec3Dot(xAxis, eye);
  out[13] = -vec3Dot(yAxis, eye);
  out[14] = -vec3Dot(zAxis, eye);
  out[15] = 1;
  return out;
}

export function mat4Invert(m: Float32Array): Float32Array | null {
  const inv = new Float32Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) {
    return null;
  }
  const invDet = 1 / det;

  inv[0] = (a11 * b11 - a12 * b10 + a13 * b09) * invDet;
  inv[1] = (a02 * b10 - a01 * b11 - a03 * b09) * invDet;
  inv[2] = (a31 * b05 - a32 * b04 + a33 * b03) * invDet;
  inv[3] = (a22 * b04 - a21 * b05 - a23 * b03) * invDet;
  inv[4] = (a12 * b08 - a10 * b11 - a13 * b07) * invDet;
  inv[5] = (a00 * b11 - a02 * b08 + a03 * b07) * invDet;
  inv[6] = (a32 * b02 - a30 * b05 - a33 * b01) * invDet;
  inv[7] = (a20 * b05 - a22 * b02 + a23 * b01) * invDet;
  inv[8] = (a10 * b10 - a11 * b08 + a13 * b06) * invDet;
  inv[9] = (a01 * b08 - a00 * b10 - a03 * b06) * invDet;
  inv[10] = (a30 * b04 - a31 * b02 + a33 * b00) * invDet;
  inv[11] = (a21 * b02 - a20 * b04 - a23 * b00) * invDet;
  inv[12] = (a11 * b07 - a10 * b09 - a12 * b06) * invDet;
  inv[13] = (a00 * b09 - a01 * b07 + a02 * b06) * invDet;
  inv[14] = (a31 * b01 - a30 * b03 - a32 * b00) * invDet;
  inv[15] = (a20 * b03 - a21 * b01 + a22 * b00) * invDet;

  return inv;
}

export function mat4TransformPoint(m: Float32Array, p: Vec3): Vec3 {
  const x = p[0], y = p[1], z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const invW = Math.abs(w) > 1e-12 ? 1 / w : 1;
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) * invW,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) * invW,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) * invW,
  ];
}

export interface Ray {
  origin: Vec3;
  direction: Vec3;
}

/**
 * Z-up CAD Orbit Camera matching OpenSCAD's native coordinate system.
 * - azimuth (theta): rotation around Z axis (radians)
 * - elevation (phi): angle from +Z pole (radians, clamped to [0.001, PI - 0.001])
 */
export class OrbitCamera {
  target: Vec3 = [0, 0, 0];
  distance = 80;
  modelRadius = 50;
  theta = -Math.PI * 0.25; // -45 deg (matches setPreset('iso'))
  phi = Math.PI * 0.32;    // ~58 deg from +Z
  fovYRad = (40 * Math.PI) / 180;
  projection: ProjectionMode = 'perspective';

  getPosition(): Vec3 {
    const sinPhi = Math.sin(this.phi);
    return [
      this.target[0] + this.distance * sinPhi * Math.cos(this.theta),
      this.target[1] + this.distance * sinPhi * Math.sin(this.theta),
      this.target[2] + this.distance * Math.cos(this.phi),
    ];
  }

  orbit(deltaXRad: number, deltaYRad: number): void {
    this.theta -= deltaXRad;
    this.phi = Math.max(0.005, Math.min(Math.PI - 0.005, this.phi - deltaYRad));
  }

  pan(deltaRight: number, deltaUp: number): void {
    const eye = this.getPosition();
    const forward = vec3Normalize(vec3Sub(this.target, eye));
    let right = vec3Cross(forward, [0, 0, 1]);
    if (vec3Length(right) < 1e-6) {
      right = [1, 0, 0];
    } else {
      right = vec3Normalize(right);
    }
    const up = vec3Cross(right, forward);
    this.target = vec3Add(
      this.target,
      vec3Add(vec3Scale(right, -deltaRight), vec3Scale(up, deltaUp))
    );
  }

  zoom(factor: number): void {
    this.distance = Math.max(0.5, Math.min(50000, this.distance * factor));
  }

  setPreset(preset: CameraPreset): void {
    switch (preset) {
      case 'iso':
        this.theta = -Math.PI * 0.25;
        this.phi = Math.PI * 0.32;
        break;
      case 'top':
        this.theta = -Math.PI * 0.5;
        this.phi = 0.005;
        break;
      case 'bottom':
        this.theta = -Math.PI * 0.5;
        this.phi = Math.PI - 0.005;
        break;
      case 'front':
        this.theta = -Math.PI * 0.5;
        this.phi = Math.PI * 0.5;
        break;
      case 'back':
        this.theta = Math.PI * 0.5;
        this.phi = Math.PI * 0.5;
        break;
      case 'right':
        this.theta = 0;
        this.phi = Math.PI * 0.5;
        break;
      case 'left':
        this.theta = Math.PI;
        this.phi = Math.PI * 0.5;
        break;
    }
  }

  fitToBounds(bounds: BoundingBox, aspect = 1): void {
    this.target = [bounds.center[0], bounds.center[1], bounds.center[2]];
    const radius = Math.max(bounds.radius, 1);
    this.modelRadius = radius;
    const safeAspect = Math.max(0.1, aspect);
    const halfFovY = this.fovYRad * 0.5;
    const halfFovX = Math.atan(Math.tan(halfFovY) * safeAspect);
    const limitingHalfFov = Math.min(halfFovY, halfFovX);
    this.distance = (radius / Math.sin(limitingHalfFov)) * 1.35;
  }

  /**
   * Keeps the user's orbit orientation (`theta`, `phi`), `fovYRad`, and `projection`
   * completely intact across model updates, reframing `target` and `distance` only when
   * `prevBounds` is absent/degenerate, or when `nextBounds` scales past `scaleThreshold`
   * (or below `1 / scaleThreshold`) or shifts its centroid by more than
   * `scaleThreshold * prevBounds.radius`.
   *
   * Always updates `modelRadius` (clamped to >= 1) when `nextBounds` is valid.
   * Returns `true` if `target`/`distance` were reframed, `false` otherwise.
   */
  reframePreservingOrientation(
    prevBounds: BoundingBox | null,
    nextBounds: BoundingBox,
    scaleThreshold = 2.5,
    aspect = 1
  ): boolean {
    if (
      !nextBounds ||
      !isFiniteVec3(nextBounds.center) ||
      !Number.isFinite(nextBounds.radius)
    ) {
      return false;
    }

    const nextRadius = Math.max(nextBounds.radius, 0);
    const safeModelRadius = Math.max(nextRadius, 1);

    // Degenerate/zero-radius nextBounds: update modelRadius without zooming into an empty point
    if (nextRadius <= 1e-6) {
      this.modelRadius = safeModelRadius;
      return false;
    }

    const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    const threshold =
      Number.isFinite(scaleThreshold) && scaleThreshold > 1 ? scaleThreshold : 2.5;

    if (
      !prevBounds ||
      !isFiniteVec3(prevBounds.center) ||
      !Number.isFinite(prevBounds.radius) ||
      prevBounds.radius <= 1e-6
    ) {
      this.fitToBounds(nextBounds, safeAspect);
      return true;
    }

    const prevRadius = prevBounds.radius;
    const scaleRatio = nextRadius / prevRadius;
    const inverseScaleRatio = prevRadius / nextRadius;
    const centroidShift = vec3Distance(prevBounds.center, nextBounds.center);

    if (
      scaleRatio > threshold ||
      inverseScaleRatio > threshold ||
      centroidShift > threshold * prevRadius
    ) {
      this.fitToBounds(nextBounds, safeAspect);
      return true;
    }

    this.modelRadius = safeModelRadius;
    return false;
  }

  getViewMatrix(): Float32Array {
    return mat4LookAt(this.getPosition(), this.target, [0, 0, 1]);
  }

  getProjectionMatrix(aspect: number): Float32Array {
    const near = Math.max(0.05, this.distance * 0.002);
    const far = Math.max(1000, this.distance * 25, this.modelRadius * 10);
    if (this.projection === 'orthographic') {
      const halfH = this.distance * Math.tan(this.fovYRad * 0.5);
      const halfW = halfH * Math.max(aspect, 1e-4);
      return mat4Orthographic(-halfW, halfW, -halfH, halfH, -far, far);
    }
    return mat4Perspective(this.fovYRad, aspect, near, far);
  }

  /**
   * Unprojects normalized device coordinates (ndcX in [-1, 1], ndcY in [-1, 1])
   * into a world-space picking ray for measurement raycasting.
   */
  screenToRay(ndcX: number, ndcY: number, aspect: number): Ray | null {
    const vp = mat4Multiply(this.getProjectionMatrix(aspect), this.getViewMatrix());
    const invVp = mat4Invert(vp);
    if (!invVp) {
      return null;
    }
    const nearPoint = mat4TransformPoint(invVp, [ndcX, ndcY, -1]);
    const farPoint = mat4TransformPoint(invVp, [ndcX, ndcY, 1]);
    const dir = vec3Normalize(vec3Sub(farPoint, nearPoint));
    return { origin: nearPoint, direction: dir };
  }
}

export interface RaycastHit {
  point: Vec3;
  distance: number;
  triangleIndex: number;
  /** Unflipped outward CCW triangle vertices [v0, v1, v2] */
  triVertices?: [Vec3, Vec3, Vec3];
  /** Unflipped outward geometric normal normalize((v1 - v0) x (v2 - v0)) */
  geometricNormal?: Vec3;
  /** True when the picking ray approaches the front (outward) side of the triangle */
  isFrontFace?: boolean;
}

/**
 * Möller–Trumbore ray-triangle intersection across a flat triangle position buffer.
 * Returns the closest hit point on the mesh, or null if missed.
 */
export function raycastMesh(ray: Ray, positions: Float32Array): RaycastHit | null {
  const EPS = 1e-7;
  let closestT = Infinity;
  let hitTri = -1;

  const ox = ray.origin[0], oy = ray.origin[1], oz = ray.origin[2];
  const dx = ray.direction[0], dy = ray.direction[1], dz = ray.direction[2];

  const triCount = Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t++) {
    const base = t * 9;
    const v0x = positions[base], v0y = positions[base + 1], v0z = positions[base + 2];
    const e1x = positions[base + 3] - v0x;
    const e1y = positions[base + 4] - v0y;
    const e1z = positions[base + 5] - v0z;
    const e2x = positions[base + 6] - v0x;
    const e2y = positions[base + 7] - v0y;
    const e2z = positions[base + 8] - v0z;

    // h = dir x e2
    const hx = dy * e2z - dz * e2y;
    const hy = dz * e2x - dx * e2z;
    const hz = dx * e2y - dy * e2x;

    const a = e1x * hx + e1y * hy + e1z * hz;
    if (a > -EPS && a < EPS) {
      continue;
    }

    const f = 1.0 / a;
    const sx = ox - v0x;
    const sy = oy - v0y;
    const sz = oz - v0z;
    const u = f * (sx * hx + sy * hy + sz * hz);
    if (u < 0.0 || u > 1.0) {
      continue;
    }

    // q = s x e1
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = f * (dx * qx + dy * qy + dz * qz);
    if (v < 0.0 || u + v > 1.0) {
      continue;
    }

    const dist = f * (e2x * qx + e2y * qy + e2z * qz);
    if (dist > EPS && dist < closestT) {
      closestT = dist;
      hitTri = t;
    }
  }

  if (hitTri < 0) {
    return null;
  }

  const b = hitTri * 9;
  const v0: Vec3 = [positions[b], positions[b + 1], positions[b + 2]];
  const v1: Vec3 = [positions[b + 3], positions[b + 4], positions[b + 5]];
  const v2: Vec3 = [positions[b + 6], positions[b + 7], positions[b + 8]];
  const e1 = vec3Sub(v1, v0);
  const e2 = vec3Sub(v2, v0);
  const rawN = vec3Cross(e1, e2);
  const nLen = vec3Length(rawN);
  const geometricNormal: Vec3 = nLen > 1e-12 ? [rawN[0] / nLen, rawN[1] / nLen, rawN[2] / nLen] : [0, 0, 1];
  const isFrontFace = vec3Dot(ray.direction, geometricNormal) < 0;

  return {
    point: [ox + dx * closestT, oy + dy * closestT, oz + dz * closestT],
    distance: closestT,
    triangleIndex: hitTri,
    triVertices: [v0, v1, v2],
    geometricNormal,
    isFrontFace,
  };
}
