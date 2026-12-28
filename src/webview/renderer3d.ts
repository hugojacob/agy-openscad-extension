// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { computeCombinedBounds } from '../shared/geometryDiff.ts';
import { DEFAULT_DIFF_LAYER_VISIBILITY } from '../shared/iterationHistory.ts';
import {
  mat4Multiply,
  OrbitCamera,
  raycastMesh,
  vec3Distance,
  vec3Dot,
  vec3Normalize,
  vec3Sub,
  type Ray,
  type RaycastHit,
  type Vec3,
} from '../shared/math3d.ts';
import type { ParsedMesh } from '../shared/offParser.ts';
import type {
  BoundingBox,
  CameraPreset,
  DiffChannelRole,
  DiffComputationMode,
  DiffDisplayMode,
  DiffLayerVisibility,
  ProjectionMode,
  SplitWipeRightMode,
} from '../shared/protocol.ts';
import {
  computeDownscaledDimensions,
  computeIdlePinTagOffset,
  describeCameraPose,
  isPinBackFacing,
  isPinOccludedByMesh,
  SNAPSHOT_MAX_WIDTH,
  type CameraPoseSummary,
  type VisibleMeasurementCallout,
  type VisiblePinCallout,
} from '../shared/spatialPins.ts';
import {
  computeDiffSolidPalette,
  computeDiffXRayPalettes,
  computeThemeEdgeColor,
  computeXRayPalette,
  type DiffSolidPalette,
  type DiffXRayPalettes,
  type XRayPalette,
} from '../shared/viewerTheme.ts';
import { vcShortestAngleDelta, VIEWCUBE_POLE_EPS } from '../shared/viewCube.ts';
import {
  BVH_HOVER_MAX_TRIANGLES,
  raycastFlatBvh,
  type FlatBvh,
} from '../shared/bvh.ts';
import {
  applyAxisLock,
  buildMeshMeasureCache,
  computeAnglePlaneGeometry,
  computeCirclePairSpacing,
  computeFaceAngleAndClearance,
  computeMmPerPixelAtPoint,
  computeSnapMarkerVisibility,
  computeThreePointAngle,
  DEFAULT_MEASURE_SNAP_FILTERS,
  DEFAULT_MEASURE_VISUAL_SETTINGS,
  detectCircleRadiusMeasurement,
  formatMeasureLength,
  measureWallThickness,
  snapMeasurementHit,
  tessellateAngleArc,
  type AnglePlaneGeometry,
  type CirclePairSpacing,
  type CircleRadiusResult,
  type DetectedCircleFeature,
  type FaceAngleResult,
  type KeptMeasurement,
  type MeasureAxisLock,
  type MeasureSnapKind,
  type MeasureSubMode,
  type MeasureUnit,
  type MeasureVisualSettings,
  type MeshMeasureCache,
  type WallThicknessResult,
} from '../shared/cadMeasure.ts';

export interface MeasurementState {
  p1: Vec3 | null;
  p2: Vec3 | null;
  distance: number | null;
  mode?: MeasureSubMode;
  axisLock?: MeasureAxisLock;
  snapEnabled?: boolean;
  p2Raw?: Vec3 | null;
  apex?: Vec3 | null;
  snap1?: MeasureSnapKind | null;
  snapApex?: MeasureSnapKind | null;
  snap2?: MeasureSnapKind | null;
  normal1?: Vec3 | null;
  normal2?: Vec3 | null;
  circle1?: DetectedCircleFeature | null;
  circle2?: DetectedCircleFeature | null;
  circlePairSpacing?: CirclePairSpacing | null;
  radiusResult?: CircleRadiusResult | null;
  faceAngle?: FaceAngleResult | null;
  angleDeg?: number | null;
  reflexAngleDeg?: number | null;
  anglePlaneLabel?: string | null;
  angleMessage?: string | null;
  wallResult?: WallThicknessResult | null;
  wallMessage?: string | null;
  wallSourceLabel?: string | null;
  highPolyHoverDisabled?: boolean;
}

export interface MeasureHoverState {
  point: Vec3;
  screenX: number;
  screenY: number;
  cursorX?: number;
  cursorY?: number;
  snapKind: MeasureSnapKind;
  mode: MeasureSubMode;
  liveDistance: number | null;
  wallResult?: WallThicknessResult | null;
  wallSourceLabel?: string | null;
  circle?: DetectedCircleFeature | null;
  radiusResult?: CircleRadiusResult | null;
  anglePlaneLabel?: string | null;
  faceClusterId?: number | null;
  p1Screen?: { x: number; y: number } | null;
  highPolyHoverDisabled?: boolean;
}

export interface MeasureOverlayCandidate {
  readonly kind: MeasureSnapKind;
  readonly x: number;
  readonly y: number;
  readonly opacity: number;
  readonly scale: number;
  readonly locked: boolean;
}

export interface MeasureOverlayCircleRim {
  readonly id: number;
  readonly points: readonly (readonly [number, number])[];
  readonly closed?: boolean;
  readonly segments?: readonly (readonly (readonly [number, number])[])[];
  readonly highlighted: boolean;
  readonly radiusActive: boolean;
  readonly onHoveredFace: boolean;
}

export interface MeasureOverlayActiveLine {
  readonly kind: '2pt' | 'radius' | 'wall' | 'angle';
  readonly preview: boolean;
  readonly p1: readonly [number, number];
  readonly p2: readonly [number, number] | null;
  readonly apex?: readonly [number, number] | null;
  readonly arcPoints?: readonly (readonly [number, number])[];
  readonly arcSegments?: readonly (readonly (readonly [number, number])[])[];
  readonly badgeAnchor?: readonly [number, number] | null;
  readonly badgeText?: string | null;
  readonly showChord?: boolean;
}

export interface MeasureOverlayFrame {
  readonly width: number;
  readonly height: number;
  readonly settings: MeasureVisualSettings;
  readonly subMode: MeasureSubMode;
  readonly hoveredFaceEdges: readonly (readonly [number, number, number, number])[];
  readonly circleRims: readonly MeasureOverlayCircleRim[];
  readonly candidates: readonly MeasureOverlayCandidate[];
  readonly activeLine: MeasureOverlayActiveLine | null;
  readonly cursor: { readonly x: number; readonly y: number } | null;
  readonly lockedSnap: { readonly x: number; readonly y: number; readonly kind: MeasureSnapKind } | null;
  readonly isDragging: boolean;
}

export interface SurfacePickResult {
  point: Vec3;
  normal: Vec3;
  /** Unflipped outward CCW geometric normal (required for Wall thickness & 2-face angle) */
  geometricNormal?: Vec3;
  triVertices?: [Vec3, Vec3, Vec3];
  triangleIndex: number;
  diffRole?: DiffChannelRole;
  mesh?: ParsedMesh;
}

export interface PickableMeshCandidate {
  mesh: ParsedMesh;
  diffRole?: DiffChannelRole;
  bvh?: FlatBvh | null;
}

const PICK_SURFACE_TIE_EPS = 1e-5;

function getDiffRolePickRank(role: DiffChannelRole | undefined): number {
  if (role === 'added') return 0;
  if (role === 'removed') return 1;
  if (role === 'unchanged') return 2;
  return 3;
}

/**
 * Raycasts a world-space picking ray across one or more candidate meshes.
 *
 * When `preferDeltaOverUnchanged` is true (active in Diff X-Ray mode), hits on
 * `added` or `removed` channels take priority over an outer `unchanged` glass
 * shell so interior diff features remain directly pickable, falling back to
 * `unchanged` when no delta channel is intersected. Coplanar/seam ties within
 * `1e-5` resolve deterministically as `added > removed > unchanged`.
 */
export function pickRayAcrossMeshes(
  ray: Ray,
  candidates: readonly PickableMeshCandidate[],
  preferDeltaOverUnchanged = false
): SurfacePickResult | null {
  interface RankedHit {
    hit: RaycastHit;
    mesh: ParsedMesh;
    diffRole?: DiffChannelRole;
  }

  const isBetterHit = (
    nextDist: number,
    nextRole: DiffChannelRole | undefined,
    curDist: number,
    curRole: DiffChannelRole | undefined
  ): boolean => {
    if (nextDist < curDist - PICK_SURFACE_TIE_EPS) {
      return true;
    }
    if (Math.abs(nextDist - curDist) <= PICK_SURFACE_TIE_EPS) {
      return getDiffRolePickRank(nextRole) < getDiffRolePickRank(curRole);
    }
    return false;
  };

  let bestDelta: RankedHit | null = null;
  let bestOther: RankedHit | null = null;

  for (const candidate of candidates) {
    if (!candidate.mesh || candidate.mesh.positions.length < 9) {
      continue;
    }
    const hit =
      candidate.bvh && candidate.bvh.nodeCount > 0
        ? raycastFlatBvh(ray, candidate.mesh.positions, candidate.bvh)
        : raycastMesh(ray, candidate.mesh.positions);
    if (!hit) {
      continue;
    }
    const isDelta = candidate.diffRole === 'added' || candidate.diffRole === 'removed';
    if (isDelta) {
      if (
        !bestDelta ||
        isBetterHit(hit.distance, candidate.diffRole, bestDelta.hit.distance, bestDelta.diffRole)
      ) {
        bestDelta = { hit, mesh: candidate.mesh, diffRole: candidate.diffRole };
      }
    } else if (
      !bestOther ||
      isBetterHit(hit.distance, candidate.diffRole, bestOther.hit.distance, bestOther.diffRole)
    ) {
      bestOther = { hit, mesh: candidate.mesh, diffRole: candidate.diffRole };
    }
  }

  let winner: RankedHit | null = null;
  if (preferDeltaOverUnchanged) {
    winner = bestDelta ?? bestOther;
  } else if (bestDelta && bestOther) {
    winner = isBetterHit(
      bestDelta.hit.distance,
      bestDelta.diffRole,
      bestOther.hit.distance,
      bestOther.diffRole
    )
      ? bestDelta
      : bestOther;
  } else {
    winner = bestDelta ?? bestOther;
  }

  if (!winner) {
    return null;
  }

  const base = winner.hit.triangleIndex * 9;
  const geometricNormal: Vec3 = winner.hit.geometricNormal
    ? [winner.hit.geometricNormal[0], winner.hit.geometricNormal[1], winner.hit.geometricNormal[2]]
    : vec3Normalize([
        winner.mesh.normals[base] ?? 0,
        winner.mesh.normals[base + 1] ?? 0,
        winner.mesh.normals[base + 2] ?? 1,
      ]);
  let normal: Vec3 = [geometricNormal[0], geometricNormal[1], geometricNormal[2]];
  // Ensure outward normal points toward the picking camera (matching double-sided shader)
  if (vec3Dot(normal, ray.direction) > 0) {
    normal = [-normal[0], -normal[1], -normal[2]];
  }

  const result: SurfacePickResult = {
    point: winner.hit.point,
    normal,
    geometricNormal,
    triVertices: winner.hit.triVertices,
    triangleIndex: winner.hit.triangleIndex,
    mesh: winner.mesh,
  };
  if (winner.diffRole !== undefined) {
    result.diffRole = winner.diffRole;
  }
  return result;
}

/**
 * Tests whether a 3D surface point is back-facing or occluded by any visible
 * candidate mesh. When `bypassInXRay` is true, returns `false` so interior pins
 * visible through translucent X-Ray glass stay un-dimmed and appear in snapshots.
 */
