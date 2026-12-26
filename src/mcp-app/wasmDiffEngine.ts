// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash } from 'node:crypto';
import { computeThreeWayDiffStats, type ThreeWayDiffStats } from '../shared/geometryDiff.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import type {
  DiffComputationMode,
  LogEntry,
  RenderBackend,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { WasmOutputSpec } from './wasmWorkerTypes.ts';
import {
  DEFAULT_MAX_CSG_DIFF_OFF_BYTES,
  DEFAULT_MAX_CSG_DIFF_TRIANGLES,
  DEFAULT_MAX_SVG_DIFF_BYTES,
  EMPTY_2D_OBJECT_LOG_RE,
  EMPTY_3D_OBJECT_LOG_RE,
  SVG_GEOMETRY_TAG_RE,
  SVG_OPENING_TAG_RE,
  WasmWorkerPool,
  areBoundingBoxesDisjoint,
  computeUnionSvgViewBox,
  hasFatalCsgErrorLog,
  hashUpdateField,
  isEmpty2dBooleanLog,
  isEmpty3dBooleanLog,
  isUnrecoveredNonManifoldPass,
  normalizeSvgCoordZero,
  parseSvgViewBoxRect,
  rewriteSvgRootViewBox,
  type ThreeWayDiffOptions,
  type ThreeWayMeshDiffResult,
  type TwoWaySvgDiffOptions,
  type TwoWaySvgDiffResult,
  type WasmRenderResponse,
} from './wasmEngine.ts';

function createSyntheticEmptyParsedMesh(): ParsedMesh {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colors: new Float32Array(0),
    edgePositions: new Float32Array(0),
    triangleCount: 0,
    vertexCount: 0,
    bounds: {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
      center: [0, 0, 0],
      radius: 1e-3,
    },
  };
}

function computeDiffCacheKey(
  kind: 'csg3' | 'svg2',
  wasmVersion: string,
  backend: RenderBackend,
  aSha: string,
  bSha: string
): string {
  const hash = createHash('sha256');
  hashUpdateField(hash, 'diff.kind', kind);
  hashUpdateField(hash, 'wasmVersion', wasmVersion);
  hashUpdateField(hash, 'backend', backend);
  hashUpdateField(hash, 'aSha', aSha);
  hashUpdateField(hash, 'bSha', bSha);
  return hash.digest('hex');
}

function cloneDiffStats(stats: ThreeWayDiffStats | undefined): ThreeWayDiffStats | undefined {
  if (!stats) return undefined;
  return {
    ...stats,
    currentSize: [stats.currentSize[0], stats.currentSize[1], stats.currentSize[2]],
    headSize: [stats.headSize[0], stats.headSize[1], stats.headSize[2]],
    deltaSize: [stats.deltaSize[0], stats.deltaSize[1], stats.deltaSize[2]],
    combinedBounds: {
      min: [
        stats.combinedBounds.min[0],
        stats.combinedBounds.min[1],
        stats.combinedBounds.min[2],
      ],
      max: [
        stats.combinedBounds.max[0],
        stats.combinedBounds.max[1],
        stats.combinedBounds.max[2],
      ],
      size: [
        stats.combinedBounds.size[0],
        stats.combinedBounds.size[1],
        stats.combinedBounds.size[2],
      ],
      center: [
        stats.combinedBounds.center[0],
        stats.combinedBounds.center[1],
        stats.combinedBounds.center[2],
      ],
      radius: stats.combinedBounds.radius,
    },
  };
}

interface CachedThreeWayDiffPayload {
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedOff: string;
  addedOff: string;
  removedOff: string;
  diffStats?: ThreeWayDiffStats;
  logs: LogEntry[];
  rawOutput: string[];
}

interface CachedTwoWaySvgDiffPayload {
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedSvg: string;
  addedSvg: string;
  removedSvg: string;
  logs: LogEntry[];
  rawOutput: string[];
}

