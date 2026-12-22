// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { computeThreeWayDiffStats, type ThreeWayDiffStats } from '../shared/geometryDiff.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import type {
  BoundingBox,
  DiffComputationMode,
  LogEntry,
  RenderBackend,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type {
  BundledFontData,
  WasmOutputSpec,
  WasmWorkerInitData,
  WasmWorkerJob,
  WasmWorkerOutboundMessage,
} from './wasmWorkerTypes.ts';

export const DEFAULT_RENDER_TIMEOUT_MS = 30_000;
export const DEFAULT_CACHE_MAX_ENTRIES = 128;
export const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

export const DEFAULT_MAX_WORKERS = 3;
export const MIN_ALLOWED_WORKERS = 1;
export const MAX_ALLOWED_WORKERS = 4;
export const DEFAULT_IDLE_WORKER_TTL_MS = 30_000;

export const DEFAULT_DIFF_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_DIFF_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_CSG_DIFF_TRIANGLES = 100_000;
export const DEFAULT_MAX_CSG_DIFF_OFF_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_SVG_DIFF_BYTES = 8 * 1024 * 1024; // 8 MiB

export const NON_MANIFOLD_LOG_RE =
  /Input mesh is not closed|NotManifold|PolySet -> Manifold conversion failed|Surface_mesh -> Manifold conversion failed|Non-manifold mesh (?:created|encountered)|The given mesh is not closed|The given mesh is invalid|Manifold creation initially failed|Manifold->PolySet failed/i;
export const EMPTY_3D_OBJECT_LOG_RE =
  /Current top level object is empty|Export failed,\s*empty geometry/i;
export const EMPTY_2D_OBJECT_LOG_RE =
  /Current top level object is empty|Export failed,\s*empty geometry|Current top level object is not a 2D object/i;
export const FATAL_CSG_ERROR_LOG_RE =
  /^ERROR:\s*(?:OFF File line|Failure trying to import|Can't open import file|Unsupported file format|CGAL error|Out of memory|Failed to parse file)/i;

const SVG_OPENING_TAG_RE = /<svg\b[^>]*>/i;
const SVG_GEOMETRY_TAG_RE = /<(?:path|polygon|rect|circle|ellipse|polyline|line)\b/i;

export type CustomizerOverrideValue = number | boolean | string | number[];

export interface WasmRenderRequest {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  args: string[];
  overrides?: Record<string, CustomizerOverrideValue>;
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  libraryFiles?: WorkspaceFilePayload[];
  preRunEnv?: Record<string, string>;
  timeoutMs?: number;
  supersedeKey?: string;
  /**
   * Optional cohort ID paired with `supersedeKey`.
   * Jobs sharing both the same `supersedeKey` AND the same `supersedeGroupId` run concurrently
   * without superseding one another, while a newer request with the same `supersedeKey` and a
   * different (or omitted) `supersedeGroupId` supersedes ALL jobs in the older cohort.
   */
  supersedeGroupId?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
  bypassCache?: boolean;
}

export interface WasmRenderResponse {
  ok: boolean;
  exitCode: number;
  data?: Uint8Array;
  outputs: Record<string, Uint8Array>;
  summaryJson?: string;
  logs: LogEntry[];
  rawOutput: string[];
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  cacheHit: boolean;
  depsSha256: string;
  cacheKey: string;
}

export interface SvgViewBoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
  hasMmDims: boolean;
}

export interface ThreeWayDiffOptions {
  backend?: RenderBackend;
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
  bypassCache?: boolean;
  maxTriangles?: number;
  maxOffBytes?: number;
  parsedA?: ParsedMesh;
  parsedB?: ParsedMesh;
}

export interface ThreeWayMeshDiffResult {
  ok: boolean;
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedOff: string;
  addedOff: string;
  removedOff: string;
  diffStats?: ThreeWayDiffStats;
  logs: LogEntry[];
  rawOutput: string[];
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  cacheHit: boolean;
  fastPath?: 'identical' | 'disjoint' | 'empty_operand';
  durationMs: number;
}

export interface TwoWaySvgDiffOptions {
  backend?: RenderBackend;
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
  bypassCache?: boolean;
  maxSvgBytes?: number;
}

export interface TwoWaySvgDiffResult {
  ok: boolean;
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedSvg: string;
  addedSvg: string;
  removedSvg: string;
  logs: LogEntry[];
  rawOutput: string[];
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  cacheHit: boolean;
  fastPath?: 'identical' | 'disjoint' | 'empty_operand';
  durationMs: number;
}

interface CachedRenderValue {
  exitCode: number;
  outputs: Record<string, Uint8Array>;
  primaryOutputPath?: string;
  summaryJson?: string;
  logs: LogEntry[];
  rawOutput: string[];
  byteSize: number;
}

interface CachedDiffEntry {
  value: unknown;
  byteSize: number;
}

interface IdleWorkerSlot {
  worker: Worker;
  reapTimer?: ReturnType<typeof setTimeout>;
}

function hashUpdateField(hash: ReturnType<typeof createHash>, label: string, value: string): void {
  hash.update(label);
  hash.update('\0');
  hash.update(String(Buffer.byteLength(value, 'utf8')));
  hash.update(':');
  hash.update(value);
  hash.update('\0');
}

