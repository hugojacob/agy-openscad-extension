// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  computeCombinedBounds,
  DIFF_CURRENT_COLOR,
  DIFF_HEAD_COLOR,
  tintMesh,
} from '../shared/geometryDiff.ts';
import {
  mat4Multiply,
  OrbitCamera,
  raycastMesh,
  vec3Distance,
  vec3Dot,
  vec3Normalize,
  vec3Sub,
  type Vec3,
} from '../shared/math3d.ts';
import type { ParsedMesh } from '../shared/offParser.ts';
import type {
  BoundingBox,
  CameraPreset,
  DiffDisplayMode,
  ProjectionMode,
} from '../shared/protocol.ts';
import {
  computeDownscaledDimensions,
  computeIdlePinTagOffset,
  describeCameraPose,
  isPinBackFacing,
  isPinOccludedByMesh,
  SNAPSHOT_MAX_WIDTH,
  type CameraPoseSummary,
  type VisiblePinCallout,
} from '../shared/spatialPins.ts';
import { computeThemeEdgeColor, computeXRayPalette } from '../shared/viewerTheme.ts';

export interface MeasurementState {
  p1: Vec3 | null;
  p2: Vec3 | null;
  distance: number | null;
}

export interface SurfacePickResult {
  point: Vec3;
  normal: Vec3;
  triangleIndex: number;
}

interface VaoResource {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  vertexCount: number;
}

interface MeshUniformLocations {
  uViewProj: WebGLUniformLocation | null;
  uCameraPos: WebGLUniformLocation | null;
  uViewDir: WebGLUniformLocation | null;
  uIsOrtho: WebGLUniformLocation | null;
  uXRayMode: WebGLUniformLocation | null;
  uPassMode: WebGLUniformLocation | null;
  uOverhangMode: WebGLUniformLocation | null;
  uXRayRimColor: WebGLUniformLocation | null;
  uXRayAlpha: WebGLUniformLocation | null;
}

interface LineUniformLocations {
  uViewProj: WebGLUniformLocation | null;
  uPointSize: WebGLUniformLocation | null;
  uColorOverride: WebGLUniformLocation | null;
}

const MESH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 aColor;

uniform mat4 uViewProj;
out vec3 vNormal;
out vec3 vWorldPos;
out vec4 vColor;

void main() {
  vWorldPos = aPosition;
  vNormal = aNormal;
  vColor = aColor;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

const MESH_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorldPos;
in vec4 vColor;

uniform vec3 uCameraPos;
uniform vec3 uViewDir;
uniform int uIsOrtho;
uniform int uXRayMode;
uniform int uPassMode;
uniform int uOverhangMode;
uniform vec3 uXRayRimColor;
uniform float uXRayAlpha;
out vec4 fragColor;

void main() {
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) {
    N = -N;
  }

  // Stage 5: Ortho-exact view vector (target-to-eye unit vector matching perspective V)
  vec3 toCam = uCameraPos - vWorldPos;
  float toCamLen = length(toCam);
  vec3 perspV = (toCamLen > 1e-6) ? (toCam / toCamLen) : uViewDir;
  vec3 V = (uIsOrtho != 0) ? uViewDir : perspV;

  // 3-point CAD studio lighting (Z-up)
  vec3 keyDir = normalize(vec3(0.6, -0.7, 0.9));
  vec3 fillDir = normalize(vec3(-0.8, 0.5, 0.4));
  vec3 rimDir = normalize(vec3(0.1, 0.8, -0.5));

  float keyDiff = max(dot(N, keyDir), 0.0);
  float fillDiff = max(dot(N, fillDir), 0.0);
  float rimDiff = max(dot(N, rimDir), 0.0);

  // Subtle Blinn-Phong specular highlight (guarded against half-vector singularity)
  vec3 halfVec = keyDir + V;
  float halfLen = length(halfVec);
  vec3 H = (halfLen > 1e-6) ? (halfVec / halfLen) : N;
  float spec = pow(max(dot(N, H), 0.0), 40.0) * 0.18;

  vec3 lit = vColor.rgb * (0.28 + 0.62 * keyDiff + 0.24 * fillDiff + 0.14 * rimDiff) + vec3(spec);
  float baseAlpha = vColor.a;

  // Stage 6: Clamped Fresnel X-Ray mode (auto-muted in Diff Overlay or Overhang heatmap)
  if (uXRayMode != 0 && uPassMode == 0 && uOverhangMode == 0) {
    float fresnel = pow(clamp(1.0 - abs(dot(N, V)), 0.0, 1.0), 2.2);
    lit = mix(lit * 0.55, uXRayRimColor, fresnel * 0.85);
    baseAlpha = clamp(uXRayAlpha + fresnel * 0.55, 0.14, 0.88);
  }

  fragColor = vec4(lit, baseAlpha);
}
`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec4 aColor;

uniform mat4 uViewProj;
uniform float uPointSize;
out vec4 vColor;

void main() {
  vColor = aColor;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
  gl_PointSize = uPointSize;
}
`;