/**
 * Computes an exact 3-way CSG diff (`unchanged = A ∩ B`, `added = B − A`, `removed = A − B`)
 * using 3 parallel OpenSCAD WASM passes over ASCII `.off` operands, with fast-paths for
 * identical/empty/disjoint meshes, diff-level LRU caching, and automatic overlay fallback
 * on non-manifold, overly complex, or timed-out geometry.
 */
export async function computeThreeWayMeshDiff(
  pool: WasmWorkerPool,
  aOffText: string,
  bOffText: string,
  options?: ThreeWayDiffOptions
): Promise<ThreeWayMeshDiffResult> {
  const start = performance.now();
  const elapsed = (): number => Math.round(performance.now() - start);

  let meshA: ParsedMesh;
  let meshB: ParsedMesh;
  try {
    meshA =
      options?.parsedA ??
      (aOffText.trim().length === 0 ? createSyntheticEmptyParsedMesh() : parseOffMesh(aOffText));
    meshB =
      options?.parsedB ??
      (bOffText.trim().length === 0 ? createSyntheticEmptyParsedMesh() : parseOffMesh(bOffText));
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      computationMode: 'overlay',
      fallbackReason: 'invalid_mesh',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      logs: [{ severity: 'error', message: errMsg }],
      rawOutput: [],
      error: errMsg,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  const maxTriangles =
    typeof options?.maxTriangles === 'number' && Number.isFinite(options.maxTriangles) && options.maxTriangles > 0
      ? Math.floor(options.maxTriangles)
      : DEFAULT_MAX_CSG_DIFF_TRIANGLES;
  const maxOffBytes =
    typeof options?.maxOffBytes === 'number' && Number.isFinite(options.maxOffBytes) && options.maxOffBytes > 0
      ? Math.floor(options.maxOffBytes)
      : DEFAULT_MAX_CSG_DIFF_OFF_BYTES;

  const totalInputBytes = Buffer.byteLength(aOffText, 'utf8') + Buffer.byteLength(bOffText, 'utf8');
  if (meshA.triangleCount + meshB.triangleCount > maxTriangles || totalInputBytes > maxOffBytes) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'mesh_too_complex',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'overlay',
        fallbackReason: 'mesh_too_complex',
      }),
      logs: [],
      rawOutput: [],
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  // Fast-Path #1: Empty operand(s)
  if (meshA.triangleCount === 0 || meshB.triangleCount === 0) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    const addedOff = meshA.triangleCount === 0 && meshB.triangleCount > 0 ? bOffText : '';
    const removedOff = meshB.triangleCount === 0 && meshA.triangleCount > 0 ? aOffText : '';
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedOff: '',
      addedOff,
      removedOff,
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'csg3',
        unchangedMesh: null,
        addedMesh: addedOff ? meshB : null,
        removedMesh: removedOff ? meshA : null,
      }),
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'empty_operand',
      durationMs: elapsed(),
    };
  }

  const aSha = createHash('sha256').update(aOffText, 'utf8').digest('hex');
  const bSha = createHash('sha256').update(bOffText, 'utf8').digest('hex');

  // Fast-Path #2: Identical OFF text
  if (aSha === bSha) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedOff: bOffText,
      addedOff: '',
      removedOff: '',
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'csg3',
        unchangedMesh: meshB,
        addedMesh: null,
        removedMesh: null,
      }),
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'identical',
      durationMs: elapsed(),
    };
  }

  // Fast-Path #3: Strictly disjoint bounding boxes (require >= 4 tris each so degenerate <4-tri faces still hit Manifold)
  if (
    meshA.triangleCount >= 4 &&
    meshB.triangleCount >= 4 &&
    areBoundingBoxesDisjoint(meshA.bounds, meshB.bounds, 1e-6)
  ) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedOff: '',
      addedOff: bOffText,
      removedOff: aOffText,
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'csg3',
        unchangedMesh: null,
        addedMesh: meshB,
        removedMesh: meshA,
      }),
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'disjoint',
      durationMs: elapsed(),
    };
  }

  const { wasmVersion } = await pool.ensureReady();
  const backend: RenderBackend = options?.backend === 'cgal' ? 'cgal' : 'manifold';
  const diffKey = computeDiffCacheKey('csg3', wasmVersion, backend, aSha, bSha);

  if (!options?.bypassCache) {
    const cached = pool.getCachedDiff<CachedThreeWayDiffPayload>(diffKey);
    if (cached) {
      if (options?.supersedeKey) {
        pool.supersede(options.supersedeKey);
      }
      return {
        ok: true,
        computationMode: cached.computationMode,
        ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
        unchangedOff: cached.unchangedOff,
        addedOff: cached.addedOff,
        removedOff: cached.removedOff,
        diffStats: cloneDiffStats(cached.diffStats),
        logs: cached.logs.map((l) => ({ ...l })),
        rawOutput: [...cached.rawOutput],
        cacheHit: true,
        durationMs: elapsed(),
      };
    }
  }

  return await executeThreeWayBooleanPasses({
    pool,
    meshA,
    meshB,
    backend,
    diffKey,
    sharedOperands: [
      { path: 'a.off', content: aOffText, encoding: 'utf8' },
      { path: 'b.off', content: bOffText, encoding: 'utf8' },
    ],
    operandAPath: '/work/a.off',
    operandBPath: '/work/b.off',
    start,
    options,
  });
}