function canonicalizeArgsForHash(args: string[]): string[] {
  const defineArgs: string[] = [];
  const otherArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '-D' && i + 1 < args.length) {
      defineArgs.push(args[i + 1]);
      i++;
    } else if (token.startsWith('-D') && token.length > 2) {
      defineArgs.push(token.slice(2));
    } else {
      otherArgs.push(token);
    }
  }
  defineArgs.sort();
  return [...otherArgs, ...defineArgs.map((d) => `-D=${d}`)];
}

export function computeDepsSha256(params: {
  entryFile: string;
  files: WorkspaceFilePayload[];
  libraryFiles?: WorkspaceFilePayload[];
  overrides?: Record<string, CustomizerOverrideValue>;
}): string {
  const hash = createHash('sha256');
  hashUpdateField(hash, 'entry', params.entryFile);

  const sortedFiles = [...params.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sortedFiles) {
    hashUpdateField(hash, 'file.path', f.path);
    hashUpdateField(hash, 'file.enc', f.encoding);
    hashUpdateField(hash, 'file.content', f.content);
  }

  if (params.libraryFiles && params.libraryFiles.length > 0) {
    const sortedLibs = [...params.libraryFiles].sort((a, b) => a.path.localeCompare(b.path));
    for (const f of sortedLibs) {
      hashUpdateField(hash, 'lib.path', f.path);
      hashUpdateField(hash, 'lib.enc', f.encoding);
      hashUpdateField(hash, 'lib.content', f.content);
    }
  }

  if (params.overrides) {
    const sortedKeys = Object.keys(params.overrides).sort();
    for (const k of sortedKeys) {
      hashUpdateField(hash, 'override.k', k);
      hashUpdateField(hash, 'override.v', JSON.stringify(params.overrides[k]));
    }
  }

  return hash.digest('hex');
}

export function computeFontsSignature(fonts: BundledFontData[]): string {
  const hash = createHash('sha256');
  const sorted = [...fonts].sort((a, b) => a.name.localeCompare(b.name));
  for (const font of sorted) {
    hashUpdateField(hash, 'font.name', font.name);
    hash.update(font.bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeRenderCacheKey(params: {
  wasmVersion: string;
  fontsSignature: string;
  depsSha256: string;
  backend: RenderBackend;
  args: string[];
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  preRunEnv?: Record<string, string>;
}): string {
  const hash = createHash('sha256');
  hashUpdateField(hash, 'wasmVersion', params.wasmVersion);
  hashUpdateField(hash, 'fontsSig', params.fontsSignature);
  hashUpdateField(hash, 'deps', params.depsSha256);
  hashUpdateField(hash, 'backend', params.backend);

  for (const arg of canonicalizeArgsForHash(params.args)) {
    hashUpdateField(hash, 'arg', arg);
  }

  for (const out of params.outputs) {
    hashUpdateField(hash, 'out.path', out.path);
    hashUpdateField(hash, 'out.fmt', out.exportFormat ?? '');
  }

  hashUpdateField(hash, 'summary', params.includeSummary ? '1' : '0');

  if (params.preRunEnv) {
    for (const k of Object.keys(params.preRunEnv).sort()) {
      hashUpdateField(hash, 'env.k', k);
      hashUpdateField(hash, 'env.v', params.preRunEnv[k]);
    }
  }

  return hash.digest('hex');
}

export function resolveMaxWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENSCAD_MAX_WORKERS;
  if (!raw) {
    return DEFAULT_MAX_WORKERS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_MAX_WORKERS;
  }
  return Math.min(MAX_ALLOWED_WORKERS, Math.max(MIN_ALLOWED_WORKERS, parsed));
}

/**
 * Ensures `process.cwd()` points to an existing, un-replaced directory.
 * If the host's working directory was deleted or atomically replaced (e.g. during plugin
 * reinstall or temp workspace cleanup), switches `process.chdir()` to a durable fallback
 * (`$HOME`, `os.tmpdir()`, or `/`) so `node:worker_threads` and `path.resolve()` never
 * crash with `ENOENT: ... uv_cwd`.
 */
export function ensureValidProcessCwd(preferredDirs: readonly string[] = []): string | undefined {
  try {
    const current = process.cwd();
    if (current && existsSync(current)) {
      const dotStat = statSync('.');
      const pathStat = statSync(current);
      if (dotStat.dev === pathStat.dev && dotStat.ino === pathStat.ino) {
        return current;
      }
    }
  } catch {
    // Working directory was removed/unlinked (ENOENT uv_cwd)
  }

  const candidates = [...preferredDirs, homedir(), tmpdir(), '/'];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (existsSync(dir)) {
        process.chdir(dir);
        return dir;
      }
    } catch {
      // Try next durable fallback directory
    }
  }
  return undefined;
}

export function hasNonManifoldLog(rawOutput: readonly string[]): boolean {
  return rawOutput.some((line) => NON_MANIFOLD_LOG_RE.test(line));
}

export function hasFatalCsgErrorLog(rawOutput: readonly string[]): boolean {
  return rawOutput.some((line) => FATAL_CSG_ERROR_LOG_RE.test(line.trim()));
}