export function isPointOccludedAcrossMeshes(
  point: Vec3,
  normal: Vec3,
  cameraPos: Vec3,
  candidates: readonly PickableMeshCandidate[],
  projection: ProjectionMode = 'perspective',
  target?: Vec3,
  runRaycast = true,
  bypassInXRay = false
): boolean {
  if (bypassInXRay) {
    return false;
  }
  if (isPinBackFacing(normal, cameraPos, point, projection, target)) {
    return true;
  }
  if (!runRaycast) {
    return false;
  }
  for (const candidate of candidates) {
    if (!candidate.mesh || candidate.mesh.positions.length < 9) {
      continue;
    }
    if (
      isPinOccludedByMesh(
        point,
        normal,
        cameraPos,
        candidate.mesh.positions,
        projection,
        target
      )
    ) {
      return true;
    }
  }
  return false;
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
  uXRayRimAlpha: WebGLUniformLocation | null;
  uMeshColorOverride: WebGLUniformLocation | null;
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
uniform float uXRayRimAlpha;
uniform vec4 uMeshColorOverride;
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

  vec4 surfaceColor = (uMeshColorOverride.a > 0.0) ? uMeshColorOverride : vColor;
  vec3 lit = surfaceColor.rgb * (0.28 + 0.62 * keyDiff + 0.24 * fillDiff + 0.14 * rimDiff) + vec3(spec);
  float baseAlpha = surfaceColor.a;

  // Stage 6: Clamped Fresnel X-Ray mode (works in single and diff modes; muted during Overhang heatmap)
  if (uXRayMode != 0 && uOverhangMode == 0) {
    float fresnel = pow(clamp(1.0 - abs(dot(N, V)), 0.0, 1.0), 2.2);
    lit = mix(lit * 0.55, uXRayRimColor, fresnel * 0.85);
    baseAlpha = clamp(mix(uXRayAlpha, uXRayRimAlpha, fresnel), 0.05, 0.92);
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

  private meshProgram!: WebGLProgram;
  private lineProgram!: WebGLProgram;
  private meshUniforms!: MeshUniformLocations;
  private lineUniforms!: LineUniformLocations;

  private opaqueMeshRes: VaoResource | null = null;
  private translucentMeshRes: VaoResource | null = null;
  private edgeRes: VaoResource | null = null;

  // 2-mesh overlay diff VAOs (instant drag / legacy diff_openscad / non-manifold fallback)
  private diffOverlayCurrentRes: VaoResource | null = null;
  private diffOverlayHeadRes: VaoResource | null = null;
  private diffOverlayCurrentEdgeRes: VaoResource | null = null;
  private diffOverlayHeadEdgeRes: VaoResource | null = null;

  // 3-way CSG diff VAOs (unchanged = A∩B, added = B−A, removed = A−B)
  private diffUnchangedRes: VaoResource | null = null;
  private diffAddedRes: VaoResource | null = null;
  private diffRemovedRes: VaoResource | null = null;
  private diffUnchangedEdgeRes: VaoResource | null = null;
  private diffAddedEdgeRes: VaoResource | null = null;
  private diffRemovedEdgeRes: VaoResource | null = null;

  // Lazy-allocated Split Wipe VAOs (Before on left half, clean After on right half)
  private splitBeforeRes: VaoResource | null = null;
  private splitBeforeEdgeRes: VaoResource | null = null;
  private splitAfterRes: VaoResource | null = null;
  private splitAfterEdgeRes: VaoResource | null = null;

  private gridRes: VaoResource | null = null;
  private axesRes: VaoResource | null = null;
  private measureLineRes: VaoResource | null = null;
  private measurePointRes: VaoResource | null = null;
  private measureHoverLineRes: VaoResource | null = null;
  private keptMeasureLineRes: VaoResource | null = null;
  private anglePlaneTriRes: VaoResource | null = null;
  private anglePlaneGridRes: VaoResource | null = null;
  private anglePlaneSectorRes: VaoResource | null = null;
  private anglePlaneSeamRes: VaoResource | null = null;
  private currentAnglePlane: AnglePlaneGeometry | null = null;
  private keptMeasurements: KeptMeasurement[] = [];
  private meshMeasureCache = new WeakMap<ParsedMesh, MeshMeasureCache>();
  private measureVisualSettings: MeasureVisualSettings = {
    ...DEFAULT_MEASURE_VISUAL_SETTINGS,
    filters: { ...DEFAULT_MEASURE_SNAP_FILTERS },
  };
  private onMeasureOverlayFrame?: (frame: MeasureOverlayFrame | null) => void;
  private lastHoverCursorCss: { x: number; y: number } | null = null;

  private currentMesh: ParsedMesh | null = null;
  private diffCurrentMesh: ParsedMesh | null = null;
  private diffHeadMesh: ParsedMesh | null = null;
  private diffUnchangedMesh: ParsedMesh | null = null;
  private diffAddedMesh: ParsedMesh | null = null;
  private diffRemovedMesh: ParsedMesh | null = null;
  private diffCombinedBounds: BoundingBox | null = null;
  private diffDisplayMode: DiffDisplayMode = 'overlay';
  private diffComputationMode: DiffComputationMode = 'overlay';
  private diffFallbackReason: string | null = null;
  private diffLayerVisibility: DiffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
  private splitWipeEnabled = false;
  private splitWipeRatio = 0.5;
  private splitWipeRightMode: SplitWipeRightMode = 'csg';
  private lastFramedBounds: BoundingBox | null = null;
  private showGrid = true;
  private showAxes = true;
  private showWireframe = false;
  private xrayMode = false;
  private measureMode = false;
  private measureSubMode: MeasureSubMode = '2pt';
  private measureAxisLock: MeasureAxisLock = 'free';
  private measureSnapEnabled = true;
  private showDeltaGuides = true;
  private pinMode = false;
  private measurement: MeasurementState = {
    p1: null,
    p2: null,
    distance: null,
    mode: '2pt',
    axisLock: 'free',
    snapEnabled: true,
  };
  private measureHover: MeasureHoverState | null = null;
  private onMeasurementChange?: (state: MeasurementState) => void;
  private onMeasureHover?: (hover: MeasureHoverState | null) => void;
  private onSurfacePick?: (hit: SurfacePickResult) => void;
  private onCameraChange?: () => void;

  // Pointer interaction state
  private isDragging = false;
  private dragButton = 0;
  private dragMoved = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private cameraTweenRaf: number | null = null;
  private measureHoverRaf: number | null = null;
  private pendingHoverClient: { x: number; y: number } | null = null;
  private bgColor: [number, number, number] = [0.118, 0.118, 0.118];
  private edgeColor: [number, number, number, number] = computeThemeEdgeColor(false);
  private xrayRimColor: [number, number, number] = computeXRayPalette(false).rimColor;
  private xrayAlpha = computeXRayPalette(false).baseAlpha;
  private xrayRimAlpha = computeXRayPalette(false).rimAlpha;
  private diffSolidPalette: DiffSolidPalette = computeDiffSolidPalette(false);
  private diffXRayPalettes: DiffXRayPalettes = computeDiffXRayPalettes(false);
  private isLightTheme = false;
  private measureUnit: MeasureUnit = 'mm';
  private contextLost = false;
  private readonly inputAbort = new AbortController();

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

    this.initGlPrograms();
    this.refreshThemeColors();
    this.rebuildGridAndAxes(100);
    this.bindInputEvents();
    this.resize();
    this.render();
  }

  private initGlPrograms(): void {
    const gl = this.gl;
    const meshProgram = linkProgram(gl, MESH_VS, MESH_FS);
    let lineProgram: WebGLProgram;
    try {
      lineProgram = linkProgram(gl, LINE_VS, LINE_FS);
    } catch (err) {
      gl.deleteProgram(meshProgram);
      throw err;
    }
    this.meshProgram = meshProgram;
    this.lineProgram = lineProgram;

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
      uXRayRimAlpha: gl.getUniformLocation(this.meshProgram, 'uXRayRimAlpha'),
      uMeshColorOverride: gl.getUniformLocation(this.meshProgram, 'uMeshColorOverride'),
    };
    this.lineUniforms = {
      uViewProj: gl.getUniformLocation(this.lineProgram, 'uViewProj'),
      uPointSize: gl.getUniformLocation(this.lineProgram, 'uPointSize'),
      uColorOverride: gl.getUniformLocation(this.lineProgram, 'uColorOverride'),
    };
  }

  private restoreGlContext(): void {
    if (typeof this.gl.isContextLost === 'function' && this.gl.isContextLost()) {
      return;
    }
    // Per WebGL2 spec, all handles from the lost context are invalidated; drop references before re-creating
    this.opaqueMeshRes = null;
    this.translucentMeshRes = null;
    this.edgeRes = null;
    this.diffOverlayCurrentRes = null;
    this.diffOverlayHeadRes = null;
    this.diffOverlayCurrentEdgeRes = null;
    this.diffOverlayHeadEdgeRes = null;
    this.diffUnchangedRes = null;
    this.diffAddedRes = null;
    this.diffRemovedRes = null;
    this.diffUnchangedEdgeRes = null;
    this.diffAddedEdgeRes = null;
    this.diffRemovedEdgeRes = null;
    this.splitBeforeRes = null;
    this.splitBeforeEdgeRes = null;
    this.splitAfterRes = null;
    this.splitAfterEdgeRes = null;
    this.gridRes = null;
    this.axesRes = null;
    this.measureLineRes = null;
    this.measurePointRes = null;
    this.measureHoverLineRes = null;
    this.keptMeasureLineRes = null;
    this.anglePlaneTriRes = null;
    this.anglePlaneGridRes = null;
    this.anglePlaneSectorRes = null;
    this.anglePlaneSeamRes = null;
    this.clearMeasureHover(false);

    this.initGlPrograms();
    this.contextLost = false;
    const bounds = this.getActiveBounds();
    this.rebuildGridAndAxes(Math.max(50, (bounds?.radius ?? 33.4) * 3));
    if (this.isDiffMode()) {
      this.applyDiffDisplayModeBuffers();
      if (this.splitWipeEnabled) {
        this.ensureSplitWipeBuffers();
      }
    } else if (this.currentMesh) {
      this.uploadMeshBuffers(this.currentMesh);
    }
    this.rebuildMeasurementBuffers();
    this.rebuildKeptMeasurementBuffers();
    this.rebuildAnglePlaneBuffers();
    this.resize();
    this.render();
  }

  private getAspect(): number {
    return this.canvas.width / Math.max(1, this.canvas.height);
  }

  private getActiveBounds(): BoundingBox | null {
    return this.diffCombinedBounds ?? this.currentMesh?.bounds ?? null;
  }

  public getCurrentBounds(): BoundingBox | null {
    return this.getActiveBounds();
  }

  public getDiffComputationMode(): DiffComputationMode {
    return this.diffComputationMode;
  }

  public getDiffFallbackReason(): string | null {
    return this.diffFallbackReason;
  }

  public getDiffDisplayMode(): DiffDisplayMode {
    return this.diffDisplayMode;
  }

  public setDiffLayerVisibility(vis: Partial<DiffLayerVisibility>): void {
    if (typeof vis.unchanged === 'boolean') {
      this.diffLayerVisibility.unchanged = vis.unchanged;
    }
    if (typeof vis.added === 'boolean') {
      this.diffLayerVisibility.added = vis.added;
    }
    if (typeof vis.removed === 'boolean') {
      this.diffLayerVisibility.removed = vis.removed;
    }
    this.render();
  }

  public getDiffLayerVisibility(): DiffLayerVisibility {
    return { ...this.diffLayerVisibility };
  }

  public setSplitWipeMode(
    enabled: boolean,
    ratio?: number,
    rightMode?: SplitWipeRightMode
  ): void {
    this.splitWipeEnabled = Boolean(enabled);
    if (typeof ratio === 'number' && Number.isFinite(ratio)) {
      this.splitWipeRatio = Math.max(0.05, Math.min(0.95, ratio));
    }
    if (rightMode === 'csg' || rightMode === 'after') {
      this.splitWipeRightMode = rightMode;
    }
    this.render();
  }

  public setSplitWipeRatio(ratio: number): void {
    if (!Number.isFinite(ratio)) return;
    this.splitWipeRatio = Math.max(0.05, Math.min(0.95, ratio));
    this.render();
  }

  public setSplitWipeRightMode(rightMode: SplitWipeRightMode): void {
    this.splitWipeRightMode = rightMode === 'after' ? 'after' : 'csg';
    this.render();
  }

  public getSplitWipeState(): {
    enabled: boolean;
    ratio: number;
    rightMode: SplitWipeRightMode;
  } {
    return {
      enabled: this.splitWipeEnabled,
      ratio: this.splitWipeRatio,
      rightMode: this.splitWipeRightMode,
    };
  }

  private getActivePickCandidates(normX?: number): PickableMeshCandidate[] {
    if (!this.isDiffMode()) {
      return this.currentMesh && this.currentMesh.positions.length >= 9
        ? [{ mesh: this.currentMesh }]
        : [];
    }
    if (this.diffDisplayMode === 'current') {
      return this.diffCurrentMesh && this.diffCurrentMesh.positions.length >= 9
        ? [{ mesh: this.diffCurrentMesh }]
        : [];
    }
    if (this.diffDisplayMode === 'head') {
      return this.diffHeadMesh && this.diffHeadMesh.positions.length >= 9
        ? [{ mesh: this.diffHeadMesh }]
        : [];
    }
    if (this.splitWipeEnabled && normX !== undefined) {
      if (normX < this.splitWipeRatio) {
        return this.diffHeadMesh && this.diffHeadMesh.positions.length >= 9
          ? [{ mesh: this.diffHeadMesh, diffRole: 'removed' }]
          : [];
      }
      if (this.splitWipeRightMode === 'after') {
        return this.diffCurrentMesh && this.diffCurrentMesh.positions.length >= 9
          ? [{ mesh: this.diffCurrentMesh, diffRole: 'added' }]
          : [];
      }
    }

    const candidates: PickableMeshCandidate[] = [];
    if (this.diffComputationMode === 'csg3') {
      if (
        this.diffLayerVisibility.added &&
        this.diffAddedMesh &&
        this.diffAddedMesh.positions.length >= 9
      ) {
        candidates.push({ mesh: this.diffAddedMesh, diffRole: 'added' });
      }
      if (
        this.diffLayerVisibility.removed &&
        this.diffRemovedMesh &&
        this.diffRemovedMesh.positions.length >= 9
      ) {
        candidates.push({ mesh: this.diffRemovedMesh, diffRole: 'removed' });
      }
      if (
        this.diffLayerVisibility.unchanged &&
        this.diffUnchangedMesh &&
        this.diffUnchangedMesh.positions.length >= 9
      ) {
        candidates.push({ mesh: this.diffUnchangedMesh, diffRole: 'unchanged' });
      }
      return candidates;
    }

    if (
      this.diffLayerVisibility.added &&
      this.diffCurrentMesh &&
      this.diffCurrentMesh.positions.length >= 9
    ) {
      candidates.push({ mesh: this.diffCurrentMesh, diffRole: 'added' });
    }
    if (
      this.diffLayerVisibility.removed &&
      this.diffHeadMesh &&
      this.diffHeadMesh.positions.length >= 9
    ) {
      candidates.push({ mesh: this.diffHeadMesh, diffRole: 'removed' });
    }
    return candidates;
  }

  private applyThemePalettes(isLight: boolean): void {
    this.isLightTheme = isLight;
    this.edgeColor = computeThemeEdgeColor(isLight);
    const xrayPalette = computeXRayPalette(isLight);
    this.xrayRimColor = xrayPalette.rimColor;
    this.xrayAlpha = xrayPalette.baseAlpha;
    this.xrayRimAlpha = xrayPalette.rimAlpha;
    this.diffSolidPalette = computeDiffSolidPalette(isLight);
    this.diffXRayPalettes = computeDiffXRayPalettes(isLight);
  }

  public refreshThemeColors(): void {
    let bgStr = '#1e1e1e';
    if (
      typeof getComputedStyle === 'function' &&
      typeof document !== 'undefined' &&
      document.body
    ) {
      const computed = getComputedStyle(document.body);
      bgStr =
        (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)'
          ? computed.backgroundColor
          : computed.getPropertyValue('--vscode-editor-background')) || '#1e1e1e';
    }
    this.bgColor = parseCssColorToRgb(bgStr);
    const luminance = 0.2126 * this.bgColor[0] + 0.7152 * this.bgColor[1] + 0.0722 * this.bgColor[2];
    this.applyThemePalettes(luminance > 0.5);
    const bounds = this.getActiveBounds();
    this.rebuildGridAndAxes(bounds ? Math.max(50, bounds.radius * 3) : 100);
    this.rebuildMeasurementBuffers();
    this.rebuildMeasureHoverBuffers(this.measureHover);
    this.rebuildKeptMeasurementBuffers();
    this.render();
  }

  public setLightTheme(isLight: boolean): void {
    this.bgColor = isLight ? [1, 1, 1] : [0.118, 0.118, 0.118];
    this.applyThemePalettes(isLight);
    const bounds = this.getActiveBounds();
    this.rebuildGridAndAxes(bounds ? Math.max(50, bounds.radius * 3) : 100);
    this.rebuildMeasurementBuffers();
    this.rebuildMeasureHoverBuffers(this.measureHover);
    this.rebuildKeptMeasurementBuffers();
    this.render();
  }

  public isDiffMode(): boolean {
    return this.diffCurrentMesh !== null && this.diffHeadMesh !== null;
  }

  private getPreviousValidBounds(): BoundingBox | null {
    const active = this.getActiveBounds();
    if (active && active.radius > 1e-6) {
      return active;
    }
    return this.lastFramedBounds;
  }

  private computeActiveDiffBounds(currentMesh: ParsedMesh, headMesh: ParsedMesh): BoundingBox {
    const hasCurrent = currentMesh.triangleCount > 0 || currentMesh.positions.length >= 9;
    const hasHead = headMesh.triangleCount > 0 || headMesh.positions.length >= 9;
    if (hasCurrent && hasHead) {
      return computeCombinedBounds(currentMesh.bounds, headMesh.bounds);
    }
    if (hasCurrent) {
      return currentMesh.bounds;
    }
    if (hasHead) {
      return headMesh.bounds;
    }
    return currentMesh.bounds;
  }

  private applyCameraBoundsUpdate(
    prevBounds: BoundingBox | null,
    nextBounds: BoundingBox,
    preserveCamera: boolean
  ): void {
    if (!preserveCamera) {
      this.camera.setPreset('iso');
      this.camera.fitToBounds(nextBounds, this.getAspect());
    } else {
      this.camera.reframePreservingOrientation(prevBounds, nextBounds, 2.5, this.getAspect());
    }
    if (nextBounds.radius > 1e-6) {
      this.lastFramedBounds = nextBounds;
    }
  }

  private getMeshMeasureCache(mesh: ParsedMesh): MeshMeasureCache {
    let cached = this.meshMeasureCache.get(mesh);
    if (!cached) {
      cached = buildMeshMeasureCache(mesh);
      this.meshMeasureCache.set(mesh, cached);
    }
    return cached;
  }

  private isHighPolyHoverCapped(): boolean {
    let total = 0;
    for (const c of this.getActivePickCandidates()) {
      total += c.mesh.triangleCount;
    }
    return total > BVH_HOVER_MAX_TRIANGLES;
  }

  private clearMeasureHover(shouldRender = false): void {
    if (this.measureHoverRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.measureHoverRaf);
      this.measureHoverRaf = null;
    }
    this.pendingHoverClient = null;
    const hadHover = this.measureHover !== null || this.measureHoverLineRes !== null || this.lastHoverCursorCss !== null;
    this.measureHover = null;
    this.lastHoverCursorCss = null;
    this.measureHoverLineRes = this.deleteVaoResource(this.measureHoverLineRes);
    if (this.measureSubMode === 'angle' && this.measurement.p1 && this.measurement.apex && !this.measurement.p2) {
      this.rebuildAnglePlaneBuffers();
    }
    if (hadHover) {
      this.onMeasureHover?.(null);
      if (shouldRender) {
        this.render();
      }
    }
  }

  private resetMeasurementState(): void {
    this.clearMeasureHover(false);
    this.measurement = {
      p1: null,
      p2: null,
      distance: null,
      mode: this.measureSubMode,
      axisLock: this.measureAxisLock,
      snapEnabled: this.measureSnapEnabled,
      highPolyHoverDisabled: this.isHighPolyHoverCapped(),
    };
    this.rebuildMeasurementBuffers();
    this.rebuildAnglePlaneBuffers();
    this.onMeasurementChange?.(this.measurement);
  }

  public setMesh(mesh: ParsedMesh, preserveCamera: boolean): void {
    this.cancelCameraTween();
    const prevBounds = this.getPreviousValidBounds();
    this.releaseDiffBuffers();
    this.diffCurrentMesh = null;
    this.diffHeadMesh = null;
    this.diffUnchangedMesh = null;
    this.diffAddedMesh = null;
    this.diffRemovedMesh = null;
    this.diffCombinedBounds = null;
    this.diffComputationMode = 'overlay';
    this.diffFallbackReason = null;
    this.diffDisplayMode = 'overlay';
    this.diffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
    this.currentMesh = mesh;
    this.uploadMeshBuffers(mesh);
    this.rebuildGridAndAxes(Math.max(50, mesh.bounds.radius * 3));
    this.applyCameraBoundsUpdate(prevBounds, mesh.bounds, preserveCamera);
    this.resetMeasurementState();
    this.render();
  }

  public setDiffMeshes(
    currentMesh: ParsedMesh,
    headMesh: ParsedMesh,
    preserveCamera = false,
    mode: DiffDisplayMode = 'overlay'
  ): void {
    this.cancelCameraTween();
    const prevBounds = this.getPreviousValidBounds();
    this.diffCurrentMesh = currentMesh;
    this.diffHeadMesh = headMesh;
    this.diffUnchangedMesh = null;
    this.diffAddedMesh = null;
    this.diffRemovedMesh = null;
    this.diffComputationMode = 'overlay';
    this.diffFallbackReason = null;
    this.diffCombinedBounds = this.computeActiveDiffBounds(currentMesh, headMesh);
    this.diffDisplayMode = mode;
    this.applyDiffDisplayModeBuffers();
    this.rebuildGridAndAxes(Math.max(50, this.diffCombinedBounds.radius * 3));
    this.applyCameraBoundsUpdate(prevBounds, this.diffCombinedBounds, preserveCamera);
    this.resetMeasurementState();
    this.render();
  }

  public setThreeWayDiffMeshes(
    unchanged: ParsedMesh | null,
    added: ParsedMesh | null,
    removed: ParsedMesh | null,
    currentMesh: ParsedMesh,
    headMesh: ParsedMesh,
    preserveCamera = false,
    fallbackReason?: string,
    mode?: DiffDisplayMode
  ): void {
    this.cancelCameraTween();
    const prevBounds = this.getPreviousValidBounds();
    const wasInDiffMode = this.isDiffMode();
    const cleanedReason = fallbackReason?.trim() || null;
    const hasAnyChannel = unchanged !== null || added !== null || removed !== null;
    const useThreeWay = !cleanedReason && hasAnyChannel;

    this.diffCurrentMesh = currentMesh;
    this.diffHeadMesh = headMesh;
    if (useThreeWay) {
      this.diffComputationMode = 'csg3';
      this.diffFallbackReason = null;
      this.diffUnchangedMesh = unchanged;
      this.diffAddedMesh = added;
      this.diffRemovedMesh = removed;
    } else {
      this.diffComputationMode = 'overlay';
      this.diffFallbackReason = cleanedReason;
      this.diffUnchangedMesh = null;
      this.diffAddedMesh = null;
      this.diffRemovedMesh = null;
    }

    this.diffCombinedBounds = this.computeActiveDiffBounds(currentMesh, headMesh);
    this.diffDisplayMode = mode ?? (wasInDiffMode ? this.diffDisplayMode : 'overlay');
    this.applyDiffDisplayModeBuffers();
    this.rebuildGridAndAxes(Math.max(50, this.diffCombinedBounds.radius * 3));
    this.applyCameraBoundsUpdate(prevBounds, this.diffCombinedBounds, preserveCamera);
    this.resetMeasurementState();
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
    const prevBounds = this.getPreviousValidBounds();
    const fallback = this.diffCurrentMesh ?? this.currentMesh;
    this.releaseDiffBuffers();
    this.diffCurrentMesh = null;
    this.diffHeadMesh = null;
    this.diffUnchangedMesh = null;
    this.diffAddedMesh = null;
    this.diffRemovedMesh = null;
    this.diffCombinedBounds = null;
    this.diffComputationMode = 'overlay';
    this.diffFallbackReason = null;
    this.diffDisplayMode = 'overlay';
    this.diffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
    if (fallback) {
      this.currentMesh = fallback;
      this.uploadMeshBuffers(fallback);
      this.rebuildGridAndAxes(Math.max(50, fallback.bounds.radius * 3));
      this.applyCameraBoundsUpdate(prevBounds, fallback.bounds, true);
    }
    this.render();
  }

  private releaseDiffBuffers(): void {
    this.diffOverlayCurrentRes = this.deleteVaoResource(this.diffOverlayCurrentRes);
    this.diffOverlayHeadRes = this.deleteVaoResource(this.diffOverlayHeadRes);
    this.diffOverlayCurrentEdgeRes = this.deleteVaoResource(this.diffOverlayCurrentEdgeRes);
    this.diffOverlayHeadEdgeRes = this.deleteVaoResource(this.diffOverlayHeadEdgeRes);
    this.diffUnchangedRes = this.deleteVaoResource(this.diffUnchangedRes);
    this.diffAddedRes = this.deleteVaoResource(this.diffAddedRes);
    this.diffRemovedRes = this.deleteVaoResource(this.diffRemovedRes);
    this.diffUnchangedEdgeRes = this.deleteVaoResource(this.diffUnchangedEdgeRes);
    this.diffAddedEdgeRes = this.deleteVaoResource(this.diffAddedEdgeRes);
    this.diffRemovedEdgeRes = this.deleteVaoResource(this.diffRemovedEdgeRes);
    this.splitBeforeRes = this.deleteVaoResource(this.splitBeforeRes);
    this.splitBeforeEdgeRes = this.deleteVaoResource(this.splitBeforeEdgeRes);
    this.splitAfterRes = this.deleteVaoResource(this.splitAfterRes);
    this.splitAfterEdgeRes = this.deleteVaoResource(this.splitAfterEdgeRes);
  }

  private ensureSplitWipeBuffers(): void {
    if (
      !this.splitBeforeRes &&
      this.diffHeadMesh &&
      this.diffHeadMesh.positions.length >= 9
    ) {
      this.splitBeforeRes = this.createMeshVao(
        this.diffHeadMesh.positions,
        this.diffHeadMesh.normals,
        this.diffHeadMesh.colors
      );
      this.splitBeforeEdgeRes = this.createEdgeVao(this.diffHeadMesh.edgePositions);
    }
    if (
      this.splitWipeRightMode === 'after' &&
      !this.splitAfterRes &&
      this.diffCurrentMesh &&
      this.diffCurrentMesh.positions.length >= 9
    ) {
      this.splitAfterRes = this.createMeshVao(
        this.diffCurrentMesh.positions,
        this.diffCurrentMesh.normals,
        this.diffCurrentMesh.colors
      );
      this.splitAfterEdgeRes = this.createEdgeVao(this.diffCurrentMesh.edgePositions);
    }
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
      this.opaqueMeshRes = this.deleteVaoResource(this.opaqueMeshRes);
      this.translucentMeshRes = this.deleteVaoResource(this.translucentMeshRes);
      this.edgeRes = this.deleteVaoResource(this.edgeRes);
      this.currentMesh = this.diffCurrentMesh;

      if (this.diffComputationMode === 'csg3') {
        if (this.diffUnchangedMesh && this.diffUnchangedMesh.positions.length >= 9) {
          this.diffUnchangedRes = this.createMeshVao(
            this.diffUnchangedMesh.positions,
            this.diffUnchangedMesh.normals,
            this.diffUnchangedMesh.colors
          );
          this.diffUnchangedEdgeRes = this.createEdgeVao(this.diffUnchangedMesh.edgePositions);
        }
        if (this.diffAddedMesh && this.diffAddedMesh.positions.length >= 9) {
          this.diffAddedRes = this.createMeshVao(
            this.diffAddedMesh.positions,
            this.diffAddedMesh.normals,
            this.diffAddedMesh.colors
          );
          this.diffAddedEdgeRes = this.createEdgeVao(this.diffAddedMesh.edgePositions);
        }
        if (this.diffRemovedMesh && this.diffRemovedMesh.positions.length >= 9) {
          this.diffRemovedRes = this.createMeshVao(
            this.diffRemovedMesh.positions,
            this.diffRemovedMesh.normals,
            this.diffRemovedMesh.colors
          );
          this.diffRemovedEdgeRes = this.createEdgeVao(this.diffRemovedMesh.edgePositions);
        }
      } else {
        if (this.diffCurrentMesh.positions.length >= 9) {
          this.diffOverlayCurrentRes = this.createMeshVao(
            this.diffCurrentMesh.positions,
            this.diffCurrentMesh.normals,
            this.diffCurrentMesh.colors
          );
          this.diffOverlayCurrentEdgeRes = this.createEdgeVao(this.diffCurrentMesh.edgePositions);
        }
        if (this.diffHeadMesh.positions.length >= 9) {
          this.diffOverlayHeadRes = this.createMeshVao(
            this.diffHeadMesh.positions,
            this.diffHeadMesh.normals,
            this.diffHeadMesh.colors
          );
          this.diffOverlayHeadEdgeRes = this.createEdgeVao(this.diffHeadMesh.edgePositions);
        }
      }
    }
  }

  public setCameraPreset(preset: CameraPreset): void {
    this.cancelCameraTween();
    this.camera.setPreset(preset);
    const bounds = this.getActiveBounds();
    if (bounds) {
      this.camera.fitToBounds(bounds, this.getAspect());
    }
    this.render();
  }

  public fitToModel(): void {
    this.cancelCameraTween();
    const bounds = this.getActiveBounds();
    if (bounds) {
      this.camera.fitToBounds(bounds, this.getAspect());
      this.render();
    }
  }

  public getCameraAngles(): { theta: number; phi: number } {
    return { theta: this.camera.theta, phi: this.camera.phi };
  }

  public orbitBy(deltaXRad: number, deltaYRad: number): void {
    this.cancelCameraTween();
    this.camera.orbit(deltaXRad, deltaYRad);
    this.render();
  }

  public cancelCameraTween(): void {
    if (this.cameraTweenRaf !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.cameraTweenRaf);
      }
      this.cameraTweenRaf = null;
    }
  }

  /**
   * Smoothly animates camera orientation (theta, phi) via 180 ms cubic ease-out shortest-arc
   * interpolation while preserving user zoom and pan by default (`fit: false`).
   * Honors `prefers-reduced-motion: reduce` and runs requestAnimationFrame ONLY while active
   * (strictly 0% idle CPU).
   */
  public animateToAngles(
    targetTheta: number,
    targetPhi: number,
    options?: { fit?: boolean; durationMs?: number }
  ): void {
    this.cancelCameraTween();
    const clampedTargetPhi = Math.max(
      VIEWCUBE_POLE_EPS,
      Math.min(Math.PI - VIEWCUBE_POLE_EPS, targetPhi)
    );
    const shouldFit = Boolean(options?.fit);
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const canAnimate = typeof requestAnimationFrame === 'function';
    const rawDuration = options?.durationMs ?? 180;
    const durationMs = prefersReduced || !canAnimate || rawDuration <= 0 ? 0 : rawDuration;

    const startTheta = this.camera.theta;
    const startPhi = this.camera.phi;
    const deltaTheta = vcShortestAngleDelta(startTheta, targetTheta);
    const deltaPhi = clampedTargetPhi - startPhi;

    const startTarget: Vec3 = [this.camera.target[0], this.camera.target[1], this.camera.target[2]];
    const startDistance = this.camera.distance;
    let endTarget: Vec3 = startTarget;
    let endDistance = startDistance;

    if (shouldFit) {
      const bounds = this.getActiveBounds();
      if (bounds) {
        const scratchCam = new OrbitCamera();
        scratchCam.fovYRad = this.camera.fovYRad;
        scratchCam.projection = this.camera.projection;
        scratchCam.fitToBounds(bounds, this.getAspect());
        endTarget = [scratchCam.target[0], scratchCam.target[1], scratchCam.target[2]];
        endDistance = scratchCam.distance;
        this.camera.modelRadius = scratchCam.modelRadius;
      }
    }

    if (durationMs <= 0) {
      this.camera.theta = startTheta + deltaTheta;
      this.camera.phi = clampedTargetPhi;
      this.camera.target = [endTarget[0], endTarget[1], endTarget[2]];
      this.camera.distance = endDistance;
      this.render();
      return;
    }

    let startTime: number | null = null;

    const step = (now: number): void => {
      if (startTime === null) {
        startTime = now;
      }
      const elapsed = Math.max(0, now - startTime);
      const raw = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - raw, 3);
      this.camera.theta = startTheta + deltaTheta * eased;
      this.camera.phi = startPhi + deltaPhi * eased;
      this.camera.target = [
        startTarget[0] + (endTarget[0] - startTarget[0]) * eased,
        startTarget[1] + (endTarget[1] - startTarget[1]) * eased,
        startTarget[2] + (endTarget[2] - startTarget[2]) * eased,
      ];
      this.camera.distance = startDistance + (endDistance - startDistance) * eased;
      this.render();
      if (raw < 1) {
        this.cameraTweenRaf = requestAnimationFrame(step);
      } else {
        this.cameraTweenRaf = null;
      }
    };

    this.cameraTweenRaf = requestAnimationFrame(step);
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
    return this.xrayMode;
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

  public setOnMeasureHover(cb: ((hover: MeasureHoverState | null) => void) | undefined): void {
    this.onMeasureHover = cb;
  }

  public setMeasureMode(enabled: boolean, clearExisting = true): void {
    this.measureMode = enabled;
    this.canvas.style.cursor = this.measureMode || this.pinMode ? 'crosshair' : 'grab';
    if (!enabled) {
      this.clearMeasureHover(true);
      if (clearExisting) {
        this.clearMeasurement();
      }
    } else {
      this.measurement = {
        ...this.measurement,
        mode: this.measureSubMode,
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
        highPolyHoverDisabled: this.isHighPolyHoverCapped(),
      };
      this.onMeasurementChange?.(this.measurement);
    }
  }

  public setMeasureSubMode(mode: MeasureSubMode): void {
    if (this.measureSubMode === mode) return;
    this.measureSubMode = mode;
    this.resetMeasurementState();
    this.render();
  }

  public getMeasureSubMode(): MeasureSubMode {
    return this.measureSubMode;
  }

  public setMeasureUnit(unit: MeasureUnit): void {
    if (this.measureUnit === unit) return;
    this.measureUnit = unit;
    if (this.measureMode) {
      this.emitMeasureOverlayFrame();
    }
  }

  public setMeasureAxisLock(axis: MeasureAxisLock): void {
    if (this.measureAxisLock === axis) return;
    this.measureAxisLock = axis;
    if (this.measureSubMode === '2pt' && this.measurement.p1 && this.measurement.p2Raw) {
      const p1 = this.measurement.p1;
      const p2Raw = this.measurement.p2Raw;
      const locked = applyAxisLock(p1, p2Raw, axis);
      let radiusResult = null;
      let circlePairSpacing = null;
      let faceAngle = null;
      if (axis === 'free') {
        const c1 = this.measurement.circle1 ?? null;
        const c2 = this.measurement.circle2 ?? null;
        radiusResult = detectCircleRadiusMeasurement(
          this.measurement.snap1 ?? null,
          c1,
          this.measurement.snap2 ?? null,
          c2
        );
        circlePairSpacing = !radiusResult && c1 && c2 ? computeCirclePairSpacing(c1, c2) : null;
        const n1 = this.measurement.normal1 ?? null;
        const n2 = this.measurement.normal2 ?? null;
        faceAngle = n1 && n2 ? computeFaceAngleAndClearance(p1, n1, p2Raw, n2) : null;
      }
      this.measurement = {
        ...this.measurement,
        axisLock: axis,
        p2: locked.p2Effective,
        distance: radiusResult ? radiusResult.radius : locked.distance,
        radiusResult,
        circlePairSpacing,
        faceAngle,
      };
      this.rebuildMeasurementBuffers();
      this.onMeasurementChange?.(this.measurement);
      this.render();
    } else {
      this.measurement = { ...this.measurement, axisLock: axis };
      this.onMeasurementChange?.(this.measurement);
    }
  }

  public getMeasureAxisLock(): MeasureAxisLock {
    return this.measureAxisLock;
  }

  public setMeasureSnapEnabled(enabled: boolean): void {
    this.measureSnapEnabled = enabled;
    this.measurement = { ...this.measurement, snapEnabled: enabled };
    this.onMeasurementChange?.(this.measurement);
  }

  public getMeasureSnapEnabled(): boolean {
    return this.measureSnapEnabled;
  }

  public setShowDeltaGuides(show: boolean): void {
    this.showDeltaGuides = show;
    this.rebuildMeasurementBuffers();
    this.render();
  }

  public getShowDeltaGuides(): boolean {
    return this.showDeltaGuides;
  }

  public getMeasurementState(): MeasurementState {
    return this.measurement;
  }

  public clearMeasurement(): void {
    this.resetMeasurementState();
    this.render();
  }

  public setKeptMeasurements(items: KeptMeasurement[]): void {
    this.keptMeasurements = items.filter((item) => !item.is2d);
    this.rebuildKeptMeasurementBuffers();
    this.render();
  }

  public setMeasureOverlayCallback(cb?: (frame: MeasureOverlayFrame | null) => void): void {
    this.onMeasureOverlayFrame = cb;
  }

  public getMeasureVisualSettings(): MeasureVisualSettings {
    return {
      ...this.measureVisualSettings,
      filters: { ...this.measureVisualSettings.filters },
    };
  }

  public setMeasureVisualSettings(partial: Partial<MeasureVisualSettings>): void {
    const nextFilters = partial.filters
      ? { ...this.measureVisualSettings.filters, ...partial.filters }
      : this.measureVisualSettings.filters;
    this.measureVisualSettings = {
      ...this.measureVisualSettings,
      ...partial,
      filters: nextFilters,
    };
    this.rebuildAnglePlaneBuffers();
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

  private attachLazyBvhs(candidates: readonly PickableMeshCandidate[]): PickableMeshCandidate[] {
    return candidates.map((c) => {
      const cache = this.getMeshMeasureCache(c.mesh);
      return cache.bvh ? { ...c, bvh: cache.bvh } : c;
    });
  }

  public pickSurface(clientX: number, clientY: number): SurfacePickResult | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const normX = (clientX - rect.left) / rect.width;
    const isSplitSingleSide =
      this.isDiffMode() &&
      this.diffDisplayMode === 'overlay' &&
      this.splitWipeEnabled &&
      (normX < this.splitWipeRatio || this.splitWipeRightMode === 'after');
    const preferDeltaOverUnchanged =
      !isSplitSingleSide &&
      this.xrayMode &&
      this.isDiffMode() &&
      this.diffDisplayMode === 'overlay';
    const candidates = this.getActivePickCandidates(normX);

    if (candidates.length === 0) {
      return null;
    }
    const ndcX = normX * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const ray = this.camera.screenToRay(ndcX, ndcY, this.getAspect());
    if (!ray) {
      return null;
    }

    const withBvh = this.measureMode || this.pinMode ? this.attachLazyBvhs(candidates) : candidates;
    return pickRayAcrossMeshes(ray, withBvh, preferDeltaOverUnchanged);
  }

  /**
   * Picks the target mesh for Wall-Thickness probing:
   * In 3-way Diff mode, probes `diffCurrentMesh` (After) exclusively so internal
   * CSG seam faces and removed ghosts never corrupt physical wall thickness.
   */
  private pickWallTarget(
    clientX: number,
    clientY: number
  ): { pick: SurfacePickResult; sourceLabel: string | null } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const normX = (clientX - rect.left) / rect.width;
    const ndcX = normX * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const ray = this.camera.screenToRay(ndcX, ndcY, this.getAspect());
    if (!ray) return null;

    if (this.isDiffMode()) {
      const useHead =
        this.diffDisplayMode === 'head' ||
        (this.diffDisplayMode === 'overlay' &&
          this.splitWipeEnabled &&
          normX < this.splitWipeRatio);
      const targetMesh = useHead ? this.diffHeadMesh : this.diffCurrentMesh;
      const sourceLabel = useHead ? 'Before' : 'After';
      if (!targetMesh || targetMesh.positions.length < 9) return null;
      const withBvh = this.attachLazyBvhs([{ mesh: targetMesh }]);
      const pick = pickRayAcrossMeshes(ray, withBvh, false);
      return pick ? { pick, sourceLabel } : null;
    }

    if (!this.currentMesh || this.currentMesh.positions.length < 9) return null;
    const withBvh = this.attachLazyBvhs([{ mesh: this.currentMesh }]);
    const pick = pickRayAcrossMeshes(ray, withBvh, false);
    return pick ? { pick, sourceLabel: null } : null;
  }

  public isPointOccluded(
    point: Vec3,
    normal: Vec3,
    runRaycast = true,
    bypassInXRay = true
  ): boolean {
    const activeXRayBypass = bypassInXRay && this.isXRayActive();
    return isPointOccludedAcrossMeshes(
      point,
      normal,
      this.camera.getPosition(),
      this.getActivePickCandidates(),
      this.camera.projection,
      this.camera.target,
      runRaycast,
      activeXRayBypass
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
    maxWidth = SNAPSHOT_MAX_WIDTH,
    measureCallouts: readonly VisibleMeasurementCallout[] = []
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

    const placedPinCenters: Array<{ x: number; y: number }> = [];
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
        placedPinCenters.push({ x: tag.x, y: tag.y });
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

    // Composite kept measurement pills (M1..M5) with collision avoidance against #1..#N Spatial Pins
    if (measureCallouts.length > 0) {
      const fontPx = Math.max(11, Math.min(14, Math.round(width * 0.012)));
      ctx.font = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const pillH = Math.round(fontPx * 1.7);

      for (const mc of measureCallouts) {
        const text = `${mc.id}: ${mc.label}`;
        const pillW = Math.max(54, Math.round(ctx.measureText(text).width + 14));
        let mx = Math.max(pillW / 2 + 6, Math.min(width - pillW / 2 - 6, mc.normX * width));
        let my = Math.max(pillH / 2 + 6, Math.min(height - pillH / 2 - 6, mc.normY * height));

        // Offset downward if colliding with any Spatial Pin badge
        for (const pc of placedPinCenters) {
          if (Math.hypot(mx - pc.x, my - pc.y) < pillH + 14) {
            my = Math.min(height - pillH / 2 - 6, my + pillH + 12);
          }
        }
        placedPinCenters.push({ x: mx, y: my });

        ctx.save();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.fillRect(mx - pillW / 2, my - pillH / 2, pillW, pillH);
        ctx.strokeRect(mx - pillW / 2, my - pillH / 2, pillW, pillH);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(text, mx, my + 0.5);
        ctx.restore();
      }
    }

    return offscreen.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  }

  public resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const rawDpr =
      typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? window.devicePixelRatio
        : 1;
    const dpr = Math.min(rawDpr || 1, 2);
    const width = Math.max(1, Math.floor(rect.width * dpr));
    const height = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.render();
  }

  private drawXRayDiffChannel(
    res: VaoResource,
    solidRgba: readonly [number, number, number, number],
    xrayPalette: XRayPalette
  ): void {
    const gl = this.gl;
    gl.uniform4f(
      this.meshUniforms.uMeshColorOverride,
      solidRgba[0],
      solidRgba[1],
      solidRgba[2],
      solidRgba[3]
    );
    gl.uniform3f(
      this.meshUniforms.uXRayRimColor,
      xrayPalette.rimColor[0],
      xrayPalette.rimColor[1],
      xrayPalette.rimColor[2]
    );
    gl.uniform1f(this.meshUniforms.uXRayAlpha, xrayPalette.baseAlpha);
    gl.uniform1f(this.meshUniforms.uXRayRimAlpha, xrayPalette.rimAlpha);
    gl.depthMask(false);
    gl.bindVertexArray(res.vao);
    gl.drawArrays(gl.TRIANGLES, 0, res.vertexCount);
  }

  public render(): void {
    const gl = this.gl;
    if (this.contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      return;
    }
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

    // 2. Solid / X-Ray / Diff / Split Wipe 3D mesh & optional edge pass
    const isDiffOverlayPass = this.isDiffMode() && this.diffDisplayMode === 'overlay';
    const activeXRay = this.xrayMode;
    const isSplitWipePass = isDiffOverlayPass && this.splitWipeEnabled;

    if (isSplitWipePass) {
      this.ensureSplitWipeBuffers();
    }

    const hasMeshToDraw =
      (this.opaqueMeshRes !== null && this.opaqueMeshRes.vertexCount > 0) ||
      (this.translucentMeshRes !== null && this.translucentMeshRes.vertexCount > 0) ||
      (this.diffOverlayCurrentRes !== null && this.diffOverlayCurrentRes.vertexCount > 0) ||
      (this.diffOverlayHeadRes !== null && this.diffOverlayHeadRes.vertexCount > 0) ||
      (this.diffUnchangedRes !== null && this.diffUnchangedRes.vertexCount > 0) ||
      (this.diffAddedRes !== null && this.diffAddedRes.vertexCount > 0) ||
      (this.diffRemovedRes !== null && this.diffRemovedRes.vertexCount > 0) ||
      (isSplitWipePass && this.splitBeforeRes !== null && this.splitBeforeRes.vertexCount > 0) ||
      (isSplitWipePass && this.splitAfterRes !== null && this.splitAfterRes.vertexCount > 0);

    const drawSingleCleanMesh = (
      meshRes: VaoResource | null,
      edgeRes: VaoResource | null
    ): void => {
      if (meshRes && meshRes.vertexCount > 0) {
        gl.useProgram(this.meshProgram);
        gl.uniform1i(this.meshUniforms.uPassMode, 0);
        gl.uniform1i(this.meshUniforms.uXRayMode, activeXRay ? 1 : 0);
        gl.uniform3f(
          this.meshUniforms.uXRayRimColor,
          this.xrayRimColor[0],
          this.xrayRimColor[1],
          this.xrayRimColor[2]
        );
        gl.uniform1f(this.meshUniforms.uXRayAlpha, this.xrayAlpha);
        gl.uniform1f(this.meshUniforms.uXRayRimAlpha, this.xrayRimAlpha);
        gl.uniform4f(this.meshUniforms.uMeshColorOverride, 0.0, 0.0, 0.0, 0.0);
        if (this.showWireframe && !activeXRay) {
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(1.0, 1.0);
        } else {
          gl.disable(gl.POLYGON_OFFSET_FILL);
        }
        gl.depthMask(!activeXRay);
        gl.bindVertexArray(meshRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, meshRes.vertexCount);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.depthMask(true);
      }
      if (this.showWireframe && edgeRes && edgeRes.vertexCount > 0) {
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
        gl.bindVertexArray(edgeRes.vao);
        gl.drawArrays(gl.LINES, 0, edgeRes.vertexCount);
      }
    };

    const drawDiffOverlayMeshes = (): void => {
      gl.useProgram(this.meshProgram);
      gl.uniform1i(this.meshUniforms.uPassMode, 1);
      gl.uniform1i(this.meshUniforms.uXRayMode, activeXRay ? 1 : 0);
      gl.uniform3f(
        this.meshUniforms.uXRayRimColor,
        this.xrayRimColor[0],
        this.xrayRimColor[1],
        this.xrayRimColor[2]
      );
      gl.uniform1f(this.meshUniforms.uXRayAlpha, this.xrayAlpha);
      gl.uniform1f(this.meshUniforms.uXRayRimAlpha, this.xrayRimAlpha);
      gl.uniform4f(this.meshUniforms.uMeshColorOverride, 0.0, 0.0, 0.0, 0.0);

      if (this.diffComputationMode === 'csg3') {
        if (!activeXRay) {
          // 3-Way Solid Diff: unchanged (slate) -> added (emerald) -> removed (ghost red)
          if (
            this.diffLayerVisibility.unchanged &&
            this.diffUnchangedRes &&
            this.diffUnchangedRes.vertexCount > 0
          ) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            const offset = this.showWireframe ? 2.0 : 1.0;
            gl.polygonOffset(offset, offset);
            const c = this.diffSolidPalette.unchanged;
            gl.uniform4f(this.meshUniforms.uMeshColorOverride, c[0], c[1], c[2], c[3]);
            gl.depthMask(true);
            gl.bindVertexArray(this.diffUnchangedRes.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.diffUnchangedRes.vertexCount);
          }

          if (
            this.diffLayerVisibility.added &&
            this.diffAddedRes &&
            this.diffAddedRes.vertexCount > 0
          ) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            const offset = this.showWireframe ? 1.5 : 0.5;
            gl.polygonOffset(offset, offset);
            const c = this.diffSolidPalette.added;
            gl.uniform4f(this.meshUniforms.uMeshColorOverride, c[0], c[1], c[2], c[3]);
            gl.depthMask(true);
            gl.bindVertexArray(this.diffAddedRes.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.diffAddedRes.vertexCount);
          }

          if (
            this.diffLayerVisibility.removed &&
            this.diffRemovedRes &&
            this.diffRemovedRes.vertexCount > 0
          ) {
            if (this.showWireframe) {
              gl.enable(gl.POLYGON_OFFSET_FILL);
              gl.polygonOffset(1.0, 1.0);
            } else {
              gl.disable(gl.POLYGON_OFFSET_FILL);
            }
            const c = this.diffSolidPalette.removed;
            gl.uniform4f(this.meshUniforms.uMeshColorOverride, c[0], c[1], c[2], c[3]);
            gl.depthMask(false);
            gl.bindVertexArray(this.diffRemovedRes.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.diffRemovedRes.vertexCount);
            gl.depthMask(true);
          }
        } else {
          // 3-Way X-Ray Diff: unchanged (neutral glass) -> removed (crimson) -> added (emerald)
          gl.disable(gl.POLYGON_OFFSET_FILL);
          if (
            this.diffLayerVisibility.unchanged &&
            this.diffUnchangedRes &&
            this.diffUnchangedRes.vertexCount > 0
          ) {
            this.drawXRayDiffChannel(
              this.diffUnchangedRes,
              this.diffSolidPalette.unchanged,
              this.diffXRayPalettes.unchanged
            );
          }
          if (
            this.diffLayerVisibility.removed &&
            this.diffRemovedRes &&
            this.diffRemovedRes.vertexCount > 0
          ) {
            this.drawXRayDiffChannel(
              this.diffRemovedRes,
              this.diffSolidPalette.removed,
              this.diffXRayPalettes.removed
            );
          }
          if (
            this.diffLayerVisibility.added &&
            this.diffAddedRes &&
            this.diffAddedRes.vertexCount > 0
          ) {
            this.drawXRayDiffChannel(
              this.diffAddedRes,
              this.diffSolidPalette.added,
              this.diffXRayPalettes.added
            );
          }
          gl.depthMask(true);
        }
      } else {
        // 2-Mesh Overlay Diff (instant slider drag / legacy diff_openscad / non-manifold fallback)
        if (!activeXRay) {
          if (
            this.diffLayerVisibility.added &&
            this.diffOverlayCurrentRes &&
            this.diffOverlayCurrentRes.vertexCount > 0
          ) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            const offset = this.showWireframe ? 2.0 : 1.0;
            gl.polygonOffset(offset, offset);
            const c = this.diffSolidPalette.added;
            gl.uniform4f(this.meshUniforms.uMeshColorOverride, c[0], c[1], c[2], 0.86);
            gl.depthMask(true);
            gl.bindVertexArray(this.diffOverlayCurrentRes.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.diffOverlayCurrentRes.vertexCount);
          }

          if (
            this.diffLayerVisibility.removed &&
            this.diffOverlayHeadRes &&
            this.diffOverlayHeadRes.vertexCount > 0
          ) {
            if (this.showWireframe) {
              gl.enable(gl.POLYGON_OFFSET_FILL);
              gl.polygonOffset(1.0, 1.0);
            } else {
              gl.disable(gl.POLYGON_OFFSET_FILL);
            }
            const c = this.diffSolidPalette.removed;
            gl.uniform4f(this.meshUniforms.uMeshColorOverride, c[0], c[1], c[2], c[3]);
            gl.depthMask(false);
            gl.bindVertexArray(this.diffOverlayHeadRes.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.diffOverlayHeadRes.vertexCount);
            gl.depthMask(true);
          }
        } else {
          // 2-Mesh X-Ray Diff: head (removed crimson) -> current (added emerald)
          gl.disable(gl.POLYGON_OFFSET_FILL);
          if (
            this.diffLayerVisibility.removed &&
            this.diffOverlayHeadRes &&
            this.diffOverlayHeadRes.vertexCount > 0
          ) {
            this.drawXRayDiffChannel(
              this.diffOverlayHeadRes,
              this.diffSolidPalette.removed,
              this.diffXRayPalettes.removed
            );
          }
          if (
            this.diffLayerVisibility.added &&
            this.diffOverlayCurrentRes &&
            this.diffOverlayCurrentRes.vertexCount > 0
          ) {
            this.drawXRayDiffChannel(
              this.diffOverlayCurrentRes,
              this.diffSolidPalette.added,
              this.diffXRayPalettes.added
            );
          }
          gl.depthMask(true);
        }
      }

      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.depthMask(true);
    };

    const drawDiffOverlayEdges = (): void => {
      const edgePasses: Array<{ res: VaoResource; rgb: readonly [number, number, number]; alpha: number }> = [];
      if (this.diffComputationMode === 'csg3') {
        if (
          this.diffLayerVisibility.unchanged &&
          this.diffUnchangedEdgeRes &&
          this.diffUnchangedEdgeRes.vertexCount > 0
        ) {
          edgePasses.push({
            res: this.diffUnchangedEdgeRes,
            rgb: this.diffSolidPalette.unchangedEdge,
            alpha: activeXRay ? 0.45 : 0.72,
          });
        }
        if (
          this.diffLayerVisibility.removed &&
          this.diffRemovedEdgeRes &&
          this.diffRemovedEdgeRes.vertexCount > 0
        ) {
          edgePasses.push({
            res: this.diffRemovedEdgeRes,
            rgb: this.diffSolidPalette.removedEdge,
            alpha: activeXRay ? 0.62 : 0.58,
          });
        }
        if (
          this.diffLayerVisibility.added &&
          this.diffAddedEdgeRes &&
          this.diffAddedEdgeRes.vertexCount > 0
        ) {
          edgePasses.push({
            res: this.diffAddedEdgeRes,
            rgb: this.diffSolidPalette.addedEdge,
            alpha: activeXRay ? 0.68 : 0.8,
          });
        }
      } else {
        if (
          this.diffLayerVisibility.removed &&
          this.diffOverlayHeadEdgeRes &&
          this.diffOverlayHeadEdgeRes.vertexCount > 0
        ) {
          edgePasses.push({
            res: this.diffOverlayHeadEdgeRes,
            rgb: this.diffSolidPalette.removedEdge,
            alpha: activeXRay ? 0.62 : 0.58,
          });
        }
        if (
          this.diffLayerVisibility.added &&
          this.diffOverlayCurrentEdgeRes &&
          this.diffOverlayCurrentEdgeRes.vertexCount > 0
        ) {
          edgePasses.push({
            res: this.diffOverlayCurrentEdgeRes,
            rgb: this.diffSolidPalette.addedEdge,
            alpha: activeXRay ? 0.68 : 0.8,
          });
        }
      }

      if (edgePasses.length > 0) {
        gl.useProgram(this.lineProgram);
        gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
        gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
        for (const pass of edgePasses) {
          gl.uniform4f(
            this.lineUniforms.uColorOverride,
            pass.rgb[0],
            pass.rgb[1],
            pass.rgb[2],
            pass.alpha
          );
          gl.bindVertexArray(pass.res.vao);
          gl.drawArrays(gl.LINES, 0, pass.res.vertexCount);
        }
      }
    };

    if (hasMeshToDraw) {
      gl.useProgram(this.meshProgram);
      gl.uniformMatrix4fv(this.meshUniforms.uViewProj, false, viewProj);
      const camPos = this.camera.getPosition();
      const viewDir = vec3Normalize(vec3Sub(camPos, this.camera.target));
      const isOrtho = this.camera.projection === 'orthographic' ? 1 : 0;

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
      gl.uniform1f(this.meshUniforms.uXRayRimAlpha, this.xrayRimAlpha);
      gl.uniform4f(this.meshUniforms.uMeshColorOverride, 0.0, 0.0, 0.0, 0.0);

      if (!isDiffOverlayPass) {
        if (this.showWireframe && !activeXRay) {
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(1.0, 1.0);
        } else {
          gl.disable(gl.POLYGON_OFFSET_FILL);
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

        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.depthMask(true);
      } else if (isSplitWipePass && typeof gl.scissor === 'function') {
        const w = Math.max(1, this.canvas.width);
        const h = Math.max(1, this.canvas.height);
        const splitPx = Math.max(0, Math.min(w, Math.round(w * this.splitWipeRatio)));
        try {
          gl.enable(gl.SCISSOR_TEST);
          // Left half: Before (Base) model cleanly shaded
          if (splitPx > 0) {
            gl.scissor(0, 0, splitPx, h);
            drawSingleCleanMesh(this.splitBeforeRes, this.splitBeforeEdgeRes);
          }
          // Right half: either clean After model or 3-way CSG / X-Ray Diff
          const rightWidth = Math.max(0, w - splitPx);
          if (rightWidth > 0) {
            gl.scissor(splitPx, 0, rightWidth, h);
            if (this.splitWipeRightMode === 'after') {
              drawSingleCleanMesh(this.splitAfterRes, this.splitAfterEdgeRes);
            } else {
              drawDiffOverlayMeshes();
              if (this.showWireframe) {
                drawDiffOverlayEdges();
              }
            }
          }
        } finally {
          gl.disable(gl.SCISSOR_TEST);
          gl.disable(gl.POLYGON_OFFSET_FILL);
          gl.depthMask(true);
        }
      } else {
        drawDiffOverlayMeshes();
      }
    }

    // 3. Optional theme-adaptive wireframe / edges overlay (for non-split passes; split pass draws per-half edges inside scissor)
    if (this.showWireframe && !isSplitWipePass) {
      if (!isDiffOverlayPass) {
        if (this.edgeRes && this.edgeRes.vertexCount > 0) {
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
      } else {
        drawDiffOverlayEdges();
      }
    }

    // 3b. Mark 7 Depth-Tested 3D Angle Plane Surface + Intersection Seams (gl.DEPTH_TEST active!)
    if (
      this.measureMode &&
      this.measureVisualSettings.showAnglePlane &&
      this.anglePlaneTriRes
    ) {
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.useProgram(this.lineProgram);
      gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
      gl.uniform1f(this.lineUniforms.uPointSize, 1.0);

      // Subtle ghost pass where the plane continues BEHIND solid geometry
      gl.depthFunc(gl.GREATER);
      gl.uniform4f(
        this.lineUniforms.uColorOverride,
        this.isLightTheme ? 0.05 : 0.22,
        this.isLightTheme ? 0.55 : 0.74,
        this.isLightTheme ? 0.85 : 0.97,
        this.isLightTheme ? 0.06 : 0.07
      );
      gl.bindVertexArray(this.anglePlaneTriRes.vao);
      gl.drawArrays(gl.TRIANGLES, 0, this.anglePlaneTriRes.vertexCount);

      // Main visible plane pass IN FRONT OF geometry (cleanly clipped by bosses & walls)
      gl.depthFunc(gl.LEQUAL);
      gl.uniform4f(
        this.lineUniforms.uColorOverride,
        this.isLightTheme ? 0.05 : 0.22,
        this.isLightTheme ? 0.62 : 0.74,
        this.isLightTheme ? 0.92 : 0.97,
        this.isLightTheme ? 0.22 : 0.26
      );
      gl.bindVertexArray(this.anglePlaneTriRes.vao);
      gl.drawArrays(gl.TRIANGLES, 0, this.anglePlaneTriRes.vertexCount);

      if (this.anglePlaneGridRes) {
        gl.uniform4f(
          this.lineUniforms.uColorOverride,
          this.isLightTheme ? 0.01 : 0.56,
          this.isLightTheme ? 0.45 : 0.88,
          this.isLightTheme ? 0.72 : 1.0,
          0.44
        );
        gl.bindVertexArray(this.anglePlaneGridRes.vao);
        gl.drawArrays(gl.LINES, 0, this.anglePlaneGridRes.vertexCount);
      }

      if (this.anglePlaneSectorRes) {
        gl.uniform4f(this.lineUniforms.uColorOverride, 0.96, 0.62, 0.04, 0.36);
        gl.bindVertexArray(this.anglePlaneSectorRes.vao);
        gl.drawArrays(gl.TRIANGLES, 0, this.anglePlaneSectorRes.vertexCount);
      }

      if (this.anglePlaneSeamRes) {
        gl.uniform4f(this.lineUniforms.uColorOverride, 0.0, 0.92, 1.0, 0.95);
        gl.bindVertexArray(this.anglePlaneSeamRes.vao);
        gl.drawArrays(gl.LINES, 0, this.anglePlaneSeamRes.vertexCount);
      }

      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    // 4. Measurement overlay (rendered on top of depth buffer with per-vertex colors)
    if (this.measurement.p1 || this.measureHoverLineRes || this.keptMeasureLineRes) {
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(this.lineProgram);
      gl.uniformMatrix4fv(this.lineUniforms.uViewProj, false, viewProj);
      gl.uniform4f(this.lineUniforms.uColorOverride, 0.0, 0.0, 0.0, 0.0);
      if (this.keptMeasureLineRes) {
        gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
        gl.bindVertexArray(this.keptMeasureLineRes.vao);
        gl.drawArrays(gl.LINES, 0, this.keptMeasureLineRes.vertexCount);
      }
      if (this.measureHoverLineRes) {
        gl.uniform1f(this.lineUniforms.uPointSize, 1.0);
        gl.bindVertexArray(this.measureHoverLineRes.vao);
        gl.drawArrays(gl.LINES, 0, this.measureHoverLineRes.vertexCount);
      }
      if (this.measureLineRes) {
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
    this.emitMeasureOverlayFrame();
    this.onCameraChange?.();
  }

  public dispose(): void {
    this.inputAbort.abort();
    this.cancelCameraTween();
    this.clearMeasureHover(false);
    const gl = this.gl;
    this.opaqueMeshRes = this.deleteVaoResource(this.opaqueMeshRes);
    this.translucentMeshRes = this.deleteVaoResource(this.translucentMeshRes);
    this.releaseDiffBuffers();
    this.edgeRes = this.deleteVaoResource(this.edgeRes);
    this.gridRes = this.deleteVaoResource(this.gridRes);
    this.axesRes = this.deleteVaoResource(this.axesRes);
    this.measureLineRes = this.deleteVaoResource(this.measureLineRes);
    this.measurePointRes = this.deleteVaoResource(this.measurePointRes);
    this.measureHoverLineRes = this.deleteVaoResource(this.measureHoverLineRes);
    this.keptMeasureLineRes = this.deleteVaoResource(this.keptMeasureLineRes);
    this.anglePlaneTriRes = this.deleteVaoResource(this.anglePlaneTriRes);
    this.anglePlaneGridRes = this.deleteVaoResource(this.anglePlaneGridRes);
    this.anglePlaneSectorRes = this.deleteVaoResource(this.anglePlaneSectorRes);
    this.anglePlaneSeamRes = this.deleteVaoResource(this.anglePlaneSeamRes);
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
  ): VaoResource | null {
    const gl = this.gl;
    if (this.contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      return null;
    }
    const vao = gl.createVertexArray();
    if (!vao) return null;
    const buffers: WebGLBuffer[] = [];
    const cleanup = (): null => {
      gl.bindVertexArray(null);
      gl.deleteVertexArray(vao);
      for (const b of buffers) gl.deleteBuffer(b);
      return null;
    };
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer();
    if (!posBuf) return cleanup();
    buffers.push(posBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer();
    if (!normBuf) return cleanup();
    buffers.push(normBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const colorBuf = gl.createBuffer();
    if (!colorBuf) return cleanup();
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
    this.edgeRes = this.createEdgeVao(mesh.edgePositions);
  }

  private createEdgeVao(edgePositions: Float32Array): VaoResource | null {
    const edgeVertCount = Math.floor(edgePositions.length / 3);
    if (edgeVertCount < 2) {
      return null;
    }
    const edgeColors = new Float32Array(edgeVertCount * 4);
    for (let i = 0; i < edgeVertCount; i++) {
      const base = i * 4;
      edgeColors[base] = 0.08;
      edgeColors[base + 1] = 0.08;
      edgeColors[base + 2] = 0.1;
      edgeColors[base + 3] = 0.65;
    }
    return this.createColoredLineVao(edgePositions, edgeColors);
  }

  private createColoredLineVao(positions: Float32Array, colors: Float32Array): VaoResource | null {
    const gl = this.gl;
    if (this.contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      return null;
    }
    const vao = gl.createVertexArray();
    if (!vao) return null;
    const buffers: WebGLBuffer[] = [];
    const cleanup = (): null => {
      gl.bindVertexArray(null);
      gl.deleteVertexArray(vao);
      for (const b of buffers) gl.deleteBuffer(b);
      return null;
    };
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer();
    if (!posBuf) return cleanup();
    buffers.push(posBuf);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const colBuf = gl.createBuffer();
    if (!colBuf) return cleanup();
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

  private pushLineSeg(
    pos: number[],
    col: number[],
    a: Vec3,
    b: Vec3,
    cA: readonly [number, number, number, number],
    cB?: readonly [number, number, number, number]
  ): void {
    const endCol = cB ?? cA;
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    col.push(cA[0], cA[1], cA[2], cA[3], endCol[0], endCol[1], endCol[2], endCol[3]);
  }

  private pushCircleRim(
    pos: number[],
    col: number[],
    circle: DetectedCircleFeature,
    rgba: readonly [number, number, number, number]
  ): void {
    const rim = circle.rimPoints;
    if (rim.length < 3) return;
    for (let i = 0; i < rim.length; i++) {
      this.pushLineSeg(pos, col, rim[i], rim[(i + 1) % rim.length], rgba);
    }
  }

  private projectWorldPointToCss(
    point: Vec3,
    cachedRect?: { width: number; height: number },
    cachedVp?: Float32Array
  ): { x: number; y: number } | null {
    const rect = cachedRect ?? this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const vp = cachedVp ?? this.getViewProjectionMatrix();
    const x = point[0], y = point[1], z = point[2];
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
    const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
    const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    if (!Number.isFinite(cw) || cw <= 1e-6) return null;
    const ndcZ = cz / cw;
    if (!Number.isFinite(ndcZ) || ndcZ < -1 || ndcZ > 1) return null;
    const ndcX = cx / cw;
    const ndcY = cy / cw;
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
    return {
      x: (ndcX * 0.5 + 0.5) * rect.width,
      y: (0.5 - ndcY * 0.5) * rect.height,
    };
  }

  private rebuildMeasurementBuffers(): void {
    this.measureLineRes = this.deleteVaoResource(this.measureLineRes);
    this.measurePointRes = this.deleteVaoResource(this.measurePointRes);

    const { p1, p2, p2Raw, mode, circle1, circle2 } = this.measurement;
    if (!p1) {
      return;
    }

    const light = this.isLightTheme;
    const colP1: [number, number, number, number] = light
      ? [0.01, 0.52, 0.78, 1.0]
      : [0.0, 0.9, 1.0, 1.0];
    const colP2: [number, number, number, number] = light
      ? [0.85, 0.35, 0.02, 1.0]
      : [1.0, 0.55, 0.1, 1.0];
    const colWall: [number, number, number, number] = light
      ? [0.78, 0.12, 0.45, 1.0]
      : [1.0, 0.35, 0.75, 1.0];
    const colCircle: [number, number, number, number] = light
      ? [0.02, 0.58, 0.42, 0.95]
      : [0.2, 0.95, 0.75, 0.95];
    const colX: [number, number, number, number] = light
      ? [0.86, 0.15, 0.15, 0.85]
      : [0.97, 0.44, 0.44, 0.85];
    const colY: [number, number, number, number] = light
      ? [0.09, 0.64, 0.29, 0.85]
      : [0.29, 0.87, 0.5, 0.85];
    const colZ: [number, number, number, number] = light
      ? [0.15, 0.39, 0.92, 0.85]
      : [0.38, 0.65, 0.98, 0.85];
    const colWitness: [number, number, number, number] = light
      ? [0.06, 0.09, 0.16, 0.55]
      : [0.85, 0.9, 0.98, 0.55];

    const pts = p2 ? new Float32Array([...p1, ...p2]) : new Float32Array([...p1]);
    const ptCols = p2
      ? new Float32Array(
          mode === 'wall' ? [...colWall, ...colWall] : [...colP1, ...colP2]
        )
      : new Float32Array([...colP1]);
    this.measurePointRes = this.createColoredLineVao(pts, ptCols);

    const linePos: number[] = [];
    const lineCol: number[] = [];

    if (p2) {
      if (mode === 'wall') {
        this.pushLineSeg(linePos, lineCol, p1, p2, colWall, colWall);
      } else {
        this.pushLineSeg(linePos, lineCol, p1, p2, colP1, colP2);
        // Orthogonal RGB delta legs + witness drop-line when axis-locked
        if (this.showDeltaGuides) {
          const cornerX: Vec3 = [p2[0], p1[1], p1[2]];
          const cornerXY: Vec3 = [p2[0], p2[1], p1[2]];
          if (Math.abs(p2[0] - p1[0]) > 1e-4) {
            this.pushLineSeg(linePos, lineCol, p1, cornerX, colX);
          }
          if (Math.abs(p2[1] - p1[1]) > 1e-4) {
            this.pushLineSeg(linePos, lineCol, cornerX, cornerXY, colY);
          }
          if (Math.abs(p2[2] - p1[2]) > 1e-4) {
            this.pushLineSeg(linePos, lineCol, cornerXY, p2, colZ);
          }
        }
        if (p2Raw && vec3Distance(p2Raw, p2) > 1e-4) {
          this.pushLineSeg(linePos, lineCol, p2Raw, p2, colWitness);
        }
      }
    }

    if (circle1) {
      this.pushCircleRim(linePos, lineCol, circle1, colCircle);
    }
    if (circle2) {
      this.pushCircleRim(linePos, lineCol, circle2, colCircle);
    }

    if (linePos.length >= 6) {
      this.measureLineRes = this.createColoredLineVao(
        new Float32Array(linePos),
        new Float32Array(lineCol)
      );
    }
  }

  private rebuildKeptMeasurementBuffers(): void {
    this.keptMeasureLineRes = this.deleteVaoResource(this.keptMeasureLineRes);
    if (this.keptMeasurements.length === 0) return;

    const linePos: number[] = [];
    const lineCol: number[] = [];
    const light = this.isLightTheme;
    const colDist: [number, number, number, number] = light
      ? [0.02, 0.52, 0.78, 0.9]
      : [0.22, 0.74, 0.97, 0.9];
    const colWall: [number, number, number, number] = light
      ? [0.78, 0.12, 0.45, 0.9]
      : [1.0, 0.35, 0.75, 0.9];
    const colAngle: [number, number, number, number] = light
      ? [0.72, 0.44, 0.02, 0.9]
      : [0.98, 0.75, 0.14, 0.9];

    for (const km of this.keptMeasurements) {
      if (km.mode === 'angle' && km.apex && km.p2) {
        this.pushLineSeg(linePos, lineCol, km.p1, km.apex, colAngle);
        this.pushLineSeg(linePos, lineCol, km.apex, km.p2, colAngle);
      } else if (km.p2) {
        const col = km.mode === 'wall' ? colWall : colDist;
        this.pushLineSeg(linePos, lineCol, km.p1, km.p2, col);
      }
    }

    if (linePos.length >= 6) {
      this.keptMeasureLineRes = this.createColoredLineVao(
        new Float32Array(linePos),
        new Float32Array(lineCol)
      );
    }
  }

  private rebuildMeasureHoverBuffers(hover: MeasureHoverState | null): void {
    this.measureHoverLineRes = this.deleteVaoResource(this.measureHoverLineRes);
    if (!hover) return;

    const linePos: number[] = [];
    const lineCol: number[] = [];
    const light = this.isLightTheme;

    if (hover.mode === 'wall' && hover.wallResult) {
      const colWallPreview: [number, number, number, number] = light
        ? [0.78, 0.12, 0.45, 0.72]
        : [1.0, 0.35, 0.75, 0.72];
      this.pushLineSeg(
        linePos,
        lineCol,
        hover.wallResult.entryPoint,
        hover.wallResult.exitPoint,
        colWallPreview
      );
    } else if (hover.mode === '2pt' && this.measurement.p1 && !this.measurement.p2) {
      const locked = applyAxisLock(this.measurement.p1, hover.point, this.measureAxisLock);
      const colPreview: [number, number, number, number] = light
        ? [0.01, 0.52, 0.78, 0.7]
        : [0.0, 0.9, 1.0, 0.7];
      this.pushLineSeg(linePos, lineCol, this.measurement.p1, locked.p2Effective, colPreview);
    }

    if (hover.circle) {
      const colCircleHover: [number, number, number, number] = light
        ? [0.02, 0.58, 0.42, 0.8]
        : [0.2, 0.95, 0.75, 0.8];
      this.pushCircleRim(linePos, lineCol, hover.circle, colCircleHover);
    }

    if (linePos.length >= 6) {
      this.measureHoverLineRes = this.createColoredLineVao(
        new Float32Array(linePos),
        new Float32Array(lineCol)
      );
    }
  }

  private getActiveMeasureMesh(normX?: number): ParsedMesh | null {
    if (this.isDiffMode()) {
      if (this.diffDisplayMode === 'head') {
        return this.diffHeadMesh ?? this.currentMesh;
      }
      if (
        this.diffDisplayMode === 'overlay' &&
        this.splitWipeEnabled &&
        normX !== undefined &&
        normX < this.splitWipeRatio
      ) {
        return this.diffHeadMesh ?? this.currentMesh;
      }
    }
    return this.diffCurrentMesh ?? this.currentMesh;
  }

  private rebuildAnglePlaneBuffers(skipMeshSeam = false): void {
    this.anglePlaneTriRes = this.deleteVaoResource(this.anglePlaneTriRes);
    this.anglePlaneGridRes = this.deleteVaoResource(this.anglePlaneGridRes);
    this.anglePlaneSectorRes = this.deleteVaoResource(this.anglePlaneSectorRes);
    this.anglePlaneSeamRes = this.deleteVaoResource(this.anglePlaneSeamRes);
    this.currentAnglePlane = null;

    if (!this.measureMode || this.measureSubMode !== 'angle' || !this.measureVisualSettings.showAnglePlane) {
      return;
    }
    const p1 = this.measurement.p1;
    const apex = this.measurement.apex ?? null;
    const p2 = this.measurement.p2 ?? (this.measureHover?.mode === 'angle' ? this.measureHover.point : null);
    if (!p1 || !apex || !p2) return;

    const activeMesh = this.getActiveMeasureMesh();
    const seamPositions = skipMeshSeam ? null : (activeMesh?.positions ?? null);
    const geom = computeAnglePlaneGeometry(p1, apex, p2, seamPositions, 5, 24);
    if (!geom) return;
    this.currentAnglePlane = geom;

    const dummyColor = (pos: Float32Array): Float32Array => {
      const cols = new Float32Array((pos.length / 3) * 4);
      cols.fill(1.0);
      return cols;
    };
    if (geom.planeTriangles.length >= 9) {
      this.anglePlaneTriRes = this.createColoredLineVao(geom.planeTriangles, dummyColor(geom.planeTriangles));
    }
    if (geom.planeGridLines.length >= 6) {
      this.anglePlaneGridRes = this.createColoredLineVao(geom.planeGridLines, dummyColor(geom.planeGridLines));
    }
    if (geom.arcSectorTriangles.length >= 9) {
      this.anglePlaneSectorRes = this.createColoredLineVao(geom.arcSectorTriangles, dummyColor(geom.arcSectorTriangles));
    }
    if (geom.seamLines.length >= 6) {
      this.anglePlaneSeamRes = this.createColoredLineVao(geom.seamLines, dummyColor(geom.seamLines));
    }
  }

  private emitMeasureOverlayFrame(): void {
    if (!this.onMeasureOverlayFrame) return;
    if (!this.measureMode) {
      this.onMeasureOverlayFrame(null);
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const vp = this.getViewProjectionMatrix();
    const project = (pt: Vec3) => this.projectWorldPointToCss(pt, rect, vp);
    const settings = this.measureVisualSettings;
    const hover = this.measureHover;
    const cursor = this.lastHoverCursorCss;
    const cursorNormX = cursor ? cursor.x / width : undefined;
    const activeMesh = this.getActiveMeasureMesh(cursorNormX);
    const cache =
      activeMesh && !this.isHighPolyHoverCapped() ? this.getMeshMeasureCache(activeMesh) : null;
    const hoveredFaceId = hover?.faceClusterId ?? null;

    // 1. Face Auto-Reveal hovered face boundary edges
    const hoveredFaceEdges: Array<readonly [number, number, number, number]> = [];
    if (
      cache &&
      hoveredFaceId !== null &&
      hoveredFaceId >= 0 &&
      hoveredFaceId < cache.faceClusters.length &&
      (settings.faceAutoReveal || this.measureSubMode === 'wall')
    ) {
      const fc = cache.faceClusters[hoveredFaceId];
      const maxEdges = Math.min(fc.boundaryEdges.length, 160);
      for (let i = 0; i < maxEdges; i++) {
        const [a, b] = fc.boundaryEdges[i];
        const pa = project(a);
        const pb = project(b);
        if (pa && pb) {
          hoveredFaceEdges.push([pa.x, pa.y, pb.x, pb.y]);
        }
      }
    }

    // 2. Highlighted 3D Circle Borders (Rim) — break polylines on null so clipped rims never bridge across the viewport
    const circleRims: MeasureOverlayCircleRim[] = [];
    const activeRad = this.measurement.radiusResult ?? hover?.radiusResult ?? null;
    if (cache && this.measureSubMode !== 'wall' && settings.filters.rim) {
      for (const c of cache.circles) {
        const pts2d: Array<readonly [number, number]> = [];
        const segments: Array<Array<readonly [number, number]>> = [];
        let currentSeg: Array<readonly [number, number]> = [];
        let hadClipped = false;
        for (let i = 0; i < c.rimPoints.length; i++) {
          const pr = project(c.rimPoints[i]);
          if (pr) {
            const pt: readonly [number, number] = [pr.x, pr.y];
            pts2d.push(pt);
            currentSeg.push(pt);
          } else {
            hadClipped = true;
            if (currentSeg.length >= 2) {
              segments.push(currentSeg);
            }
            currentSeg = [];
          }
        }
        if (currentSeg.length >= 2) {
          segments.push(currentSeg);
        }
        if (pts2d.length < 2 || segments.length === 0) continue;
        const radiusActive = activeRad?.circle.id === c.id;
        const highlighted =
          radiusActive ||
          hover?.circle?.id === c.id ||
          this.measurement.circle1?.id === c.id ||
          this.measurement.circle2?.id === c.id;
        let onHoveredFace = false;
        if (hoveredFaceId !== null && hoveredFaceId >= 0 && hoveredFaceId < cache.faceClusters.length) {
          const fc = cache.faceClusters[hoveredFaceId];
          const pDist = Math.abs(vec3Dot(vec3Sub(c.center, fc.centroid), fc.normal));
          if (pDist < 0.15) onHoveredFace = true;
        }
        circleRims.push({
          id: c.id,
          points: pts2d,
          closed: !hadClipped,
          segments,
          highlighted,
          radiusActive,
          onHoveredFace,
        });
      }
    }

    // 3. 4-Tier Snap Candidates (Vtx, Mid, Cen, Fac + locked Rim)
    const candidates: MeasureOverlayCandidate[] = [];
    const hoveredCluster =
      cache && hoveredFaceId !== null && hoveredFaceId >= 0 && hoveredFaceId < cache.faceClusters.length
        ? cache.faceClusters[hoveredFaceId]
        : null;

    const pushCandidate = (kind: MeasureSnapKind, worldPt: Vec3, isLocked: boolean, forceFace = false): void => {
      const pr = project(worldPt);
      if (!pr || pr.x < -16 || pr.x > width + 16 || pr.y < -16 || pr.y > height + 16) return;
      let onFace = forceFace;
      if (!onFace && hoveredCluster) {
        const pDist = Math.abs(vec3Dot(vec3Sub(worldPt, hoveredCluster.centroid), hoveredCluster.normal));
        if (pDist < 0.12) onFace = true;
      }
      const dCursor = cursor ? Math.hypot(cursor.x - pr.x, cursor.y - pr.y) : Infinity;
      const { opacity, scale } = computeSnapMarkerVisibility(settings, isLocked, onFace, dCursor);
      if (opacity > 0.02) {
        candidates.push({ kind, x: pr.x, y: pr.y, opacity, scale, locked: isLocked });
      }
    };

    if (cache && this.measureSubMode !== 'wall' && this.measureSnapEnabled) {
      const lockedPt = hover && hover.snapKind !== 'surface' ? hover.point : null;
      const isSamePt = (pt: Vec3): boolean =>
        lockedPt !== null && vec3Distance(pt, lockedPt) < 1e-3;
      const isOnDetectedCircleRim = (pt: Vec3): boolean => {
        for (let ci = 0; ci < cache.circles.length; ci++) {
          const c = cache.circles[ci];
          const rel = vec3Sub(pt, c.center);
          const axial = Math.abs(vec3Dot(rel, c.normal));
          if (axial > 0.12) continue;
          const radial = Math.sqrt(Math.max(0, vec3Dot(rel, rel) - axial * axial));
          if (Math.abs(radial - c.radius) < Math.max(0.15, c.radius * 0.04)) {
            return true;
          }
        }
        return false;
      };

      if (settings.filters.vertex) {
        const sv = cache.sharpVertices;
        const maxV = Math.min(sv.length, 320 * 3);
        for (let i = 0; i < maxV; i += 3) {
          const pt: Vec3 = [sv[i], sv[i + 1], sv[i + 2]];
          const locked = hover?.snapKind === 'vertex' && isSamePt(pt);
          if (!locked && isOnDetectedCircleRim(pt)) continue;
          pushCandidate('vertex', pt, locked);
        }
      }
      if (settings.filters.midpoint) {
        const maxM = Math.min(cache.featureMidpoints.length, 260);
        for (let i = 0; i < maxM; i++) {
          const pt = cache.featureMidpoints[i].midpoint;
          const locked = hover?.snapKind === 'midpoint' && isSamePt(pt);
          if (!locked && isOnDetectedCircleRim(pt)) continue;
          pushCandidate('midpoint', pt, locked);
        }
      }
      if (settings.filters.center) {
        for (const c of cache.circles) {
          pushCandidate('center', c.center, hover?.snapKind === 'center' && hover.circle?.id === c.id);
        }
      }
      if (settings.filters.faceCenter) {
        let maxFaceArea = 0;
        for (let i = 0; i < cache.faceClusters.length; i++) {
          if (cache.faceClusters[i].area > maxFaceArea) maxFaceArea = cache.faceClusters[i].area;
        }
        const minFaceArea = maxFaceArea * 0.03;
        const maxF = Math.min(cache.faceClusters.length, 160);
        for (let i = 0; i < maxF; i++) {
          const fc = cache.faceClusters[i];
          const locked = hover?.snapKind === 'face_center' && isSamePt(fc.centroid);
          const onHovered = hoveredFaceId === fc.id;
          if (!locked && !onHovered && fc.area < minFaceArea) continue;
          pushCandidate('face_center', fc.centroid, locked, onHovered);
        }
      }
      if (hover?.snapKind === 'rim' && settings.filters.rim) {
        pushCandidate('rim', hover.point, true, true);
      }
    }

    // 4. Projected active measurement line (rendered in SVG with true 1.0 - 5.0 px adjustable Line Width)
    let activeLine: MeasureOverlayActiveLine | null = null;
    if (this.measureSubMode === 'wall') {
      const w = this.measurement.wallResult ?? hover?.wallResult ?? null;
      if (w) {
        const e2 = project(w.entryPoint);
        const x2 = project(w.exitPoint);
        if (e2 && x2) {
          activeLine = {
            kind: 'wall',
            preview: !this.measurement.wallResult,
            p1: [e2.x, e2.y],
            p2: [x2.x, x2.y],
            badgeAnchor: [(e2.x + x2.x) * 0.5, Math.min(e2.y, x2.y) - 18],
            badgeText: `Wall ${formatMeasureLength(w.thickness, this.measureUnit)}`,
          };
        }
      }
    } else if (this.measureSubMode === 'angle' && this.measurement.p1) {
      const p1s = project(this.measurement.p1);
      const apexS = this.measurement.apex ? project(this.measurement.apex) : null;
      const endWorld = this.measurement.p2 ?? (hover?.mode === 'angle' ? hover.point : null);
      const endS = endWorld ? project(endWorld) : null;
      if (p1s) {
        const arcPoints: Array<readonly [number, number]> = [];
        const arcSegments: Array<Array<readonly [number, number]>> = [];
        let curArcSeg: Array<readonly [number, number]> = [];
        let badgeAnchor: readonly [number, number] | null = null;
        if (this.currentAnglePlane) {
          for (const pt of this.currentAnglePlane.arcCurvePoints) {
            const pr = project(pt);
            if (pr) {
              const p2d: readonly [number, number] = [pr.x, pr.y];
              arcPoints.push(p2d);
              curArcSeg.push(p2d);
            } else {
              if (curArcSeg.length >= 2) {
                arcSegments.push(curArcSeg);
              }
              curArcSeg = [];
            }
          }
          if (curArcSeg.length >= 2) {
            arcSegments.push(curArcSeg);
          }
          const ba = project(this.currentAnglePlane.badgeAnchor);
          if (ba) badgeAnchor = [ba.x, ba.y];
        }
        const liveAng =
          this.measurement.angleDeg ??
          (this.measurement.apex && endWorld
            ? computeThreePointAngle(this.measurement.p1, this.measurement.apex, endWorld)?.angleDeg ?? null
            : null);
        activeLine = {
          kind: 'angle',
          preview: !this.measurement.p2,
          p1: [p1s.x, p1s.y],
          apex: apexS ? [apexS.x, apexS.y] : null,
          p2: endS ? [endS.x, endS.y] : null,
          arcPoints,
          arcSegments,
          badgeAnchor,
          badgeText: typeof liveAng === 'number' ? `∠${liveAng.toFixed(1)}°` : null,
          showChord: settings.showAnglePlane && Boolean(apexS && endS),
        };
      }
    } else if (this.measureSubMode === '2pt' && this.measurement.p1) {
      const p1s = project(this.measurement.p1);
      const endWorld = this.measurement.p2
        ? this.measurement.p2
        : hover?.mode === '2pt'
          ? applyAxisLock(this.measurement.p1, hover.point, this.measureAxisLock).p2Effective
          : null;
      const p2s = endWorld ? project(endWorld) : null;
      if (p1s && p2s) {
        const isRad = Boolean(activeRad);
        activeLine = {
          kind: isRad ? 'radius' : '2pt',
          preview: !this.measurement.p2,
          p1: [p1s.x, p1s.y],
          p2: [p2s.x, p2s.y],
          badgeAnchor: [(p1s.x + p2s.x) * 0.5, (p1s.y + p2s.y) * 0.5 - 18],
          badgeText: activeRad
            ? `R ${formatMeasureLength(activeRad.radius, this.measureUnit)}`
            : this.measurement.distance !== null
              ? formatMeasureLength(this.measurement.distance, this.measureUnit)
              : null,
        };
      }
    }

    const projectedLockedSnap =
      hover && hover.snapKind !== 'surface' && this.measureSubMode !== 'wall'
        ? project(hover.point)
        : null;
    const lockedSnap =
      projectedLockedSnap && hover
        ? { x: projectedLockedSnap.x, y: projectedLockedSnap.y, kind: hover.snapKind }
        : null;

    this.onMeasureOverlayFrame({
      width,
      height,
      settings,
      subMode: this.measureSubMode,
      hoveredFaceEdges,
      circleRims,
      candidates,
      activeLine,
      cursor,
      lockedSnap,
      isDragging: this.isDragging,
    });
  }

  private snapPickFor2Pt(pick: SurfacePickResult, viewportCssHeight: number) {
    const mesh = pick.mesh ?? this.currentMesh;
    const geomNormal: Vec3 = pick.geometricNormal ?? pick.normal;
    if (!mesh) {
      return {
        point: pick.point,
        rawPoint: pick.point,
        snapKind: 'surface' as MeasureSnapKind,
        geometricNormal: geomNormal,
        triangleIndex: pick.triangleIndex,
      };
    }
    const cache = this.getMeshMeasureCache(mesh);
    const camPos = this.camera.getPosition();
    const camFwd = vec3Normalize(vec3Sub(this.camera.target, camPos));
    const mmPerPx = computeMmPerPixelAtPoint(
      pick.point,
      camPos,
      camFwd,
      this.camera.distance,
      this.camera.fovYRad,
      this.camera.projection,
      viewportCssHeight
    );
    const preferRimForCircleId =
      this.measureSubMode === '2pt' &&
      this.measurement.p1 &&
      !this.measurement.p2 &&
      this.measurement.snap1 === 'center' &&
      this.measurement.circle1
        ? this.measurement.circle1.id
        : null;

    return snapMeasurementHit(
      {
        point: pick.point,
        distance: vec3Distance(camPos, pick.point),
        triangleIndex: pick.triangleIndex,
        triVertices: pick.triVertices,
        geometricNormal: geomNormal,
      },
      cache,
      mmPerPx,
      this.measureSnapEnabled,
      {
        filters: this.measureVisualSettings.filters,
        preferRimForCircleId,
      }
    );
  }

  private runMeasureHover(clientX: number, clientY: number): void {
    if (!this.measureMode || this.isDragging) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.lastHoverCursorCss = { x: clientX - rect.left, y: clientY - rect.top };

    if (this.isHighPolyHoverCapped()) {
      this.clearMeasureHover(true);
      return;
    }

    if (this.measureSubMode === 'wall') {
      const target = this.pickWallTarget(clientX, clientY);
      if (!target || !target.pick.mesh) {
        this.clearMeasureHover(true);
        return;
      }
      const mesh = target.pick.mesh;
      const cache = this.getMeshMeasureCache(mesh);
      const wallResult = measureWallThickness(
        {
          point: target.pick.point,
          triangleIndex: target.pick.triangleIndex,
          geometricNormal: target.pick.geometricNormal ?? target.pick.normal,
        },
        mesh.positions,
        mesh.bounds.radius,
        cache.bvh
      );
      const screen = this.projectWorldPointToCss(target.pick.point);
      const faceClusterId =
        target.pick.triangleIndex >= 0 && target.pick.triangleIndex < cache.triToFaceCluster.length
          ? cache.triToFaceCluster[target.pick.triangleIndex]
          : null;
      const hover: MeasureHoverState = {
        point: target.pick.point,
        screenX: screen ? screen.x : clientX - rect.left,
        screenY: screen ? screen.y : clientY - rect.top,
        cursorX: clientX - rect.left,
        cursorY: clientY - rect.top,
        snapKind: 'surface',
        mode: 'wall',
        liveDistance: wallResult ? wallResult.thickness : null,
        wallResult,
        wallSourceLabel: target.sourceLabel,
        faceClusterId,
      };
      this.measureHover = hover;
      this.rebuildMeasureHoverBuffers(hover);
      this.onMeasureHover?.(hover);
      this.render();
      return;
    }

    const pick = this.pickSurface(clientX, clientY);
    if (!pick) {
      this.clearMeasureHover(true);
      return;
    }
    const snapped = this.snapPickFor2Pt(pick, rect.height);
    const screen = this.projectWorldPointToCss(snapped.point);
    const p1Screen = this.measurement.p1 ? this.projectWorldPointToCss(this.measurement.p1) : null;
    let liveDistance: number | null = null;
    let radiusResult: CircleRadiusResult | null = null;
    if (this.measureSubMode === '2pt' && this.measurement.p1 && !this.measurement.p2) {
      liveDistance = applyAxisLock(this.measurement.p1, snapped.point, this.measureAxisLock).distance;
      radiusResult = detectCircleRadiusMeasurement(
        this.measurement.snap1 ?? null,
        this.measurement.circle1 ?? null,
        snapped.snapKind,
        snapped.circle ?? null
      );
    }
    const hover: MeasureHoverState = {
      point: snapped.point,
      screenX: screen ? screen.x : clientX - rect.left,
      screenY: screen ? screen.y : clientY - rect.top,
      cursorX: clientX - rect.left,
      cursorY: clientY - rect.top,
      snapKind: snapped.snapKind,
      mode: this.measureSubMode,
      liveDistance,
      circle: snapped.circle ?? null,
      radiusResult,
      faceClusterId: snapped.faceClusterId ?? null,
      p1Screen,
    };
    this.measureHover = hover;
    this.rebuildMeasureHoverBuffers(hover);
    if (this.measureSubMode === 'angle' && this.measurement.p1 && this.measurement.apex && !this.measurement.p2) {
      this.rebuildAnglePlaneBuffers(true);
    }
    this.onMeasureHover?.(hover);
    this.render();
  }

  private scheduleMeasureHover(clientX: number, clientY: number): void {
    this.pendingHoverClient = { x: clientX, y: clientY };
    if (this.measureHoverRaf !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.measureHoverRaf = requestAnimationFrame(() => {
        this.measureHoverRaf = null;
        const pt = this.pendingHoverClient;
        this.pendingHoverClient = null;
        if (pt && this.measureMode && !this.isDragging) {
          this.runMeasureHover(pt.x, pt.y);
        }
      });
    } else {
      this.pendingHoverClient = null;
      this.runMeasureHover(clientX, clientY);
    }
  }

  private handleMeasureClick(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const highPoly = this.isHighPolyHoverCapped();

    if (this.measureSubMode === 'wall') {
      const target = this.pickWallTarget(clientX, clientY);
      if (!target || !target.pick.mesh) {
        return;
      }
      const mesh = target.pick.mesh;
      const cache = this.getMeshMeasureCache(mesh);
      const wallResult = measureWallThickness(
        {
          point: target.pick.point,
          triangleIndex: target.pick.triangleIndex,
          geometricNormal: target.pick.geometricNormal ?? target.pick.normal,
        },
        mesh.positions,
        mesh.bounds.radius,
        cache.bvh
      );
      this.measurement = wallResult
        ? {
            p1: wallResult.entryPoint,
            p2: wallResult.exitPoint,
            distance: wallResult.thickness,
            mode: 'wall',
            axisLock: this.measureAxisLock,
            snapEnabled: false,
            normal1: wallResult.entryNormal,
            normal2: wallResult.exitNormal,
            wallResult,
            wallMessage: null,
            wallSourceLabel: target.sourceLabel,
            highPolyHoverDisabled: highPoly,
          }
        : {
            p1: target.pick.point,
            p2: null,
            distance: null,
            mode: 'wall',
            axisLock: this.measureAxisLock,
            snapEnabled: false,
            normal1: target.pick.geometricNormal ?? target.pick.normal,
            wallResult: null,
            wallMessage: 'No opposite wall detected',
            wallSourceLabel: target.sourceLabel,
            highPolyHoverDisabled: highPoly,
          };
      this.rebuildMeasurementBuffers();
      this.rebuildAnglePlaneBuffers();
      this.onMeasurementChange?.(this.measurement);
      this.render();
      return;
    }

    const hit = this.pickSurface(clientX, clientY);
    if (!hit) {
      return;
    }
    const snapped = this.snapPickFor2Pt(hit, Math.max(1, rect.height));

    if (this.measureSubMode === 'angle') {
      if (!this.measurement.p1 || this.measurement.p2) {
        this.measurement = {
          p1: snapped.point,
          apex: null,
          p2: null,
          distance: null,
          mode: 'angle',
          axisLock: this.measureAxisLock,
          snapEnabled: this.measureSnapEnabled,
          snap1: snapped.snapKind,
          snapApex: null,
          snap2: null,
          angleDeg: null,
          reflexAngleDeg: null,
          anglePlaneLabel: null,
          angleMessage: null,
          highPolyHoverDisabled: highPoly,
        };
      } else if (!this.measurement.apex) {
        this.measurement = {
          ...this.measurement,
          apex: snapped.point,
          snapApex: snapped.snapKind,
          angleMessage: null,
        };
      } else {
        const res = computeThreePointAngle(this.measurement.p1, this.measurement.apex, snapped.point);
        const planeGeom = computeAnglePlaneGeometry(this.measurement.p1, this.measurement.apex, snapped.point, null);
        this.measurement = {
          ...this.measurement,
          p2: snapped.point,
          snap2: snapped.snapKind,
          angleDeg: res ? res.angleDeg : null,
          reflexAngleDeg: res ? res.reflexAngleDeg : null,
          anglePlaneLabel: planeGeom ? planeGeom.planeLabel : null,
          angleMessage: res ? null : 'Degenerate points (coincident with apex)',
        };
        this.clearMeasureHover(false);
      }
      this.rebuildMeasurementBuffers();
      this.rebuildAnglePlaneBuffers();
      this.onMeasurementChange?.(this.measurement);
      this.render();
      return;
    }

    if (!this.measurement.p1 || this.measurement.p2) {
      this.measurement = {
        p1: snapped.point,
        p2: null,
        p2Raw: null,
        distance: null,
        mode: '2pt',
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
        snap1: snapped.snapKind,
        snap2: null,
        normal1: snapped.geometricNormal,
        normal2: null,
        circle1: snapped.circle ?? null,
        circle2: null,
        circlePairSpacing: null,
        radiusResult: null,
        faceAngle: null,
        highPolyHoverDisabled: highPoly,
      };
    } else {
      const p1 = this.measurement.p1;
      const locked = applyAxisLock(p1, snapped.point, this.measureAxisLock);
      const c1 = this.measurement.circle1 ?? null;
      const c2 = snapped.circle ?? null;
      const radiusResult = detectCircleRadiusMeasurement(
        this.measurement.snap1 ?? null,
        c1,
        snapped.snapKind,
        c2
      );
      const circlePairSpacing = !radiusResult && c1 && c2 ? computeCirclePairSpacing(c1, c2) : null;
      const n1 = this.measurement.normal1 ?? null;
      const n2 = snapped.geometricNormal;
      const faceAngle = n1 && n2 ? computeFaceAngleAndClearance(p1, n1, snapped.point, n2) : null;

      this.measurement = {
        p1,
        p2: locked.p2Effective,
        p2Raw: snapped.point,
        distance: radiusResult ? radiusResult.radius : locked.distance,
        mode: '2pt',
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
        snap1: this.measurement.snap1 ?? 'surface',
        snap2: snapped.snapKind,
        normal1: n1,
        normal2: n2,
        circle1: c1,
        circle2: c2,
        circlePairSpacing,
        radiusResult,
        faceAngle,
        highPolyHoverDisabled: highPoly,
      };
      this.clearMeasureHover(false);
    }
    this.rebuildMeasurementBuffers();
    this.rebuildAnglePlaneBuffers();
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
    const signal = this.inputAbort.signal;
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });

    this.canvas.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        this.contextLost = true;
      },
      { signal }
    );

    this.canvas.addEventListener(
      'webglcontextrestored',
      () => {
        try {
          this.restoreGlContext();
        } catch {
          this.contextLost = true;
        }
      },
      { signal }
    );

    this.canvas.addEventListener(
      'pointerdown',
      (e) => {
        this.cancelCameraTween();
        if (typeof this.canvas.focus === 'function') {
          this.canvas.focus({ preventScroll: true });
        }
        this.isDragging = true;
        this.dragButton = e.button;
        this.dragMoved = false;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.canvas.setPointerCapture(e.pointerId);
        if (!this.measureMode && !this.pinMode) {
          this.canvas.style.cursor = 'grabbing';
        }
      },
      { signal }
    );

    this.canvas.addEventListener(
      'pointermove',
      (e) => {
        if (!this.isDragging) {
          if (this.measureMode) {
            this.scheduleMeasureHover(e.clientX, e.clientY);
          }
          return;
        }
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          if (!this.dragMoved && this.measureMode) {
            this.clearMeasureHover(false);
          }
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
      },
      { signal }
    );

    this.canvas.addEventListener(
      'pointerleave',
      () => {
        if (this.measureMode) {
          this.clearMeasureHover(true);
        }
      },
      { signal }
    );

    this.canvas.addEventListener(
      'pointerup',
      (e) => {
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
      },
      { signal }
    );

    this.canvas.addEventListener(
      'pointercancel',
      (e) => {
        this.endDrag(e.pointerId);
      },
      { signal }
    );

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.cancelCameraTween();
        const factor = e.deltaY > 0 ? 1.12 : 1 / 1.12;
        this.camera.zoom(factor);
        this.render();
      },
      { passive: false, signal }
    );
  }
}