/**
 * High-precision 16-digit 3MF variant of `computeThreeWayMeshDiff`, used as an automatic
 * server-side retry when 6-digit ASCII `.off` import loses precision on tight fillets/chamfers
 * and causes `csg_failed` or `csg_parse_failed`.
 */
export async function computeThreeWay3mfMeshDiff(
  pool: WasmWorkerPool,
  a3mfBase64: string,
  b3mfBase64: string,
  meshA: ParsedMesh,
  meshB: ParsedMesh,
  options?: ThreeWayDiffOptions
): Promise<ThreeWayMeshDiffResult> {
  const start = performance.now();
  const { wasmVersion } = await pool.ensureReady();
  const backend: RenderBackend = options?.backend === 'cgal' ? 'cgal' : 'manifold';
  const aSha = createHash('sha256').update('3mf:').update(a3mfBase64, 'utf8').digest('hex');
  const bSha = createHash('sha256').update('3mf:').update(b3mfBase64, 'utf8').digest('hex');
  const diffKey = computeDiffCacheKey('csg3', wasmVersion, backend, aSha, bSha);

  if (!options?.bypassCache) {
    const cached = pool.getCachedDiff<CachedThreeWayDiffPayload>(diffKey);
    if (cached) {
      if (options?.supersedeKey) {
        pool.supersede(options.supersedeKey);
      }
      return {
        ok: true,
        computationMode: cached.computationMode,
        ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
        unchangedOff: cached.unchangedOff,
        addedOff: cached.addedOff,
        removedOff: cached.removedOff,
        diffStats: cloneDiffStats(cached.diffStats),
        logs: cached.logs.map((l) => ({ ...l })),
        rawOutput: [...cached.rawOutput],
        cacheHit: true,
        durationMs: Math.round(performance.now() - start),
      };
    }
  }

  return await executeThreeWayBooleanPasses({
    pool,
    meshA,
    meshB,
    backend,
    diffKey,
    sharedOperands: [
      { path: 'a.3mf', content: a3mfBase64, encoding: 'base64' },
      { path: 'b.3mf', content: b3mfBase64, encoding: 'base64' },
    ],
    operandAPath: '/work/a.3mf',
    operandBPath: '/work/b.3mf',
    start,
    options,
  });
}