export function isUnrecoveredNonManifoldPass(res: Pick<WasmRenderResponse, 'ok' | 'data' | 'rawOutput'>): boolean {
  if (!hasNonManifoldLog(res.rawOutput)) {
    return false;
  }
  const hasExplicitError = res.rawOutput.some((line) => /^ERROR:/i.test(line.trim()));
  if (hasExplicitError) {
    return true;
  }
  const manifoldStatusOk = res.rawOutput.some((line) => /Status:\s+NoError/i.test(line));
  // OpenSCAD Manifold sometimes prints a repairable WARNING ("PolySet -> Manifold conversion failed: NotManifold" +
  // "Trying to repair and reconstruct mesh..") and then succeeds cleanly with Status: NoError and valid output.
  if (res.ok && res.data && res.data.length > 0 && manifoldStatusOk) {
    return false;
  }
  // Likewise, when a purely additive/subtractive diff repairs the input meshes cleanly with zero ERRORs
  // and the resulting boolean channel is legitimately empty, do not falsely abort as non_manifold.
  const attemptedRepair = res.rawOutput.some((line) =>
    /Trying to repair and reconstruct mesh/i.test(line)
  );
  if (!res.ok && attemptedRepair && isEmpty3dBooleanLog(res.rawOutput)) {
    return false;
  }
  return true;
}

export function isEmpty3dBooleanLog(rawOutput: readonly string[]): boolean {
  return (
    rawOutput.some((line) => EMPTY_3D_OBJECT_LOG_RE.test(line)) && !hasFatalCsgErrorLog(rawOutput)
  );
}

export function isEmpty2dBooleanLog(rawOutput: readonly string[]): boolean {
  return (
    rawOutput.some((line) => EMPTY_2D_OBJECT_LOG_RE.test(line)) && !hasFatalCsgErrorLog(rawOutput)
  );
}

export function areBoundingBoxesDisjoint(
  a: BoundingBox,
  b: BoundingBox,
  epsilon = 1e-6
): boolean {
  const eps = Number.isFinite(epsilon) && epsilon >= 0 ? epsilon : 1e-6;
  return (
    a.max[0] < b.min[0] - eps ||
    b.max[0] < a.min[0] - eps ||
    a.max[1] < b.min[1] - eps ||
    b.max[1] < a.min[1] - eps ||
    a.max[2] < b.min[2] - eps ||
    b.max[2] < a.min[2] - eps
  );
}

function normalizeSvgCoordZero(value: number): number {
  if (Object.is(value, -0) || Math.abs(value) < 1e-12) {
    return 0;
  }
  return Number(value.toFixed(6));
}