const LINE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
uniform vec4 uColorOverride;
out vec4 fragColor;

void main() {
  fragColor = (uColorOverride.a > 0.0) ? uColorOverride : vColor;
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('Failed to create WebGL shader');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'Unknown shader error';
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    throw new Error('Failed to create WebGL program');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) ?? 'Unknown link error';
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${info}`);
  }
  return prog;
}

function parseCssColorToRgb(cssColor: string): [number, number, number] {
  const trimmed = cssColor.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16) / 255,
        parseInt(hex[1] + hex[1], 16) / 255,
        parseInt(hex[2] + hex[2], 16) / 255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
  }
  const rgbMatch = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    return [
      parseInt(rgbMatch[1], 10) / 255,
      parseInt(rgbMatch[2], 10) / 255,
      parseInt(rgbMatch[3], 10) / 255,
    ];
  }
  return [0.118, 0.118, 0.118]; // VS Code dark default #1e1e1e
}

export class Renderer3D {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly camera = new OrbitCamera();

  private readonly meshProgram: WebGLProgram;
  private readonly lineProgram: WebGLProgram;
  private readonly meshUniforms: MeshUniformLocations;
  private readonly lineUniforms: LineUniformLocations;

  private opaqueMeshRes: VaoResource | null = null;
  private translucentMeshRes: VaoResource | null = null;
  private edgeRes: VaoResource | null = null;
  private diffOverlayCurrentRes: VaoResource | null = null;
  private diffOverlayHeadRes: VaoResource | null = null;
  private gridRes: VaoResource | null = null;
  private axesRes: VaoResource | null = null;
  private measureLineRes: VaoResource | null = null;
  private measurePointRes: VaoResource | null = null;

  private currentMesh: ParsedMesh | null = null;
  private diffCurrentMesh: ParsedMesh | null = null;
  private diffHeadMesh: ParsedMesh | null = null;
  private diffCombinedBounds: BoundingBox | null = null;
  private diffDisplayMode: DiffDisplayMode = 'overlay';
  private showGrid = true;
  private showAxes = true;
  private showWireframe = false;
  private xrayMode = false;
  private measureMode = false;
  private pinMode = false;
  private measurement: MeasurementState = { p1: null, p2: null, distance: null };
  private onMeasurementChange?: (state: MeasurementState) => void;
  private onSurfacePick?: (hit: SurfacePickResult) => void;
  private onCameraChange?: () => void;

  // Pointer interaction state
  private isDragging = false;
  private dragButton = 0;
  private dragMoved = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private bgColor: [number, number, number] = [0.118, 0.118, 0.118];
  private edgeColor: [number, number, number, number] = computeThemeEdgeColor(false);
  private xrayRimColor: [number, number, number] = computeXRayPalette(false).rimColor;
  private xrayAlpha = computeXRayPalette(false).baseAlpha;
  private isLightTheme = false;

  constructor(
    canvas: HTMLCanvasElement,
    onMeasurementChange?: (state: MeasurementState) => void
  ) {
    this.canvas = canvas;
    this.onMeasurementChange = onMeasurementChange;

    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser/webview.');
    }
    this.gl = gl;

    this.meshProgram = linkProgram(gl, MESH_VS, MESH_FS);
    this.lineProgram = linkProgram(gl, LINE_VS, LINE_FS);

    // Cache all uniform locations once at link time (zero per-frame lookups)
    this.meshUniforms = {
      uViewProj: gl.getUniformLocation(this.meshProgram, 'uViewProj'),
      uCameraPos: gl.getUniformLocation(this.meshProgram, 'uCameraPos'),
      uViewDir: gl.getUniformLocation(this.meshProgram, 'uViewDir'),
      uIsOrtho: gl.getUniformLocation(this.meshProgram, 'uIsOrtho'),
      uXRayMode: gl.getUniformLocation(this.meshProgram, 'uXRayMode'),
      uPassMode: gl.getUniformLocation(this.meshProgram, 'uPassMode'),
      uOverhangMode: gl.getUniformLocation(this.meshProgram, 'uOverhangMode'),
      uXRayRimColor: gl.getUniformLocation(this.meshProgram, 'uXRayRimColor'),
      uXRayAlpha: gl.getUniformLocation(this.meshProgram, 'uXRayAlpha'),
    };
    this.lineUniforms = {
      uViewProj: gl.getUniformLocation(this.lineProgram, 'uViewProj'),
      uPointSize: gl.getUniformLocation(this.lineProgram, 'uPointSize'),
      uColorOverride: gl.getUniformLocation(this.lineProgram, 'uColorOverride'),
    };

    this.refreshThemeColors();
    this.rebuildGridAndAxes(100);
    this.bindInputEvents();
    this.resize();
    this.render();
  }

  private getAspect(): number {
    return this.canvas.width / Math.max(1, this.canvas.height);
  }

  private getActiveBounds(): BoundingBox | null {
    return this.diffCombinedBounds ?? this.currentMesh?.bounds ?? null;
  }

  private getActivePickMesh(): ParsedMesh | null {
    if (this.isDiffMode()) {
      return this.diffDisplayMode === 'head' ? this.diffHeadMesh : this.diffCurrentMesh;
    }
    return this.currentMesh;
  }

  public refreshThemeColors(): void {
    const computed = getComputedStyle(document.body);
    const bgStr =
      (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)'
        ? computed.backgroundColor
        : computed.getPropertyValue('--vscode-editor-background')) || '#1e1e1e';
    this.bgColor = parseCssColorToRgb(bgStr);
    const luminance = 0.2126 * this.bgColor[0] + 0.7152 * this.bgColor[1] + 0.0722 * this.bgColor[2];
    this.isLightTheme = luminance > 0.5;
    // Zero-allocation theme swap for wireframe edges and X-Ray rim palette
    this.edgeColor = computeThemeEdgeColor(this.isLightTheme);
    const xrayPalette = computeXRayPalette(this.isLightTheme);
    this.xrayRimColor = xrayPalette.rimColor;
    this.xrayAlpha = xrayPalette.baseAlpha;
    const bounds = this.getActiveBounds();
    this.rebuildGridAndAxes(bounds ? Math.max(50, bounds.radius * 3) : 100);
    this.render();
  }

  public isDiffMode(): boolean {
    return this.diffCurrentMesh !== null && this.diffHeadMesh !== null;
  }

  public setMesh(mesh: ParsedMesh, preserveCamera: boolean): void {
    this.releaseDiffBuffers();
    this.diffCurrentMesh = null;
    this.diffHeadMesh = null;
    this.diffCombinedBounds = null;
    this.currentMesh = mesh;
    this.uploadMeshBuffers(mesh);
    this.rebuildGridAndAxes(Math.max(50, mesh.bounds.radius * 3));
    if (!preserveCamera) {
      this.camera.setPreset('iso');
      this.camera.fitToBounds(mesh.bounds, this.getAspect());
    } else {
      this.camera.modelRadius = Math.max(mesh.bounds.radius, 1);
    }
    this.clearMeasurement();
    this.render();
  }

  public setDiffMeshes(
    currentMesh: ParsedMesh,
    headMesh: ParsedMesh,
    preserveCamera = false,
    mode: DiffDisplayMode = 'overlay'
  ): void {
    this.diffCurrentMesh = currentMesh;
    this.diffHeadMesh = headMesh;
    this.diffCombinedBounds = computeCombinedBounds(currentMesh.bounds, headMesh.bounds);
    this.diffDisplayMode = mode;
    this.applyDiffDisplayModeBuffers();
    this.rebuildGridAndAxes(Math.max(50, this.diffCombinedBounds.radius * 3));
    if (!preserveCamera) {
      this.camera.setPreset('iso');
      this.camera.fitToBounds(this.diffCombinedBounds, this.getAspect());
    } else {
      this.camera.modelRadius = Math.max(this.diffCombinedBounds.radius, 1);
    }
    this.clearMeasurement();
    this.render();
  }

  public setDiffDisplayMode(mode: DiffDisplayMode): void {
    if (!this.isDiffMode()) {
      return;
    }
    this.diffDisplayMode = mode;
    this.applyDiffDisplayModeBuffers();
    this.render();
  }

  public clearDiffMode(): void {
    const fallback = this.diffCurrentMesh ?? this.currentMesh;
    this.releaseDiffBuffers();
    this.diffCurrentMesh = null;
    this.diffHeadMesh = null;
    this.diffCombinedBounds = null;
    if (fallback) {
      this.currentMesh = fallback;
      this.uploadMeshBuffers(fallback);
      this.rebuildGridAndAxes(Math.max(50, fallback.bounds.radius * 3));
      this.render();
    }
  }

  private releaseDiffBuffers(): void {
    this.diffOverlayCurrentRes = this.deleteVaoResource(this.diffOverlayCurrentRes);
    this.diffOverlayHeadRes = this.deleteVaoResource(this.diffOverlayHeadRes);
  }

  private applyDiffDisplayModeBuffers(): void {
    if (!this.diffCurrentMesh || !this.diffHeadMesh) {
      return;
    }
    this.releaseDiffBuffers();
    if (this.diffDisplayMode === 'current') {
      this.currentMesh = this.diffCurrentMesh;
      this.uploadMeshBuffers(this.diffCurrentMesh);
    } else if (this.diffDisplayMode === 'head') {
      this.currentMesh = this.diffHeadMesh;
      this.uploadMeshBuffers(this.diffHeadMesh);
    } else {
      // Overlay mode: green-tinted Working/Current mesh + translucent red-tinted HEAD mesh
      this.opaqueMeshRes = this.deleteVaoResource(this.opaqueMeshRes);
      this.translucentMeshRes = this.deleteVaoResource(this.translucentMeshRes);
      this.edgeRes = this.deleteVaoResource(this.edgeRes);
      this.currentMesh = this.diffCurrentMesh;

      const tintedCurrent = tintMesh(this.diffCurrentMesh, DIFF_CURRENT_COLOR);
      const tintedHead = tintMesh(this.diffHeadMesh, DIFF_HEAD_COLOR);
      if (tintedCurrent.positions.length > 0) {
        this.diffOverlayCurrentRes = this.createMeshVao(
          tintedCurrent.positions,
          tintedCurrent.normals,
          tintedCurrent.colors
        );
      }
      if (tintedHead.positions.length > 0) {
        this.diffOverlayHeadRes = this.createMeshVao(
          tintedHead.positions,
          tintedHead.normals,
          tintedHead.colors
        );
      }
      const edgeVertCount = this.diffCurrentMesh.edgePositions.length / 3;
      if (edgeVertCount > 0) {
        const edgeColors = new Float32Array(edgeVertCount * 4);
        for (let i = 0; i < edgeVertCount; i++) {
          edgeColors[i * 4] = 0.08;
          edgeColors[i * 4 + 1] = 0.08;
          edgeColors[i * 4 + 2] = 0.1;
          edgeColors[i * 4 + 3] = 0.55;
        }
        this.edgeRes = this.createColoredLineVao(this.diffCurrentMesh.edgePositions, edgeColors);
      }
    }
  }

  public setCameraPreset(preset: CameraPreset): void {
    this.camera.setPreset(preset);
    const bounds = this.getActiveBounds();
    if (bounds) {
      this.camera.fitToBounds(bounds, this.getAspect());
    }
    this.render();
  }

  public fitToModel(): void {
    const bounds = this.getActiveBounds();
    if (bounds) {
      this.camera.fitToBounds(bounds, this.getAspect());
      this.render();
    }
  }

  public setProjection(mode: ProjectionMode): void {
    this.camera.projection = mode;
    this.render();
  }

  public getProjection(): ProjectionMode {
    return this.camera.projection;
  }

  public setShowGrid(visible: boolean): void {
    this.showGrid = visible;
    this.render();
  }

  public setShowAxes(visible: boolean): void {
    this.showAxes = visible;
    this.render();
  }

  public setShowWireframe(visible: boolean): void {
    this.showWireframe = visible;
    this.render();
  }

  public setXRayMode(enabled: boolean): void {
    this.xrayMode = enabled;
    this.render();
  }

  public isXRayMode(): boolean {
    return this.xrayMode;
  }

  public isXRayActive(): boolean {
    return (
      this.xrayMode &&
      this.diffOverlayCurrentRes === null &&
      this.diffOverlayHeadRes === null
    );
  }

  public setOnSurfacePick(cb: ((hit: SurfacePickResult) => void) | undefined): void {
    this.onSurfacePick = cb;
  }

  public setOnCameraChange(cb: (() => void) | undefined): void {
    this.onCameraChange = cb;
  }

  public setPinMode(enabled: boolean): void {
    this.pinMode = enabled;
    this.canvas.style.cursor = this.measureMode || this.pinMode ? 'crosshair' : 'grab';
  }

  public setMeasureMode(enabled: boolean, clearExisting = true): void {
    this.measureMode = enabled;
    this.canvas.style.cursor = this.measureMode || this.pinMode ? 'crosshair' : 'grab';
    if (!enabled && clearExisting) {
      this.clearMeasurement();
    }
  }

  public clearMeasurement(): void {
    this.measurement = { p1: null, p2: null, distance: null };
    this.rebuildMeasurementBuffers();
    this.onMeasurementChange?.(this.measurement);
    this.render();
  }

  public getViewProjectionMatrix(): Float32Array {
    return mat4Multiply(
      this.camera.getProjectionMatrix(this.getAspect()),
      this.camera.getViewMatrix()
    );
  }

  public getCameraPosition(): Vec3 {
    return this.camera.getPosition();
  }

  public getCameraPoseSummary(): CameraPoseSummary {
    return describeCameraPose(
      this.camera.getPosition(),
      this.camera.target,
      this.camera.projection
    );
  }

  public getViewportCssSize(): { width: number; height: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }

  public pickSurface(clientX: number, clientY: number): SurfacePickResult | null {
    const mesh = this.getActivePickMesh();
    if (!mesh) {
      return null;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const ray = this.camera.screenToRay(ndcX, ndcY, this.getAspect());
    if (!ray) {
      return null;
    }

    const hit = raycastMesh(ray, mesh.positions);
    if (!hit) {
      return null;
    }

    const base = hit.triangleIndex * 9;
    let normal: Vec3 = vec3Normalize([
      mesh.normals[base] ?? 0,
      mesh.normals[base + 1] ?? 0,
      mesh.normals[base + 2] ?? 1,
    ]);
    // Ensure outward normal points toward the picking camera (matching double-sided shader)
    if (vec3Dot(normal, ray.direction) > 0) {
      normal = [-normal[0], -normal[1], -normal[2]];
    }

    return {
      point: hit.point,
      normal,
      triangleIndex: hit.triangleIndex,
    };
  }

  public isPointOccluded(point: Vec3, normal: Vec3, runRaycast = true): boolean {
    const camPos = this.camera.getPosition();
    const mesh = this.getActivePickMesh();
    if (runRaycast && mesh) {
      return isPinOccludedByMesh(
        point,
        normal,
        camPos,
        mesh.positions,
        this.camera.projection,
        this.camera.target
      );
    }
    return isPinBackFacing(
      normal,
      camPos,
      point,
      this.camera.projection,
      this.camera.target
    );
  }

  public capturePngBase64(maxWidth?: number): string {
    if (maxWidth && maxWidth > 0) {
      return this.captureAnnotatedPngBase64([], maxWidth);
    }
    this.render();
    const dataUrl = this.canvas.toDataURL('image/png');
    return dataUrl.replace(/^data:image\/png;base64,/, '');
  }

  /**
   * Downscales HiDPI canvases to <= maxWidth (default 1280 px) on an offscreen 2D canvas
   * and composites unobstructed target rings with dotted leaders to offset `#1`–`#8` badges.
   */
  public captureAnnotatedPngBase64(
    callouts: VisiblePinCallout[],
    maxWidth = SNAPSHOT_MAX_WIDTH
  ): string {
    this.render();
    const srcW = Math.max(1, this.canvas.width);
    const srcH = Math.max(1, this.canvas.height);
    const { width, height } = computeDownscaledDimensions(srcW, srcH, maxWidth);

    const offscreen = document.createElement('canvas');
    offscreen.width = width;
    offscreen.height = height;
    const ctx = offscreen.getContext('2d');
    if (!ctx) {
      return this.canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.canvas, 0, 0, width, height);

    if (callouts.length > 0) {
      const ringRadius = Math.max(7, Math.min(10, Math.round(width * 0.008)));
      const badgeRadius = Math.max(11, Math.min(16, Math.round(width * 0.013)));
      const stemLen = Math.max(26, Math.round(badgeRadius * 2.2));
      const fontPx = Math.max(11, Math.round(badgeRadius * 1.15));
      ctx.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      for (const pin of callouts) {
        const px = Math.max(ringRadius + 2, Math.min(width - ringRadius - 2, pin.normX * width));
        const py = Math.max(ringRadius + 2, Math.min(height - ringRadius - 2, pin.normY * height));
        const tag = computeIdlePinTagOffset(
          pin.number - 1,
          px,
          py,
          width,
          height,
          stemLen,
          badgeRadius + 4
        );
        const accent = pin.priorTurn ? '#64748b' : '#f97316';

        ctx.save();
        ctx.globalAlpha = pin.priorTurn ? 0.75 : 1.0;

        // 1. Dotted leader stem from surface ring perimeter to offset badge
        const dx = tag.x - px;
        const dy = tag.y - py;
        const dist = Math.hypot(dx, dy);
        if (dist > ringRadius + badgeRadius * 0.5) {
          const sx = px + (dx / dist) * ringRadius;
          const sy = py + (dy / dist) * ringRadius;
          const ex = tag.x - (dx / dist) * badgeRadius;
          const ey = tag.y - (dy / dist) * badgeRadius;

          ctx.lineCap = 'round';
          ctx.setLineDash([2, 5]);
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(ex, ey);
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
          ctx.lineWidth = 3.5;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(ex, ey);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // 2. Unobstructed hollow target ring + precision center dot at exact click point
        ctx.beginPath();
        ctx.arc(px, py, ringRadius, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(px, py, ringRadius, 0, Math.PI * 2);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2.2;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(px, py, 2, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();

        // 3. Offset numbered badge pill
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 1;
        ctx.beginPath();
        ctx.arc(tag.x, tag.y, badgeRadius, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();

        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.fillText(String(pin.number), tag.x, tag.y + 0.5);
        ctx.restore();
      }
    }

    return offscreen.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  }

  public resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(rect.width * dpr));
    const height = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.render();
  }

  public render(): void {
    const gl = this.gl;
    gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const aspect = this.getAspect();
    const viewProj = mat4Multiply(
      this.camera.getProjectionMatrix(aspect),
      this.camera.getViewMatrix()
    );

    // 1. Grid and Axes (preserve per-vertex colors via uColorOverride.a = 0)
    gl.useProgram(this.lineProgram);
    gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
    gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
    gl.uniform4f(this.lineUniforms.uColorOverride, 0.0, 0.0, 0.0, 0.0);

    if (this.showGrid && this.gridRes && this.gridRes.vertexCount > 0) {
      gl.bindVertexArray(this.gridRes.vao);
      gl.drawArrays(gl.LINES, 0, this.gridRes.vertexCount);
    }

    if (this.showAxes && this.axesRes && this.axesRes.vertexCount > 0) {
      gl.bindVertexArray(this.axesRes.vao);
      gl.drawArrays(gl.LINES, 0, this.axesRes.vertexCount);
    }

    // 2. Solid / X-Ray / Diff 3D mesh pass
    if (
      this.opaqueMeshRes ||
      this.translucentMeshRes ||
      this.diffOverlayCurrentRes ||
      this.diffOverlayHeadRes
    ) {
      gl.useProgram(this.meshProgram);
      gl.uniformMatrix4fv(this.meshUniforms.uViewProj, false, viewProj);
      const camPos = this.camera.getPosition();
      const viewDir = vec3Normalize(vec3Sub(camPos, this.camera.target));
      const isOrtho = this.camera.projection === 'orthographic' ? 1 : 0;
      const isDiffOverlayPass =
        this.diffOverlayCurrentRes !== null || this.diffOverlayHeadRes !== null;
      const activeXRay = this.xrayMode && !isDiffOverlayPass;

      gl.uniform3f(this.meshUniforms.uCameraPos, camPos[0], camPos[1], camPos[2]);
      gl.uniform3f(this.meshUniforms.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
      gl.uniform1i(this.meshUniforms.uIsOrtho, isOrtho);
      gl.uniform1i(this.meshUniforms.uPassMode, isDiffOverlayPass ? 1 : 0);
      gl.uniform1i(this.meshUniforms.uOverhangMode, 0);
      gl.uniform1i(this.meshUniforms.uXRayMode, activeXRay ? 1 : 0);
      gl.uniform3f(
        this.meshUniforms.uXRayRimColor,
        this.xrayRimColor[0],
        this.xrayRimColor[1],
        this.xrayRimColor[2]
      );
      gl.uniform1f(this.meshUniforms.uXRayAlpha, this.xrayAlpha);

      if (this.showWireframe) {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
      }

      if (this.opaqueMeshRes && this.opaqueMeshRes.vertexCount > 0) {
        gl.depthMask(!activeXRay);
        gl.bindVertexArray(this.opaqueMeshRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, this.opaqueMeshRes.vertexCount);
        if (activeXRay) {
          gl.depthMask(true);
        }
      }

      if (this.translucentMeshRes && this.translucentMeshRes.vertexCount > 0) {
        gl.depthMask(false);
        gl.bindVertexArray(this.translucentMeshRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, this.translucentMeshRes.vertexCount);
        gl.depthMask(true);
      }

      if (this.diffOverlayCurrentRes && this.diffOverlayCurrentRes.vertexCount > 0) {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
        gl.depthMask(true);
        gl.bindVertexArray(this.diffOverlayCurrentRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, this.diffOverlayCurrentRes.vertexCount);
        if (!this.showWireframe) {
          gl.disable(gl.POLYGON_OFFSET_FILL);
        }
      }

      if (this.diffOverlayHeadRes && this.diffOverlayHeadRes.vertexCount > 0) {
        gl.depthMask(false);
        gl.bindVertexArray(this.diffOverlayHeadRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, this.diffOverlayHeadRes.vertexCount);
        gl.depthMask(true);
      }

      if (this.showWireframe) {
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }
    }

    // 3. Optional theme-adaptive wireframe / edges overlay (zero VBO reallocation via uColorOverride)
    if (this.showWireframe && this.edgeRes && this.edgeRes.vertexCount > 0) {
      gl.useProgram(this.lineProgram);
      gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
      gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
      gl.uniform4f(
        this.lineUniforms.uColorOverride,
        this.edgeColor[0],
        this.edgeColor[1],
        this.edgeColor[2],
        this.edgeColor[3]
      );
      gl.bindVertexArray(this.edgeRes.vao);
      gl.drawArrays(gl.LINES, 0, this.edgeRes.vertexCount);
    }

    // 4. Measurement overlay (rendered on top of depth buffer with per-vertex colors)
    if (this.measurement.p1) {
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(this.lineProgram);
      gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
      gl.uniform4f(this.lineUniforms.uColorOverride, 0.0, 0.0, 0.0, 0.0);
      if (this.measurement.p2 && this.measureLineRes) {
        gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
        gl.bindVertexArray(this.measureLineRes.vao);
        gl.drawArrays(gl.LINES, 0, this.measureLineRes.vertexCount);
      }
      if (this.measurePointRes) {
        gl.uniform1f(this.lineUniforms.uPointSize, 10.0);
        gl.bindVertexArray(this.measurePointRes.vao);
        gl.drawArrays(gl.POINTS, 0, this.measurePointRes.vertexCount);
      }
      gl.enable(gl.DEPTH_TEST);
    }

    gl.bindVertexArray(null);
    this.onCameraChange?.();
  }

  public dispose(): void {
    const gl = this.gl;
    this.opaqueMeshRes = this.deleteVaoResource(this.opaqueMeshRes);
    this.translucentMeshRes = this.deleteVaoResource(this.translucentMeshRes);
    this.releaseDiffBuffers();
    this.edgeRes = this.deleteVaoResource(this.edgeRes);
    this.gridRes = this.deleteVaoResource(this.gridRes);
    this.axesRes = this.deleteVaoResource(this.axesRes);
    this.measureLineRes = this.deleteVaoResource(this.measureLineRes);
    this.measurePointRes = this.deleteVaoResource(this.measurePointRes);
    gl.deleteProgram(this.meshProgram);
    gl.deleteProgram(this.lineProgram);
  }

  private deleteVaoResource(res: VaoResource | null): null {
    if (!res) {
      return null;
    }
    const gl = this.gl;
    gl.deleteVertexArray(res.vao);
    for (const buf of res.buffers) {
      gl.deleteBuffer(buf);
    }
    return null;
  }

  private createMeshVao(
    positions: Float32Array,
    normals: Float32Array,
    colors: Float32Array
  ): VaoResource {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffers: WebGLBuffer[] = [];
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer()!;
    buffers.push(posBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer()!;
    buffers.push(normBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const colorBuf = gl.createBuffer()!;
    buffers.push(colorBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);

    gl.bindVertexArray(null);
    return { vao, buffers, vertexCount: positions.length / 3 };
  }

  private uploadMeshBuffers(mesh: ParsedMesh): void {
    this.opaqueMeshRes = this.deleteVaoResource(this.opaqueMeshRes);
    this.translucentMeshRes = this.deleteVaoResource(this.translucentMeshRes);
    this.edgeRes = this.deleteVaoResource(this.edgeRes);

    // Split opaque vs translucent triangles so alpha < 1 surfaces don't occlude interiors
    let hasTranslucent = false;
    for (let i = 3; i < mesh.colors.length; i += 12) {
      if (mesh.colors[i] < 0.999) {
        hasTranslucent = true;
        break;
      }
    }

    if (!hasTranslucent) {
      if (mesh.positions.length > 0) {
        this.opaqueMeshRes = this.createMeshVao(mesh.positions, mesh.normals, mesh.colors);
      }
    } else {
      const oPos: number[] = [], oNorm: number[] = [], oCol: number[] = [];
      const tPos: number[] = [], tNorm: number[] = [], tCol: number[] = [];
      const triCount = mesh.triangleCount;
      for (let t = 0; t < triCount; t++) {
        const pBase = t * 9;
        const cBase = t * 12;
        const isAlpha = mesh.colors[cBase + 3] < 0.999;
        const dstPos = isAlpha ? tPos : oPos;
        const dstNorm = isAlpha ? tNorm : oNorm;
        const dstCol = isAlpha ? tCol : oCol;
        for (let k = 0; k < 9; k++) {
          dstPos.push(mesh.positions[pBase + k]);
          dstNorm.push(mesh.normals[pBase + k]);
        }
        for (let k = 0; k < 12; k++) {
          dstCol.push(mesh.colors[cBase + k]);
        }
      }
      if (oPos.length > 0) {
        this.opaqueMeshRes = this.createMeshVao(
          new Float32Array(oPos),
          new Float32Array(oNorm),
          new Float32Array(oCol)
        );
      }
      if (tPos.length > 0) {
        this.translucentMeshRes = this.createMeshVao(
          new Float32Array(tPos),
          new Float32Array(tNorm),
          new Float32Array(tCol)
        );
      }
    }

    // Edge overlay VAO
    const edgeVertCount = mesh.edgePositions.length / 3;
    if (edgeVertCount > 0) {
      const edgeColors = new Float32Array(edgeVertCount * 4);
      for (let i = 0; i < edgeVertCount; i++) {
        edgeColors[i * 4] = 0.08;
        edgeColors[i * 4 + 1] = 0.08;
        edgeColors[i * 4 + 2] = 0.1;
        edgeColors[i * 4 + 3] = 0.65;
      }
      this.edgeRes = this.createColoredLineVao(mesh.edgePositions, edgeColors);
    }
  }

  private createColoredLineVao(positions: Float32Array, colors: Float32Array): VaoResource {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffers: WebGLBuffer[] = [];
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer()!;
    buffers.push(posBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const colBuf = gl.createBuffer()!;
    buffers.push(colBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);

    gl.bindVertexArray(null);
    return { vao, buffers, vertexCount: positions.length / 3 };
  }

  private rebuildGridAndAxes(extent: number): void {
    this.gridRes = this.deleteVaoResource(this.gridRes);
    this.axesRes = this.deleteVaoResource(this.axesRes);

    // Choose clean mm step size (1, 5, 10, 50, 100)
    const rawStep = extent / 12;
    const step = rawStep <= 2 ? 1 : rawStep <= 7 ? 5 : rawStep <= 20 ? 10 : rawStep <= 70 ? 50 : 100;
    const halfCount = Math.max(10, Math.min(40, Math.ceil(extent / step)));
    const maxCoord = halfCount * step;

    const gPos: number[] = [];
    const gCol: number[] = [];
    const minorAlpha = this.isLightTheme ? 0.14 : 0.16;
    const majorAlpha = this.isLightTheme ? 0.28 : 0.32;
    const c = this.isLightTheme ? 0.2 : 0.78;

    for (let i = -halfCount; i <= halfCount; i++) {
      const coord = i * step;
      const isMajor = i % 5 === 0;
      const alpha = isMajor ? majorAlpha : minorAlpha;
      gPos.push(-maxCoord, coord, 0, maxCoord, coord, 0);
      gCol.push(c, c, c, alpha, c, c, c, alpha);
      gPos.push(coord, -maxCoord, 0, coord, maxCoord, 0);
      gCol.push(c, c, c, alpha, c, c, c, alpha);
    }

    this.gridRes = this.createColoredLineVao(new Float32Array(gPos), new Float32Array(gCol));

    const axisLen = maxCoord;
    const aPos = new Float32Array([
      0, 0, 0, axisLen, 0, 0,
      0, 0, 0, 0, axisLen, 0,
      0, 0, 0, 0, 0, axisLen,
    ]);
    const aCol = new Float32Array([
      0.95, 0.3, 0.3, 0.95, 0.95, 0.3, 0.3, 0.95,
      0.25, 0.85, 0.35, 0.95, 0.25, 0.85, 0.35, 0.95,
      0.3, 0.6, 1.0, 0.95, 0.3, 0.6, 1.0, 0.95,
    ]);
    this.axesRes = this.createColoredLineVao(aPos, aCol);
  }

  private rebuildMeasurementBuffers(): void {
    this.measureLineRes = this.deleteVaoResource(this.measureLineRes);
    this.measurePointRes = this.deleteVaoResource(this.measurePointRes);

    const { p1, p2 } = this.measurement;
    if (!p1) {
      return;
    }

    const pts = p2 ? new Float32Array([...p1, ...p2]) : new Float32Array([...p1]);
    const ptCols = p2
      ? new Float32Array([0.0, 0.9, 1.0, 1.0, 1.0, 0.55, 0.1, 1.0])
      : new Float32Array([0.0, 0.9, 1.0, 1.0]);
    this.measurePointRes = this.createColoredLineVao(pts, ptCols);

    if (p2) {
      const lineCols = new Float32Array([0.0, 0.9, 1.0, 1.0, 1.0, 0.55, 0.1, 1.0]);
      this.measureLineRes = this.createColoredLineVao(pts, lineCols);
    }
  }

  private handleMeasureClick(clientX: number, clientY: number): void {
    const hit = this.pickSurface(clientX, clientY);
    if (!hit) {
      return;
    }

    if (!this.measurement.p1 || this.measurement.p2) {
      this.measurement = { p1: hit.point, p2: null, distance: null };
    } else {
      const dist = vec3Distance(this.measurement.p1, hit.point);
      this.measurement = { p1: this.measurement.p1, p2: hit.point, distance: dist };
    }

    this.rebuildMeasurementBuffers();
    this.onMeasurementChange?.(this.measurement);
    this.render();
  }

  private endDrag(pointerId: number): void {
    this.isDragging = false;
    if (this.canvas.hasPointerCapture(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
    this.canvas.style.cursor = this.measureMode || this.pinMode ? 'crosshair' : 'grab';
  }

  private bindInputEvents(): void {
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.canvas.addEventListener('pointerdown', (e) => {
      this.isDragging = true;
      this.dragButton = e.button;
      this.dragMoved = false;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.canvas.setPointerCapture(e.pointerId);
      if (!this.measureMode && !this.pinMode) {
        this.canvas.style.cursor = 'grabbing';
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.isDragging) {
        return;
      }
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        this.dragMoved = true;
      }
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;

      const isPan = this.dragButton === 2 || this.dragButton === 1 || e.shiftKey;
      if (isPan) {
        const panScale = this.camera.distance * 0.0018;
        this.camera.pan(dx * panScale, dy * panScale);
      } else {
        this.camera.orbit(dx * 0.008, dy * 0.008);
      }
      this.render();
    });

    this.canvas.addEventListener('pointerup', (e) => {
      const wasClick = !this.dragMoved && e.button === 0;
      this.endDrag(e.pointerId);
      if (wasClick) {
        if (this.pinMode) {
          const hit = this.pickSurface(e.clientX, e.clientY);
          if (hit) {
            this.onSurfacePick?.(hit);
          }
        } else if (this.measureMode) {
          this.handleMeasureClick(e.clientX, e.clientY);
        }
      }
    });

    this.canvas.addEventListener('pointercancel', (e) => {
      this.endDrag(e.pointerId);
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 1.12 : 1 / 1.12;
        this.camera.zoom(factor);
        this.render();
      },
      { passive: false }
    );
  }
}