async function executeThreeWayBooleanPasses(params: {
  pool: WasmWorkerPool;
  meshA: ParsedMesh;
  meshB: ParsedMesh;
  backend: RenderBackend;
  diffKey: string;
  sharedOperands: WorkspaceFilePayload[];
  operandAPath: string;
  operandBPath: string;
  start: number;
  options?: ThreeWayDiffOptions;
}): Promise<ThreeWayMeshDiffResult> {
  const {
    pool,
    meshA,
    meshB,
    backend,
    diffKey,
    sharedOperands,
    operandAPath,
    operandBPath,
    start,
    options,
  } = params;
  const elapsed = (): number => Math.round(performance.now() - start);

  const groupId = pool.createSupersedeGroupId();
  if (options?.supersedeKey) {
    pool.supersede(options.supersedeKey, groupId);
  }

  const baseArgs = [`--backend=${backend}`];
  const outputs: WasmOutputSpec[] = [{ path: '/out/model.off', exportFormat: 'off' }];

  let siblingAbortCause: 'non_manifold' | 'timeout' | 'error' | null = null;

  const runPass = (entryName: string, scadExpr: string): Promise<WasmRenderResponse> =>
    pool
      .render({
        files: [{ path: entryName, content: scadExpr, encoding: 'utf8' }, ...sharedOperands],
        entryFile: entryName,
        backend,
        args: [...baseArgs],
        outputs,
        timeoutMs: options?.timeoutMs,
        supersedeKey: options?.supersedeKey,
        supersedeGroupId: groupId,
        requestKey: options?.requestKey,
        rpcRequestId: options?.rpcRequestId,
        bypassCache: true,
      })
      .then((res) => {
        if (siblingAbortCause === null) {
          if (isUnrecoveredNonManifoldPass(res)) {
            siblingAbortCause = 'non_manifold';
            pool.cancelBySupersedeGroup(groupId);
          } else if (res.timedOut) {
            siblingAbortCause = 'timeout';
            pool.cancelBySupersedeGroup(groupId);
          } else if (
            hasFatalCsgErrorLog(res.rawOutput) ||
            (!res.ok &&
              !res.cancelled &&
              !res.superseded &&
              !isEmpty3dBooleanLog(res.rawOutput))
          ) {
            siblingAbortCause = 'error';
            pool.cancelBySupersedeGroup(groupId);
          }
        }
        return res;
      });

  const [unchangedRes, addedRes, removedRes] = await Promise.all([
    runPass(
      'unchanged.scad',
      `intersection() { import("${operandAPath}"); import("${operandBPath}"); }\n`
    ),
    runPass(
      'added.scad',
      `difference() { import("${operandBPath}"); import("${operandAPath}"); }\n`
    ),
    runPass(
      'removed.scad',
      `difference() { import("${operandAPath}"); import("${operandBPath}"); }\n`
    ),
  ]);

  const passes = [unchangedRes, addedRes, removedRes];
  const allRawOutput = passes.flatMap((p) => p.rawOutput);
  const allLogs = passes.flatMap((p) => p.logs);

  // Strict priority 1: superseded
  if (passes.some((p) => p.superseded)) {
    return {
      ok: false,
      computationMode: 'overlay',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      logs: [{ severity: 'info', message: 'Diff superseded by a newer request.' }],
      rawOutput: allRawOutput,
      error: 'Diff superseded by a newer request.',
      cancelled: true,
      superseded: true,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  // Strict priority 2: unrecovered non-manifold scan across ALL passes BEFORE empty-object check
  if (siblingAbortCause === 'non_manifold' || passes.some((p) => isUnrecoveredNonManifoldPass(p))) {
    const fallbackStats = computeThreeWayDiffStats({
      currentMesh: meshB,
      headMesh: meshA,
      computationMode: 'overlay',
      fallbackReason: 'non_manifold',
    });
    const fallbackPayload: CachedThreeWayDiffPayload = {
      computationMode: 'overlay',
      fallbackReason: 'non_manifold',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: fallbackStats,
      logs: allLogs,
      rawOutput: allRawOutput,
    };
    if (!options?.bypassCache) {
      const cacheBytes =
        allRawOutput.reduce((acc, s) => acc + Buffer.byteLength(s, 'utf8'), 0) + 512;
      pool.setCachedDiff(diffKey, fallbackPayload, cacheBytes);
    }
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'non_manifold',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: cloneDiffStats(fallbackStats),
      logs: allLogs.map((l) => ({ ...l })),
      rawOutput: [...allRawOutput],
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  // Strict priority 3: timeout
  if (siblingAbortCause === 'timeout' || passes.some((p) => p.timedOut)) {
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'csg_timeout',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'overlay',
        fallbackReason: 'csg_timeout',
      }),
      logs: allLogs,
      rawOutput: allRawOutput,
      timedOut: true,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  // Strict priority 4: external cancellation (not caused by internal sibling abort)
  if (siblingAbortCause === null && passes.some((p) => p.cancelled)) {
    return {
      ok: false,
      computationMode: 'overlay',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      logs: [{ severity: 'info', message: 'OpenSCAD diff cancelled.' }],
      rawOutput: allRawOutput,
      error: 'OpenSCAD diff cancelled.',
      cancelled: true,
      superseded: false,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  // Strict priority 5: per-channel extraction (empty boolean rc != 0 => valid "" channel, unless fatal error)
  const cleanLogs: LogEntry[] = [];
  const extractChannelOff = (res: WasmRenderResponse): string | null => {
    if (hasFatalCsgErrorLog(res.rawOutput)) {
      return null;
    }
    if (res.ok && res.data) {
      cleanLogs.push(...res.logs);
      return Buffer.from(res.data).toString('utf8');
    }
    if (!res.ok && isEmpty3dBooleanLog(res.rawOutput)) {
      for (const entry of res.logs) {
        if (!EMPTY_3D_OBJECT_LOG_RE.test(entry.message)) {
          cleanLogs.push(entry);
        }
      }
      return '';
    }
    return null;
  };

  const unchangedRaw = extractChannelOff(unchangedRes);
  const addedRaw = extractChannelOff(addedRes);
  const removedRaw = extractChannelOff(removedRes);

  if (unchangedRaw === null || addedRaw === null || removedRaw === null) {
    const diagnosticLogs = [...allLogs];
    for (const p of passes) {
      if (p.error && !p.cancelled && !p.superseded) {
        const alreadyLogged = diagnosticLogs.some((l) => l.message.includes(p.error!));
        if (!alreadyLogged) {
          diagnosticLogs.push({
            severity: 'warning',
            message: `3-way CSG diff fallback: ${p.error}`,
          });
        }
      }
    }
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'csg_failed',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'overlay',
        fallbackReason: 'csg_failed',
      }),
      logs: diagnosticLogs,
      rawOutput: allRawOutput,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  let unchangedOff = unchangedRaw;
  let addedOff = addedRaw;
  let removedOff = removedRaw;
  let unchangedMesh: ParsedMesh | null = null;
  let addedMesh: ParsedMesh | null = null;
  let removedMesh: ParsedMesh | null = null;

  try {
    if (unchangedOff.trim().length > 0) {
      const parsed = parseOffMesh(unchangedOff);
      if (parsed.triangleCount > 0) {
        unchangedMesh = parsed;
      } else {
        unchangedOff = '';
      }
    } else {
      unchangedOff = '';
    }
    if (addedOff.trim().length > 0) {
      const parsed = parseOffMesh(addedOff);
      if (parsed.triangleCount > 0) {
        addedMesh = parsed;
      } else {
        addedOff = '';
      }
    } else {
      addedOff = '';
    }
    if (removedOff.trim().length > 0) {
      const parsed = parseOffMesh(removedOff);
      if (parsed.triangleCount > 0) {
        removedMesh = parsed;
      } else {
        removedOff = '';
      }
    } else {
      removedOff = '';
    }
  } catch {
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'csg_parse_failed',
      unchangedOff: '',
      addedOff: '',
      removedOff: '',
      diffStats: computeThreeWayDiffStats({
        currentMesh: meshB,
        headMesh: meshA,
        computationMode: 'overlay',
        fallbackReason: 'csg_parse_failed',
      }),
      logs: allLogs,
      rawOutput: allRawOutput,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  const diffStats = computeThreeWayDiffStats({
    currentMesh: meshB,
    headMesh: meshA,
    computationMode: 'csg3',
    unchangedMesh,
    addedMesh,
    removedMesh,
  });

  if (!options?.bypassCache) {
    const cacheBytes =
      Buffer.byteLength(unchangedOff, 'utf8') +
      Buffer.byteLength(addedOff, 'utf8') +
      Buffer.byteLength(removedOff, 'utf8') +
      512;
    pool.setCachedDiff<CachedThreeWayDiffPayload>(
      diffKey,
      {
        computationMode: 'csg3',
        unchangedOff,
        addedOff,
        removedOff,
        diffStats: cloneDiffStats(diffStats),
        logs: cleanLogs.map((l) => ({ ...l })),
        rawOutput: [...allRawOutput],
      },
      cacheBytes
    );
  }

  return {
    ok: true,
    computationMode: 'csg3',
    unchangedOff,
    addedOff,
    removedOff,
    diffStats,
    logs: cleanLogs,
    rawOutput: allRawOutput,
    cacheHit: false,
    durationMs: elapsed(),
  };
}

/**
 * Computes an exact 3-channel 2D SVG boolean diff (`unchanged = A ∩ B`, `added = B − A`,
 * `removed = A − B`) using 3 parallel OpenSCAD WASM passes with world-frame `viewBox`
 * compensation (`translate([vb.x, vb.y - vb.h])`) and shared union `viewBox` normalization.
 */
export async function computeTwoWaySvgDiff(
  pool: WasmWorkerPool,
  aSvgText: string,
  bSvgText: string,
  options?: TwoWaySvgDiffOptions
): Promise<TwoWaySvgDiffResult> {
  const start = performance.now();
  const elapsed = (): number => Math.round(performance.now() - start);

  const maxSvgBytes =
    typeof options?.maxSvgBytes === 'number' && Number.isFinite(options.maxSvgBytes) && options.maxSvgBytes > 0
      ? Math.floor(options.maxSvgBytes)
      : DEFAULT_MAX_SVG_DIFF_BYTES;

  const totalInputBytes = Buffer.byteLength(aSvgText, 'utf8') + Buffer.byteLength(bSvgText, 'utf8');
  if (totalInputBytes > maxSvgBytes) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'svg_too_complex',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: [],
      rawOutput: [],
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  const hasSvgA = SVG_OPENING_TAG_RE.test(aSvgText);
  const hasSvgB = SVG_OPENING_TAG_RE.test(bSvgText);
  if (!hasSvgA || !hasSvgB) {
    return {
      ok: false,
      computationMode: 'overlay',
      fallbackReason: 'invalid_svg',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: [{ severity: 'error', message: 'Invalid SVG input: missing <svg> root element.' }],
      rawOutput: [],
      error: 'Invalid SVG input: missing <svg> root element.',
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  const hasGeomA = SVG_GEOMETRY_TAG_RE.test(aSvgText);
  const hasGeomB = SVG_GEOMETRY_TAG_RE.test(bSvgText);
  if (!hasGeomA || !hasGeomB) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedSvg: '',
      addedSvg: !hasGeomA && hasGeomB ? bSvgText : '',
      removedSvg: !hasGeomB && hasGeomA ? aSvgText : '',
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'empty_operand',
      durationMs: elapsed(),
    };
  }

  const aSha = createHash('sha256').update(aSvgText, 'utf8').digest('hex');
  const bSha = createHash('sha256').update(bSvgText, 'utf8').digest('hex');

  if (aSha === bSha) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedSvg: bSvgText,
      addedSvg: '',
      removedSvg: '',
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'identical',
      durationMs: elapsed(),
    };
  }

  const vbA = parseSvgViewBoxRect(aSvgText);
  const vbB = parseSvgViewBoxRect(bSvgText);
  const unionVb =
    vbA && vbB && vbA.hasMmDims && vbB.hasMmDims ? computeUnionSvgViewBox(vbA, vbB) : null;

  if (
    unionVb &&
    vbA &&
    vbB &&
    (vbA.x + vbA.w < vbB.x ||
      vbB.x + vbB.w < vbA.x ||
      vbA.y + vbA.h < vbB.y ||
      vbB.y + vbB.h < vbA.y)
  ) {
    if (options?.supersedeKey) {
      pool.supersede(options.supersedeKey);
    }
    return {
      ok: true,
      computationMode: 'csg3',
      unchangedSvg: '',
      addedSvg: rewriteSvgRootViewBox(bSvgText, unionVb),
      removedSvg: rewriteSvgRootViewBox(aSvgText, unionVb),
      logs: [],
      rawOutput: [],
      cacheHit: false,
      fastPath: 'disjoint',
      durationMs: elapsed(),
    };
  }

  const { wasmVersion } = await pool.ensureReady();
  const backend: RenderBackend = options?.backend === 'cgal' ? 'cgal' : 'manifold';
  const diffKey = computeDiffCacheKey('svg2', wasmVersion, backend, aSha, bSha);

  if (!options?.bypassCache) {
    const cached = pool.getCachedDiff<CachedTwoWaySvgDiffPayload>(diffKey);
    if (cached) {
      if (options?.supersedeKey) {
        pool.supersede(options.supersedeKey);
      }
      return {
        ok: true,
        computationMode: cached.computationMode,
        ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
        unchangedSvg: cached.unchangedSvg,
        addedSvg: cached.addedSvg,
        removedSvg: cached.removedSvg,
        logs: cached.logs.map((l) => ({ ...l })),
        rawOutput: [...cached.rawOutput],
        cacheHit: true,
        durationMs: elapsed(),
      };
    }
  }

  const groupId = pool.createSupersedeGroupId();
  if (options?.supersedeKey) {
    pool.supersede(options.supersedeKey, groupId);
  }

  const exprA =
    vbA && vbA.hasMmDims
      ? `translate([${normalizeSvgCoordZero(vbA.x)}, ${normalizeSvgCoordZero(vbA.y - vbA.h)}]) import("/work/a.svg");`
      : 'import("/work/a.svg");';
  const exprB =
    vbB && vbB.hasMmDims
      ? `translate([${normalizeSvgCoordZero(vbB.x)}, ${normalizeSvgCoordZero(vbB.y - vbB.h)}]) import("/work/b.svg");`
      : 'import("/work/b.svg");';

  const sharedOperands: WorkspaceFilePayload[] = [
    { path: 'a.svg', content: aSvgText, encoding: 'utf8' },
    { path: 'b.svg', content: bSvgText, encoding: 'utf8' },
  ];
  const baseArgs = [`--backend=${backend}`];
  const outputs: WasmOutputSpec[] = [{ path: '/out/model.svg', exportFormat: 'svg' }];

  let siblingAbortCause: 'timeout' | 'error' | null = null;

  const runPass = (entryName: string, scadExpr: string): Promise<WasmRenderResponse> =>
    pool
      .render({
        files: [{ path: entryName, content: scadExpr, encoding: 'utf8' }, ...sharedOperands],
        entryFile: entryName,
        backend,
        args: [...baseArgs],
        outputs,
        timeoutMs: options?.timeoutMs,
        supersedeKey: options?.supersedeKey,
        supersedeGroupId: groupId,
        requestKey: options?.requestKey,
        rpcRequestId: options?.rpcRequestId,
        bypassCache: true,
      })
      .then((res) => {
        if (siblingAbortCause === null) {
          if (res.timedOut) {
            siblingAbortCause = 'timeout';
            pool.cancelBySupersedeGroup(groupId);
          } else if (
            !res.ok &&
            !res.cancelled &&
            !res.superseded &&
            !isEmpty2dBooleanLog(res.rawOutput)
          ) {
            siblingAbortCause = 'error';
            pool.cancelBySupersedeGroup(groupId);
          }
        }
        return res;
      });

  const [unchangedRes, addedRes, removedRes] = await Promise.all([
    runPass('unchanged.scad', `intersection() { ${exprA} ${exprB} }\n`),
    runPass('added.scad', `difference() { ${exprB} ${exprA} }\n`),
    runPass('removed.scad', `difference() { ${exprA} ${exprB} }\n`),
  ]);

  const passes = [unchangedRes, addedRes, removedRes];
  const allRawOutput = passes.flatMap((p) => p.rawOutput);
  const allLogs = passes.flatMap((p) => p.logs);

  if (passes.some((p) => p.superseded)) {
    return {
      ok: false,
      computationMode: 'overlay',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: [{ severity: 'info', message: '2D diff superseded by a newer request.' }],
      rawOutput: allRawOutput,
      error: '2D diff superseded by a newer request.',
      cancelled: true,
      superseded: true,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  if (siblingAbortCause === 'timeout' || passes.some((p) => p.timedOut)) {
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'csg_timeout',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: allLogs,
      rawOutput: allRawOutput,
      timedOut: true,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  if (siblingAbortCause === null && passes.some((p) => p.cancelled)) {
    return {
      ok: false,
      computationMode: 'overlay',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: [{ severity: 'info', message: 'OpenSCAD 2D diff cancelled.' }],
      rawOutput: allRawOutput,
      error: 'OpenSCAD 2D diff cancelled.',
      cancelled: true,
      superseded: false,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  const cleanLogs: LogEntry[] = [];
  const extractChannelSvg = (res: WasmRenderResponse): string | null => {
    if (res.ok && res.data) {
      cleanLogs.push(...res.logs);
      const rawSvg = Buffer.from(res.data).toString('utf8');
      if (!SVG_GEOMETRY_TAG_RE.test(rawSvg)) {
        return '';
      }
      return unionVb ? rewriteSvgRootViewBox(rawSvg, unionVb) : rawSvg;
    }
    if (!res.ok && isEmpty2dBooleanLog(res.rawOutput)) {
      for (const entry of res.logs) {
        if (!EMPTY_2D_OBJECT_LOG_RE.test(entry.message)) {
          cleanLogs.push(entry);
        }
      }
      return '';
    }
    return null;
  };

  const unchangedSvg = extractChannelSvg(unchangedRes);
  const addedSvg = extractChannelSvg(addedRes);
  const removedSvg = extractChannelSvg(removedRes);

  if (unchangedSvg === null || addedSvg === null || removedSvg === null) {
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: 'csg_failed',
      unchangedSvg: '',
      addedSvg: '',
      removedSvg: '',
      logs: allLogs,
      rawOutput: allRawOutput,
      cacheHit: false,
      durationMs: elapsed(),
    };
  }

  if (!options?.bypassCache) {
    const cacheBytes =
      Buffer.byteLength(unchangedSvg, 'utf8') +
      Buffer.byteLength(addedSvg, 'utf8') +
      Buffer.byteLength(removedSvg, 'utf8') +
      512;
    pool.setCachedDiff<CachedTwoWaySvgDiffPayload>(
      diffKey,
      {
        computationMode: 'csg3',
        unchangedSvg,
        addedSvg,
        removedSvg,
        logs: cleanLogs.map((l) => ({ ...l })),
        rawOutput: [...allRawOutput],
      },
      cacheBytes
    );
  }

  return {
    ok: true,
    computationMode: 'csg3',
    unchangedSvg,
    addedSvg,
    removedSvg,
    logs: cleanLogs,
    rawOutput: allRawOutput,
    cacheHit: false,
    durationMs: elapsed(),
  };
}