export function parseSvgViewBoxRect(svgText: string): SvgViewBoxRect | null {
  const openTagMatch = svgText.match(SVG_OPENING_TAG_RE);
  if (!openTagMatch) {
    return null;
  }
  const tag = openTagMatch[0];
  const vbMatch = tag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (!vbMatch) {
    return null;
  }
  const parts = vbMatch[1]
    .trim()
    .split(/[\s,]+/)
    .map((p) => Number.parseFloat(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) {
    return null;
  }
  const hasWidthMm = /\bwidth\s*=\s*["'][^"']*mm\s*["']/i.test(tag);
  const hasHeightMm = /\bheight\s*=\s*["'][^"']*mm\s*["']/i.test(tag);
  return { x, y, w, h, hasMmDims: hasWidthMm && hasHeightMm };
}

export function computeUnionSvgViewBox(
  a: SvgViewBoxRect,
  b: SvgViewBoxRect
): SvgViewBoxRect {
  const minX = Math.min(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxX = Math.max(a.x + a.w, b.x + b.w);
  const maxY = Math.max(a.y + a.h, b.y + b.h);
  return {
    x: normalizeSvgCoordZero(minX),
    y: normalizeSvgCoordZero(minY),
    w: normalizeSvgCoordZero(maxX - minX),
    h: normalizeSvgCoordZero(maxY - minY),
    hasMmDims: a.hasMmDims && b.hasMmDims,
  };
}

export function rewriteSvgRootViewBox(
  svgText: string,
  vb: Pick<SvgViewBoxRect, 'x' | 'y' | 'w' | 'h'>
): string {
  const match = svgText.match(SVG_OPENING_TAG_RE);
  if (!match || match.index === undefined) {
    return svgText;
  }

  const xStr = String(normalizeSvgCoordZero(vb.x));
  const yStr = String(normalizeSvgCoordZero(vb.y));
  const wStr = String(normalizeSvgCoordZero(vb.w));
  const hStr = String(normalizeSvgCoordZero(vb.h));
  const vbAttr = `viewBox="${xStr} ${yStr} ${wStr} ${hStr}"`;
  const widthAttr = `width="${wStr}mm"`;
  const heightAttr = `height="${hStr}mm"`;

  let tag = match[0];
  if (/\bwidth\s*=\s*["'][^"']*["']/i.test(tag)) {
    tag = tag.replace(/\bwidth\s*=\s*["'][^"']*["']/i, widthAttr);
  } else {
    tag = tag.replace(/\/?>$/, (end) => ` ${widthAttr}${end}`);
  }
  if (/\bheight\s*=\s*["'][^"']*["']/i.test(tag)) {
    tag = tag.replace(/\bheight\s*=\s*["'][^"']*["']/i, heightAttr);
  } else {
    tag = tag.replace(/\/?>$/, (end) => ` ${heightAttr}${end}`);
  }
  if (/\bviewBox\s*=\s*["'][^"']*["']/i.test(tag)) {
    tag = tag.replace(/\bviewBox\s*=\s*["'][^"']*["']/i, vbAttr);
  } else {
    tag = tag.replace(/\/?>$/, (end) => ` ${vbAttr}${end}`);
  }

  return `${svgText.slice(0, match.index)}${tag}${svgText.slice(match.index + match[0].length)}`;
}

function estimateCachedRenderBytes(entry: Omit<CachedRenderValue, 'byteSize'>): number {
  let bytes = 0;
  for (const [k, v] of Object.entries(entry.outputs)) {
    bytes += Buffer.byteLength(k, 'utf8') + v.byteLength;
  }
  if (entry.summaryJson) {
    bytes += Buffer.byteLength(entry.summaryJson, 'utf8');
  }
  for (const line of entry.rawOutput) {
    bytes += Buffer.byteLength(line, 'utf8');
  }
  for (const log of entry.logs) {
    bytes += Buffer.byteLength(log.message, 'utf8') + 32;
  }
  return Math.max(bytes, 64);
}

function cloneOutputMap(outputs: Record<string, Uint8Array>): Record<string, Uint8Array> {
  const cloned: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(outputs)) {
    cloned[k] = Uint8Array.from(v);
  }
  return cloned;
}

export class RenderLruCache {
  private readonly entries = new Map<string, CachedRenderValue>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private currentBytes = 0;

  constructor(maxEntries = DEFAULT_CACHE_MAX_ENTRIES, maxBytes = DEFAULT_CACHE_MAX_BYTES) {
    this.maxEntries = Math.max(1, maxEntries);
    this.maxBytes = Math.max(1024, maxBytes);
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  get(key: string, depsSha256: string): WasmRenderResponse | undefined {
    const existing = this.entries.get(key);
    if (!existing) {
      return undefined;
    }
    // Promote to MRU tail
    this.entries.delete(key);
    this.entries.set(key, existing);

    const outputs = cloneOutputMap(existing.outputs);
    const data = existing.primaryOutputPath ? outputs[existing.primaryOutputPath] : undefined;
    return {
      ok: true,
      exitCode: existing.exitCode,
      data,
      outputs,
      summaryJson: existing.summaryJson,
      logs: existing.logs.map((l) => ({ ...l })),
      rawOutput: [...existing.rawOutput],
      cacheHit: true,
      depsSha256,
      cacheKey: key,
    };
  }

  set(
    key: string,
    value: {
      exitCode: number;
      outputs: Record<string, Uint8Array>;
      primaryOutputPath?: string;
      summaryJson?: string;
      logs: LogEntry[];
      rawOutput: string[];
    }
  ): boolean {
    const storedOutputs = cloneOutputMap(value.outputs);
    const payload: Omit<CachedRenderValue, 'byteSize'> = {
      exitCode: value.exitCode,
      outputs: storedOutputs,
      primaryOutputPath: value.primaryOutputPath,
      summaryJson: value.summaryJson,
      logs: value.logs.map((l) => ({ ...l })),
      rawOutput: [...value.rawOutput],
    };
    const byteSize = estimateCachedRenderBytes(payload);
    if (byteSize > this.maxBytes) {
      return false;
    }

    const prev = this.entries.get(key);
    if (prev) {
      this.currentBytes -= prev.byteSize;
      this.entries.delete(key);
    }

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.currentBytes + byteSize > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.currentBytes -= oldest.byteSize;
    }

    this.entries.set(key, { ...payload, byteSize });
    this.currentBytes += byteSize;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

export function resolveDefaultRenderTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENSCAD_RENDER_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_RENDER_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 50) {
    return DEFAULT_RENDER_TIMEOUT_MS;
  }
  return Math.min(parsed, 600_000);
}

interface PendingJob {
  jobId: number;
  request: WasmRenderRequest;
  depsSha256: string;
  cacheKey: string;
  timeoutMs: number;
  resolve: (res: WasmRenderResponse) => void;
  worker?: Worker;
  timer?: ReturnType<typeof setTimeout>;
  cleanupListeners?: () => void;
  settled: boolean;
}

export interface WasmWorkerPoolOptions {
  wasmDir: string;
  workerScriptPath: string;
  fonts: BundledFontData[];
  fontsConfXml: string;
  defaultTimeoutMs?: number;
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
  maxWorkers?: number;
  idleWorkerTtlMs?: number;
}

export class WasmWorkerPool {
  private readonly options: WasmWorkerPoolOptions;
  private readonly cache: RenderLruCache;
  private readonly fontsSignature: string;
  private readonly maxWorkers: number;
  private readonly idleWorkerTtlMs: number;

  private readonly liveWorkers = new Set<Worker>();
  private readonly idleWorkers: IdleWorkerSlot[] = [];
  private readonly activeJobs = new Set<PendingJob>();
  private readonly queue: PendingJob[] = [];

  private readonly diffCache = new Map<string, CachedDiffEntry>();
  private diffCacheBytes = 0;

  private compiledModule: WebAssembly.Module | null = null;
  private wasmVersion = '';
  private jsPath = '';
  private wasmPath = '';
  private compilePromise: Promise<void> | null = null;

  private nextJobId = 0;
  private nextSupersedeGroupSeq = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: WasmWorkerPoolOptions) {
    this.options = options;
    this.cache = new RenderLruCache(options.cacheMaxEntries, options.cacheMaxBytes);
    this.fontsSignature = computeFontsSignature(options.fonts);
    this.maxWorkers =
      typeof options.maxWorkers === 'number' && Number.isFinite(options.maxWorkers)
        ? Math.min(MAX_ALLOWED_WORKERS, Math.max(MIN_ALLOWED_WORKERS, Math.floor(options.maxWorkers)))
        : resolveMaxWorkers();
    this.idleWorkerTtlMs =
      typeof options.idleWorkerTtlMs === 'number' &&
      Number.isFinite(options.idleWorkerTtlMs) &&
      options.idleWorkerTtlMs >= 0
        ? Math.floor(options.idleWorkerTtlMs)
        : DEFAULT_IDLE_WORKER_TTL_MS;
  }

  get cacheStats(): { entries: number; bytes: number } {
    return { entries: this.cache.size, bytes: this.cache.totalBytes };
  }

  get diffCacheStats(): { entries: number; bytes: number } {
    return { entries: this.diffCache.size, bytes: this.diffCacheBytes };
  }

  get maxWorkerCount(): number {
    return this.maxWorkers;
  }

  get activeJobCount(): number {
    return this.activeJobs.size;
  }

  get idleWorkerCount(): number {
    return this.idleWorkers.length;
  }

  get liveWorkerCount(): number {
    return this.liveWorkers.size;
  }

  get queuedJobCount(): number {
    return this.queue.length;
  }

  clearCache(): void {
    this.cache.clear();
    this.diffCache.clear();
    this.diffCacheBytes = 0;
  }

  createSupersedeGroupId(): string {
    return `grp_${++this.nextSupersedeGroupSeq}`;
  }

  getCachedDiff<T>(key: string): T | undefined {
    const existing = this.diffCache.get(key);
    if (!existing) {
      return undefined;
    }
    this.diffCache.delete(key);
    this.diffCache.set(key, existing);
    return existing.value as T;
  }

  setCachedDiff<T>(key: string, value: T, byteSize: number): boolean {
    const safeBytes = Math.max(64, Math.floor(byteSize));
    if (safeBytes > DEFAULT_DIFF_CACHE_MAX_BYTES) {
      return false;
    }
    const prev = this.diffCache.get(key);
    if (prev) {
      this.diffCacheBytes -= prev.byteSize;
      this.diffCache.delete(key);
    }
    while (
      this.diffCache.size > 0 &&
      (this.diffCache.size >= DEFAULT_DIFF_CACHE_MAX_ENTRIES ||
        this.diffCacheBytes + safeBytes > DEFAULT_DIFF_CACHE_MAX_BYTES)
    ) {
      const oldestKey = this.diffCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.diffCache.get(oldestKey)!;
      this.diffCache.delete(oldestKey);
      this.diffCacheBytes -= oldest.byteSize;
    }
    this.diffCache.set(key, { value, byteSize: safeBytes });
    this.diffCacheBytes += safeBytes;
    return true;
  }

  async ensureReady(): Promise<{ wasmVersion: string }> {
    if (this.disposed) {
      throw new Error('WasmWorkerPool has been disposed.');
    }
    if (!this.compiledModule) {
      await this.ensureCompiled();
    }
    if (this.disposed) {
      throw new Error('WasmWorkerPool has been disposed.');
    }
    return { wasmVersion: this.wasmVersion };
  }

  private async ensureCompiled(): Promise<void> {
    if (this.compiledModule) {
      return;
    }
    if (this.compilePromise) {
      return this.compilePromise;
    }
    this.compilePromise = (async () => {
      try {
        const jsPath = join(this.options.wasmDir, 'openscad.js');
        const wasmPath = join(this.options.wasmDir, 'openscad.wasm');
        if (!existsSync(jsPath) || !existsSync(wasmPath)) {
          throw new Error(
            `OpenSCAD WebAssembly files not found in ${this.options.wasmDir}. ` +
              `Run "npm run fetch-wasm && npm run build:plugin" to bundle OpenSCAD-2026.11-RC1 WebAssembly.`
          );
        }
        if (!existsSync(this.options.workerScriptPath)) {
          throw new Error(
            `OpenSCAD WASM worker script not found at ${this.options.workerScriptPath}. ` +
              `Run "npm run build:plugin" to generate wasm-worker.mjs.`
          );
        }

        const wasmBytes = readFileSync(wasmPath);
        this.wasmVersion = createHash('sha256').update(wasmBytes).digest('hex').slice(0, 16);
        this.compiledModule = await WebAssembly.compile(wasmBytes);
        this.jsPath = jsPath;
        this.wasmPath = wasmPath;
      } finally {
        this.compilePromise = null;
      }
    })();
    return this.compilePromise;
  }

  private removeIdleWorker(worker: Worker): void {
    const idx = this.idleWorkers.findIndex((s) => s.worker === worker);
    if (idx !== -1) {
      const slot = this.idleWorkers[idx];
      if (slot.reapTimer) {
        clearTimeout(slot.reapTimer);
        slot.reapTimer = undefined;
      }
      this.idleWorkers.splice(idx, 1);
    }
  }

  private reapIdleSlot(slot: IdleWorkerSlot): void {
    slot.reapTimer = undefined;
    const idx = this.idleWorkers.indexOf(slot);
    if (idx === -1) {
      return;
    }
    // Always preserve 1 warm unref'd standby worker
    if (this.idleWorkers.length <= 1) {
      return;
    }
    this.idleWorkers.splice(idx, 1);
    void slot.worker.terminate().catch(() => {
      // Ignore already-exited worker
    });
  }

  private spawnWorker(): Worker {
    if (!this.compiledModule) {
      throw new Error('Cannot spawn WASM worker before module compilation.');
    }
    // Heal deleted/replaced process working directory before spawning a new worker thread,
    // otherwise Node's worker_threads ESM loader throws ENOENT (uv_cwd) during startup.
    ensureValidProcessCwd();
    const initData: WasmWorkerInitData = {
      compiledWasmModule: this.compiledModule,
      jsPath: this.jsPath,
      wasmPath: this.wasmPath,
      fonts: this.options.fonts,
      fontsConfXml: this.options.fontsConfXml,
    };
    const worker = new Worker(this.options.workerScriptPath, {
      workerData: initData,
      execArgv: [],
    });
    this.liveWorkers.add(worker);
    worker.on('exit', () => {
      this.liveWorkers.delete(worker);
      this.removeIdleWorker(worker);
    });
    worker.on('error', () => {
      // Handled per active job; prevent unhandled error event on idle worker
      this.removeIdleWorker(worker);
    });
    return worker;
  }

  private prewarmStandbyWorker(): void {
    if (
      this.disposed ||
      this.idleWorkers.length > 0 ||
      this.activeJobs.size > 0 ||
      !this.compiledModule ||
      this.liveWorkers.size >= this.maxWorkers
    ) {
      return;
    }
    try {
      const standby = this.spawnWorker();
      standby.unref();
      this.idleWorkers.push({ worker: standby });
    } catch {
      // Ignore prewarm failures; next render will surface any real error
    }
  }

  private takeWorker(): Worker {
    const slot = this.idleWorkers.pop();
    if (slot) {
      if (slot.reapTimer) {
        clearTimeout(slot.reapTimer);
        slot.reapTimer = undefined;
      }
      slot.worker.ref();
      return slot.worker;
    }
    return this.spawnWorker();
  }

  private releaseWorker(worker: Worker): void {
    worker.removeAllListeners('message');
    if (this.disposed || !this.liveWorkers.has(worker)) {
      void worker.terminate().catch(() => {});
      return;
    }
    if (this.idleWorkers.length >= this.maxWorkers) {
      void worker.terminate().catch(() => {});
      return;
    }

    worker.unref();
    if (this.idleWorkers.length >= 1) {
      // Surplus worker beyond primary warm standby
      if (this.idleWorkerTtlMs === 0) {
        void worker.terminate().catch(() => {});
        return;
      }
      const slot: IdleWorkerSlot = { worker };
      this.idleWorkers.push(slot);
      slot.reapTimer = setTimeout(() => this.reapIdleSlot(slot), this.idleWorkerTtlMs);
      slot.reapTimer.unref();
      return;
    }

    // Index 0 = primary warm unref'd standby worker
    this.idleWorkers.push({ worker });
  }

  private detachActiveJob(job: PendingJob): Worker | undefined {
    this.activeJobs.delete(job);
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.cleanupListeners?.();
    job.cleanupListeners = undefined;
    const worker = job.worker;
    job.worker = undefined;
    return worker;
  }

  private settleJob(job: PendingJob, res: WasmRenderResponse): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.resolve(res);
  }

  private makeAbortedResponse(
    job: PendingJob,
    reason: { timedOut?: boolean; cancelled?: boolean; superseded?: boolean; error: string }
  ): WasmRenderResponse {
    return {
      ok: false,
      exitCode: 1,
      outputs: {},
      logs: [
        {
          severity: reason.cancelled ? 'info' : 'error',
          message: reason.error,
        },
      ],
      rawOutput: [],
      error: reason.error,
      timedOut: reason.timedOut,
      cancelled: reason.cancelled,
      superseded: reason.superseded,
      cacheHit: false,
      depsSha256: job.depsSha256,
      cacheKey: job.cacheKey,
    };
  }

  private startJob(job: PendingJob): void {
    ensureValidProcessCwd();
    let worker: Worker;
    try {
      worker = this.takeWorker();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.settleJob(job, this.makeAbortedResponse(job, { error: msg }));
      return;
    }

    this.activeJobs.add(job);
    job.worker = worker;

    const onMessage = (msg: WasmWorkerOutboundMessage): void => {
      if (!this.activeJobs.has(job)) return;
      if (msg.type === 'ready') return;
      if (msg.type === 'init-error') {
        const w = this.detachActiveJob(job);
        if (w) void w.terminate().catch(() => {});
        this.settleJob(job, this.makeAbortedResponse(job, { error: msg.error }));
        this.pumpQueue();
        return;
      }
      if (msg.type !== 'result' || msg.jobId !== job.jobId) return;

      const w = this.detachActiveJob(job);
      if (w) {
        this.releaseWorker(w);
      }

      const primaryPath = job.request.outputs[0]?.path;
      const response: WasmRenderResponse = {
        ok: msg.ok,
        exitCode: msg.exitCode,
        data: msg.data,
        outputs: msg.outputs,
        summaryJson: msg.summaryJson,
        logs: msg.logs,
        rawOutput: msg.rawOutput,
        error: msg.error,
        cacheHit: false,
        depsSha256: job.depsSha256,
        cacheKey: job.cacheKey,
      };

      if (msg.ok && !job.request.bypassCache) {
        this.cache.set(job.cacheKey, {
          exitCode: msg.exitCode,
          outputs: msg.outputs,
          primaryOutputPath: primaryPath,
          summaryJson: msg.summaryJson,
          logs: msg.logs,
          rawOutput: msg.rawOutput,
        });
      }

      this.settleJob(job, response);
      this.pumpQueue();
    };

    const onError = (err: Error): void => {
      if (!this.activeJobs.has(job)) return;
      const w = this.detachActiveJob(job);
      if (w) void w.terminate().catch(() => {});
      this.settleJob(
        job,
        this.makeAbortedResponse(job, {
          error: `OpenSCAD WASM worker crashed: ${err.message}`,
        })
      );
      if (!this.disposed) {
        if (this.queue.length > 0) {
          this.pumpQueue();
        } else if (this.activeJobs.size === 0 && this.idleWorkers.length === 0) {
          this.prewarmStandbyWorker();
        }
      }
    };

    const onExit = (code: number): void => {
      if (!this.activeJobs.has(job)) return;
      this.detachActiveJob(job);
      this.settleJob(
        job,
        this.makeAbortedResponse(job, {
          error: `OpenSCAD WASM worker exited unexpectedly (code ${code}).`,
        })
      );
      if (!this.disposed) {
        if (this.queue.length > 0) {
          this.pumpQueue();
        } else if (this.activeJobs.size === 0 && this.idleWorkers.length === 0) {
          this.prewarmStandbyWorker();
        }
      }
    };

    const cleanupListeners = (): void => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    job.cleanupListeners = cleanupListeners;

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    job.timer = setTimeout(() => {
      if (!this.activeJobs.has(job)) return;
      const w = this.detachActiveJob(job);
      if (w) void w.terminate().catch(() => {});
      this.settleJob(
        job,
        this.makeAbortedResponse(job, {
          timedOut: true,
          error: `OpenSCAD render timed out after ${job.timeoutMs} ms. Simplify geometry, lower $fn, or increase OPENSCAD_RENDER_TIMEOUT_MS.`,
        })
      );
      if (!this.disposed) {
        if (this.queue.length > 0) {
          this.pumpQueue();
        } else if (this.activeJobs.size === 0 && this.idleWorkers.length === 0) {
          this.prewarmStandbyWorker();
        }
      }
    }, job.timeoutMs);

    const payload: WasmWorkerJob = {
      jobId: job.jobId,
      files: job.request.files,
      entryFile: job.request.entryFile,
      args: job.request.args,
      outputs: job.request.outputs,
      includeSummary: job.request.includeSummary,
      libraryFiles: job.request.libraryFiles,
      preRunEnv: job.request.preRunEnv,
    };
    worker.postMessage(payload);
  }

  private pumpQueue(): void {
    while (!this.disposed && this.activeJobs.size < this.maxWorkers && this.queue.length > 0) {
      const job = this.queue.shift()!;
      if (job.settled) {
        continue;
      }

      if (!job.request.bypassCache) {
        const cached = this.cache.get(job.cacheKey, job.depsSha256);
        if (cached) {
          this.settleJob(job, cached);
          continue;
        }
      }

      this.startJob(job);
    }
  }

  async render(request: WasmRenderRequest): Promise<WasmRenderResponse> {
    if (this.disposed) {
      throw new Error('WasmWorkerPool has been disposed.');
    }

    if (!this.compiledModule) {
      await this.ensureCompiled();
      if (this.disposed) {
        throw new Error('WasmWorkerPool has been disposed.');
      }
    }

    const outputs =
      request.outputs.length > 0
        ? request.outputs
        : [{ path: '/out/model.off', exportFormat: 'off' as const }];
    const normalizedReq: WasmRenderRequest = { ...request, outputs };

    const depsSha256 = computeDepsSha256({
      entryFile: normalizedReq.entryFile,
      files: normalizedReq.files,
      libraryFiles: normalizedReq.libraryFiles,
      overrides: normalizedReq.overrides,
    });
    const cacheKey = computeRenderCacheKey({
      wasmVersion: this.wasmVersion,
      fontsSignature: this.fontsSignature,
      depsSha256,
      backend: normalizedReq.backend,
      args: normalizedReq.args,
      outputs,
      includeSummary: normalizedReq.includeSummary,
      preRunEnv: normalizedReq.preRunEnv,
    });

    if (!normalizedReq.bypassCache) {
      const hit = this.cache.get(cacheKey, depsSha256);
      if (hit) {
        if (normalizedReq.supersedeKey) {
          this.supersede(normalizedReq.supersedeKey, normalizedReq.supersedeGroupId);
        }
        return hit;
      }
    }

    if (normalizedReq.supersedeKey) {
      this.supersede(normalizedReq.supersedeKey, normalizedReq.supersedeGroupId);
    }

    const defaultTimeout = this.options.defaultTimeoutMs ?? resolveDefaultRenderTimeoutMs();
    const timeoutMs =
      typeof normalizedReq.timeoutMs === 'number' &&
      Number.isFinite(normalizedReq.timeoutMs) &&
      normalizedReq.timeoutMs >= 50
        ? Math.min(Math.round(normalizedReq.timeoutMs), 600_000)
        : defaultTimeout;

    return await new Promise<WasmRenderResponse>((resolveJob) => {
      const pending: PendingJob = {
        jobId: ++this.nextJobId,
        request: normalizedReq,
        depsSha256,
        cacheKey,
        timeoutMs,
        resolve: resolveJob,
        settled: false,
      };
      this.queue.push(pending);
      this.pumpQueue();
    });
  }

  private cancelMatching(
    predicate: (job: PendingJob) => boolean,
    reason: { cancelled?: boolean; superseded?: boolean; error: string }
  ): number {
    let count = 0;

    // Step 1: Cancel matching queued jobs
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i];
      if (predicate(queued)) {
        this.queue.splice(i, 1);
        this.settleJob(queued, this.makeAbortedResponse(queued, reason));
        count++;
      }
    }

    // Step 2: Snapshot matching active jobs
    const matchingActive = [...this.activeJobs].filter(predicate);

    // Step 3: Detach, terminate, and settle each matching active job
    for (const job of matchingActive) {
      const w = this.detachActiveJob(job);
      if (w) {
        void w.terminate().catch(() => {});
      }
      this.settleJob(job, this.makeAbortedResponse(job, reason));
      count++;
    }

    // Step 4: Refill slots or prewarm standby once after atomic batch cancel
    if (!this.disposed && matchingActive.length > 0) {
      if (this.queue.length > 0) {
        this.pumpQueue();
      } else if (this.activeJobs.size === 0 && this.idleWorkers.length === 0) {
        this.prewarmStandbyWorker();
      }
    }

    return count;
  }

  supersede(supersedeKey: string, excludeGroupId?: string): number {
    return this.cancelMatching(
      (j) =>
        j.request.supersedeKey === supersedeKey &&
        (!excludeGroupId || j.request.supersedeGroupId !== excludeGroupId),
      {
        cancelled: true,
        superseded: true,
        error: 'Render superseded by a newer request.',
      }
    );
  }

  cancelBySupersedeGroup(groupId: string): number {
    return this.cancelMatching((j) => j.request.supersedeGroupId === groupId, {
      cancelled: true,
      error: 'Sibling diff pass aborted.',
    });
  }

  cancelAll(): number {
    return this.cancelMatching(() => true, {
      cancelled: true,
      error: 'OpenSCAD render cancelled.',
    });
  }

  cancel(requestKey?: string): number {
    if (requestKey) {
      return this.cancelMatching(
        (j) => j.request.requestKey === requestKey || j.request.supersedeKey === requestKey,
        { cancelled: true, error: 'OpenSCAD render cancelled.' }
      );
    }
    return this.cancelAll();
  }

  cancelByRpcId(rpcRequestId: string | number): number {
    return this.cancelMatching((j) => j.request.rpcRequestId === rpcRequestId, {
      cancelled: true,
      error: 'OpenSCAD render cancelled by host notification.',
    });
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;

    this.disposePromise = (async () => {
      const reason = { cancelled: true, error: 'OpenSCAD WASM worker pool shutting down.' };

      for (const slot of this.idleWorkers) {
        if (slot.reapTimer) {
          clearTimeout(slot.reapTimer);
          slot.reapTimer = undefined;
        }
      }
      this.idleWorkers.length = 0;

      while (this.queue.length > 0) {
        const queued = this.queue.shift()!;
        this.settleJob(queued, this.makeAbortedResponse(queued, reason));
      }

      const activeSnapshot = [...this.activeJobs];
      for (const active of activeSnapshot) {
        this.detachActiveJob(active);
        this.settleJob(active, this.makeAbortedResponse(active, reason));
      }

      const workersToKill = Array.from(this.liveWorkers);
      this.liveWorkers.clear();
      await Promise.all(
        workersToKill.map((w) =>
          w.terminate().catch(() => {
            // Ignore terminate race on already-exited worker
          })
        )
      );
    })();

    return this.disposePromise;
  }
}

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

export function resolveWorkerScriptPath(serverDir: string, pluginRoot: string): string {
  const candidates = [
    join(serverDir, 'wasm-worker.mjs'),
    join(pluginRoot, 'scripts', 'wasm-worker.mjs'),
    resolve(dirname(serverDir), 'scripts', 'wasm-worker.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(serverDir, 'wasm-worker.mjs');
}
