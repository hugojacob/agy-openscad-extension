// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash, randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzip, gzipSync } from 'node:zlib';
import {
  withAdvisoryFileLockAsync,
  writeFileAtomicSafe,
  writeFileAtomicSafeAsync,
} from './atomicFs.ts';
import {
  buildIterationParameterSnapshot,
  computeCompactUnifiedDiff,
  generateFallbackIterationDescription,
  normalizeIterationDescription,
  selectStandaloneTimelineEntries,
  shouldDeduplicateConsecutiveIteration,
} from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  DiffChannelRole,
  IterationStatus,
  IterationSummary,
  IterationTrigger,
  LogEntry,
  ParameterValue,
  RenderBackend,
  StandaloneTimelineEntry,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import { MAX_SPATIAL_PINS, type BoundsOffsets, type SpatialPin } from '../shared/spatialPins.ts';

export const MAX_ITERATIONS_PER_MODEL = 50;
export const MAX_ITERATION_STORE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const VALID_MODEL_KEY_RE = /^[0-9a-f]{64}$/;
export const VALID_ITERATION_ID_RE = /^iter_\d{4,}_[0-9a-f]{8}$/;

const ITERATION_SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const ITERATION_STORE_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ITERATION_OVERRIDE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ITERATION_PIN_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ITERATION_STALE_TMP_MS = 60_000;
const ITERATION_MIN_TOTAL_BYTES = 4096;

const iterStoreGzipAsync = promisify(gzip);

function iterStoreReadTextOrGzipSync(filePath: string): string {
  const raw = readFileSync(filePath);
  if (filePath.endsWith('.gz') || (raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b)) {
    return gunzipSync(raw).toString('utf8');
  }
  return raw.toString('utf8');
}

export interface ResolvedModelIdentity {
  modelKey: string;
  canonicalId: string;
  displayName: string;
  isInline: boolean;
  isUnnamedInline: boolean;
  filePath?: string;
}

export interface StoredModelInfo {
  modelKey: string;
  canonicalId: string;
  displayName: string;
  filePath?: string;
  isInline: boolean;
  nextIndex: number;
}

export interface IterationStoreOptions {
  rootDir?: string;
  maxIterationsPerModel?: number;
  maxTotalBytes?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * When false (default for Git-backed `.openscad_history/`), stores iteration bundles as plain
   * UTF-8 `.bundle.json` so Git compresses and delta-packs them directly without double-gzipping.
   * Defaults to true for standalone `${PLUGIN_DATA}/iterations` stores.
   */
  compressBundles?: boolean;
  /**
   * Subdirectory under `<modelKey>/` where derived rendered mesh caches (`*.off.gz` / `*.svg.gz`)
   * are written. Use `'cache'` for Git-backed `.openscad_history/` so derived meshes stay untracked.
   */
  meshSubdir?: 'items' | 'cache';
  /**
   * When true (default for Git-backed `.openscad_history/`), stores `.scad` and dependency files
   * outside `.bundle.json` (in `<modelKey>/source/` for clean native Git diffs and in
   * `<modelKey>/items/<iterId>/` for instant local per-iteration lookup/diffing) so `.bundle.json`
   * contains pure metadata without JSON-escaped source code.
   */
  externalizeFiles?: boolean;
}

export interface ExternalIterationFileRef {
  path: string;
  encoding: 'utf8' | 'base64';
  external: true;
}

export interface RecordIterationInput {
  filePath?: string;
  displayName?: string;
  trigger: Exclude<IterationTrigger, 'git_head'>;
  status: IterationStatus;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  backend: RenderBackend;
  depsSha256: string;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
  overrides?: Record<string, number | boolean | string | number[]>;
  parameters?: CustomizerParameter[];
  logs?: LogEntry[];
  triangleCount?: number;
  bounds?: BoundingBox;
  errorSummary?: string;
  description?: string;
  triggeringPins?: SpatialPin[];
  dataText?: string;
  timestamp?: number;
}

export interface RecordIterationResult {
  modelKey: string;
  isInline: boolean;
  iteration: IterationSummary;
  deduplicated: boolean;
  iterations: IterationSummary[];
  evictedMeshes: number;
  evictedIterations: number;
}

export interface LoadedIterationRecord {
  summary: IterationSummary;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
  overrides: Record<string, ParameterValue>;
  backend: RenderBackend;
  format: 'off' | 'svg';
  parameters: CustomizerParameter[];
  parameterState: Record<string, ParameterValue>;
  parameterMetadataMissing?: boolean;
  triggeringPins?: SpatialPin[];
  missingExternalFiles?: ExternalIterationFileRef[];
  logs: LogEntry[];
  dataText?: string;
  needsRerender: boolean;
}

export interface LegacyParameterMigrationResult {
  migratedCount: number;
  missingCount: number;
  totalCount: number;
  iterations: IterationSummary[];
}

export interface IterationDiffContextItem {
  iterationId: string;
  iterationLabel: string;
  targetIterationId: string;
  targetLabel: string;
  unifiedDiff: string;
}

interface StoredIterationMeta {
  id: string;
  index: number;
  label: string;
  timestamp: number;
  trigger: Exclude<IterationTrigger, 'git_head'>;
  status: IterationStatus;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  backend: RenderBackend;
  depsSha256: string;
  displayName: string;
  entryFile: string;
  triangleCount?: number;
  bounds?: BoundingBox;
  errorSummary?: string;
  description?: string;
  parameterState?: Record<string, ParameterValue>;
  parameterCount?: number;
  parameterMetadataMissing?: boolean;
  triggeringPinCount?: number;
  hasCachedMesh: boolean;
  meshFileName?: string;
  meshBytesDisk?: number;
  bundleFileName: string;
  bundleBytesDisk: number;
}

interface StoredModelManifest {
  schemaVersion: 1;
  modelKey: string;
  canonicalId: string;
  displayName: string;
  filePath?: string;
  isInline: boolean;
  nextIndex: number;
  updatedAt: number;
  iterations: StoredIterationMeta[];
}

interface StoredIterationBundle {
  schemaVersion: 1 | 2;
  id: string;
  entryFile: string;
  sourceCode?: string;
  externalFilesDir?: string;
  files: Array<WorkspaceFilePayload | ExternalIterationFileRef>;
  overrides: Record<string, ParameterValue>;
  backend: RenderBackend;
  parameters?: CustomizerParameter[];
  parameterState?: Record<string, ParameterValue>;
  triggeringPins?: SpatialPin[];
  logs: LogEntry[];
  errorSummary?: string;
  description?: string;
}

interface StoredPinsFile {
  schemaVersion: 1;
  modelKey: string;
  updatedAt: number;
  pins: SpatialPin[];
}

function iterStoreSafeHomedir(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function iterStoreSha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function iterStoreShortIdHash(
  modelKey: string,
  index: number,
  depsSha256: string,
  timestamp: number
): string {
  return createHash('sha256')
    .update(`${modelKey}\0${index}\0${depsSha256}\0${timestamp}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
}

export function isValidModelKey(modelKey: string): boolean {
  return typeof modelKey === 'string' && VALID_MODEL_KEY_RE.test(modelKey);
}

export function isValidIterationId(iterationId: string): boolean {
  return typeof iterationId === 'string' && VALID_ITERATION_ID_RE.test(iterationId);
}

/**
 * Resolves the disk-backed iteration storage root strictly outside user Git repositories.
 * Precedence:
 * 1. OPENSCAD_ITERATIONS_DIR
 * 2. ${PLUGIN_DATA}/iterations
 * 3. ${OPENSCAD_PLUGIN_DATA}/iterations
 * 4. OS user cache dir (LOCALAPPDATA / Library/Caches / XDG_CACHE_HOME / ~/.cache)
 * 5. tmpdir()/openscad-iterations
 */
export function resolveIterationStoreDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const explicit = env.OPENSCAD_ITERATIONS_DIR?.trim();
  if (explicit) {
    return resolve(explicit);
  }

  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return join(resolve(pluginData), 'iterations');
  }

  const pluginDataAlias = env.OPENSCAD_PLUGIN_DATA?.trim();
  if (pluginDataAlias) {
    return join(resolve(pluginDataAlias), 'iterations');
  }

  const useOsHome = env === process.env;
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return join(resolve(localAppData), 'openscad-preview', 'iterations');
    }
    const winHome =
      env.USERPROFILE?.trim() || env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (winHome) {
      return join(resolve(winHome), 'AppData', 'Local', 'openscad-preview', 'iterations');
    }
  } else if (platform === 'darwin') {
    const macHome = env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (macHome) {
      return join(resolve(macHome), 'Library', 'Caches', 'openscad-preview', 'iterations');
    }
  } else {
    const xdgCache = env.XDG_CACHE_HOME?.trim();
    if (xdgCache) {
      return join(resolve(xdgCache), 'openscad-preview', 'iterations');
    }
    const posixHome = env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (posixHome) {
      return join(resolve(posixHome), '.cache', 'openscad-preview', 'iterations');
    }
  }

  return join(tmpdir(), 'openscad-iterations');
}

/**
 * Computes a deterministic 64-hex SHA-256 model timeline key scoped by canonical file realpath
 * (for workspace files) or normalized displayName (for inline snippets).
 */
export function computeModelKey(input: {
  filePath?: string;
  displayName?: string;
}): ResolvedModelIdentity {
  const rawFile = input.filePath?.trim();
  if (rawFile) {
    const abs = resolve(rawFile);
    let canonicalPath = abs;
    try {
      canonicalPath = realpathSync(abs);
    } catch {
      // File may not exist yet; fall back to resolved absolute path
    }
    const canonicalId = `file:${canonicalPath}`;
    const displayName = input.displayName?.trim() || basename(canonicalPath) || 'model.scad';
    return {
      modelKey: iterStoreSha256Hex(canonicalId),
      canonicalId,
      displayName,
      isInline: false,
      isUnnamedInline: false,
      filePath: canonicalPath,
    };
  }

  const normalizedName = (input.displayName ?? '').trim().replace(/\s+/g, ' ');
  const isUnnamedInline = !normalizedName || normalizedName.toLowerCase() === 'model.scad';
  const canonicalId = isUnnamedInline
    ? 'inline:__unnamed__'
    : `inline:${normalizedName.toLowerCase()}`;
  const displayName = normalizedName || 'model.scad';

  return {
    modelKey: iterStoreSha256Hex(canonicalId),
    canonicalId,
    displayName,
    isInline: true,
    isUnnamedInline,
  };
}

function iterStoreIsFiniteVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    Number.isFinite(v[0]) &&
    typeof v[1] === 'number' &&
    Number.isFinite(v[1]) &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[2])
  );
}

function iterStoreSanitizeBounds(raw: unknown): BoundingBox | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (
    !iterStoreIsFiniteVec3(obj.min) ||
    !iterStoreIsFiniteVec3(obj.max) ||
    !iterStoreIsFiniteVec3(obj.size) ||
    !iterStoreIsFiniteVec3(obj.center) ||
    typeof obj.radius !== 'number' ||
    !Number.isFinite(obj.radius) ||
    obj.radius < 0
  ) {
    return undefined;
  }
  return {
    min: [obj.min[0], obj.min[1], obj.min[2]],
    max: [obj.max[0], obj.max[1], obj.max[2]],
    size: [obj.size[0], obj.size[1], obj.size[2]],
    center: [obj.center[0], obj.center[1], obj.center[2]],
    radius: obj.radius,
  };
}

function iterStoreSanitizeBoundsOffsets(raw: unknown): BoundsOffsets | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const keys = ['fromMinX', 'fromMaxX', 'fromMinY', 'fromMaxY', 'fromMinZ', 'fromMaxZ'] as const;
  for (const key of keys) {
    if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) {
      return null;
    }
  }
  return {
    fromMinX: obj.fromMinX as number,
    fromMaxX: obj.fromMaxX as number,
    fromMinY: obj.fromMinY as number,
    fromMaxY: obj.fromMaxY as number,
    fromMinZ: obj.fromMinZ as number,
    fromMaxZ: obj.fromMaxZ as number,
  };
}

function iterStoreSanitizeOverrides(
  raw: unknown
): Record<string, number | boolean | string | number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, number | boolean | string | number[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ITERATION_OVERRIDE_KEY_RE.test(k) || ITERATION_STORE_FORBIDDEN_KEYS.has(k)) {
      continue;
    }
    if (
      (typeof v === 'number' && Number.isFinite(v)) ||
      typeof v === 'boolean' ||
      typeof v === 'string' ||
      (Array.isArray(v) && v.every((item) => typeof item === 'number' && Number.isFinite(item)))
    ) {
      clean[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  return clean;
}

function iterStoreSanitizeLogs(raw: unknown): LogEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const sev = obj.severity;
    if (sev !== 'echo' && sev !== 'warning' && sev !== 'error' && sev !== 'info') continue;
    if (typeof obj.message !== 'string') continue;
    const entry: LogEntry = {
      severity: sev,
      message: obj.message.slice(0, 4000),
    };
    if (typeof obj.file === 'string' && obj.file.length > 0) {
      entry.file = obj.file.slice(0, 512);
    }
    if (typeof obj.line === 'number' && Number.isFinite(obj.line) && obj.line >= 0) {
      entry.line = Math.floor(obj.line);
    }
    out.push(entry);
    if (out.length >= 500) break;
  }
  return out;
}

function iterStoreSanitizeWorkspaceFiles(raw: unknown): WorkspaceFilePayload[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceFilePayload[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path !== 'string' || typeof obj.content !== 'string') continue;
    const encoding = obj.encoding === 'base64' ? 'base64' : 'utf8';
    out.push({ path: obj.path, content: obj.content, encoding });
  }
  return out;
}

function iterStoreSanitizeDiffRole(raw: unknown): DiffChannelRole | undefined {
  if (raw === 'unchanged' || raw === 'added' || raw === 'removed') {
    return raw;
  }
  return undefined;
}

/**
 * Validates and sanitizes persisted unified cross-iteration SpatialPin[] payloads.
 * Caps count to MAX_SPATIAL_PINS (8), enforces finite 3-tuples, validates diffRole,
 * and rejects prototype-pollution iterationIds (__proto__, constructor, prototype).
 */
export function sanitizePersistedPins(raw: unknown): SpatialPin[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: SpatialPin[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SPATIAL_PINS) {
      break;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    if (!iterStoreIsFiniteVec3(obj.point) || !iterStoreIsFiniteVec3(obj.normal)) {
      continue;
    }

    // Reject prototype-pollution or malformed iterationId values cleanly
    let sanitizedIterationId: string | undefined;
    if (obj.iterationId !== undefined && obj.iterationId !== null) {
      if (typeof obj.iterationId !== 'string') {
        continue;
      }
      const trimmedIterId = obj.iterationId.trim();
      if (trimmedIterId.length > 0) {
        if (
          ITERATION_STORE_FORBIDDEN_KEYS.has(trimmedIterId) ||
          !ITERATION_PIN_ID_RE.test(trimmedIterId)
        ) {
          continue;
        }
        sanitizedIterationId = trimmedIterId;
      }
    }

    const rawUid = typeof obj.uid === 'string' ? obj.uid.trim().slice(0, 64) : '';
    const uid =
      rawUid && !ITERATION_STORE_FORBIDDEN_KEYS.has(rawUid) && ITERATION_PIN_ID_RE.test(rawUid)
        ? rawUid
        : `pin_${out.length + 1}`;

    const numVal =
      typeof obj.number === 'number' && Number.isFinite(obj.number) && obj.number >= 1
        ? Math.min(MAX_SPATIAL_PINS, Math.floor(obj.number))
        : out.length + 1;

    const faceLabel =
      typeof obj.faceLabel === 'string' && obj.faceLabel.trim().length > 0
        ? obj.faceLabel.trim().slice(0, 64)
        : 'surface';

    const note = typeof obj.note === 'string' ? obj.note.slice(0, 2000) : '';
    const priorTurn = Boolean(obj.priorTurn);
    const boundsOffsets = iterStoreSanitizeBoundsOffsets(obj.boundsOffsets);

    const pin: SpatialPin = {
      uid,
      number: numVal,
      point: [obj.point[0], obj.point[1], obj.point[2]],
      normal: [obj.normal[0], obj.normal[1], obj.normal[2]],
      faceLabel,
      boundsOffsets,
      note,
      priorTurn,
    };

    if (sanitizedIterationId) {
      pin.iterationId = sanitizedIterationId;
    }
    if (
      typeof obj.iterationIndex === 'number' &&
      Number.isFinite(obj.iterationIndex) &&
      obj.iterationIndex >= 0
    ) {
      pin.iterationIndex = Math.floor(obj.iterationIndex);
    }
    if (typeof obj.iterationLabel === 'string' && obj.iterationLabel.trim().length > 0) {
      pin.iterationLabel = obj.iterationLabel.trim().slice(0, 64);
    }
    if (typeof obj.diffRangeLabel === 'string' && obj.diffRangeLabel.trim().length > 0) {
      pin.diffRangeLabel = obj.diffRangeLabel.trim().slice(0, 64);
    }
    const diffRole = iterStoreSanitizeDiffRole(obj.diffRole);
    if (diffRole) {
      pin.diffRole = diffRole;
    }
    if (typeof obj.capturedSnapshotId === 'string' && obj.capturedSnapshotId.trim().length > 0) {
      pin.capturedSnapshotId = obj.capturedSnapshotId.trim().slice(0, 128);
    }

    out.push(pin);
  }
  return out;
}

function iterStoreAssertWithinRealRoot(realRoot: string, targetPath: string): string {
  const resolved = resolve(targetPath);
  const rel = relative(realRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes iteration store root: "${targetPath}"`);
  }

  const segments = rel.split(sep).filter((s) => s.length > 0);
  let cur = realRoot;
  let deepestExisting = realRoot;
  for (const segment of segments) {
    cur = join(cur, segment);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to follow symlink inside iteration store: "${cur}"`);
      }
      deepestExisting = cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
  }

  const realExisting = realpathSync(deepestExisting);
  if (realExisting !== realRoot && !realExisting.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Resolved path escapes iteration store root: "${targetPath}"`);
  }

  return resolved;
}

function iterStoreWriteFileAtomic(realRoot: string, targetPath: string, data: Buffer | string): void {
  const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
  const dir = dirname(safeTarget);
  iterStoreAssertWithinRealRoot(realRoot, dir);
  writeFileAtomicSafe(safeTarget, data, {
    matchedRealRoot: realRoot,
    label: 'iteration store file',
    tempPrefix: 'iter-store',
  });
}

async function iterStoreWriteFileAtomicAsync(
  realRoot: string,
  targetPath: string,
  data: Buffer | string
): Promise<void> {
  const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
  const dir = dirname(safeTarget);
  iterStoreAssertWithinRealRoot(realRoot, dir);
  await writeFileAtomicSafeAsync(safeTarget, data, {
    matchedRealRoot: realRoot,
    label: 'iteration store file',
    tempPrefix: 'iter-store',
  });
}

function iterStoreSafeUnlink(realRoot: string, targetPath: string): number {
  try {
    const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
    const st = lstatSync(safeTarget);
    if (st.isSymbolicLink() || !st.isFile()) {
      return 0;
    }
    const size = st.size;
    unlinkSync(safeTarget);
    return size;
  } catch {
    return 0;
  }
}

function iterStoreNormalizeExternalRelPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  let normalized = rawPath.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    return null;
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      return null;
    }
  }
  return parts.join('/');
}

function iterStoreEnsureEntryInFiles(
  entryFile: string,
  sourceCode: string,
  files: WorkspaceFilePayload[]
): WorkspaceFilePayload[] {
  const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? 'main.scad';
  const out: WorkspaceFilePayload[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const safeRel = iterStoreNormalizeExternalRelPath(file.path);
    if (!safeRel || seen.has(safeRel)) continue;
    seen.add(safeRel);
    out.push({
      path: safeRel,
      content: file.content,
      encoding: file.encoding === 'base64' ? 'base64' : 'utf8',
    });
  }

  if (!seen.has(safeEntry)) {
    out.unshift({
      path: safeEntry,
      content: sourceCode,
      encoding: 'utf8',
    });
  }

  return out;
}

function iterStoreSafeRemoveDir(realRoot: string, dirPath: string): number {
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, dirPath);
    const st = lstatSync(safeDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 0;
    }
    const freed = iterStoreMeasureDirBytes(realRoot, safeDir);
    rmSync(safeDir, { recursive: true, force: true });
    return freed;
  } catch {
    return 0;
  }
}

function iterStorePruneStaleFiles(
  realRoot: string,
  baseDir: string,
  keepRelPaths: ReadonlySet<string>,
  relPrefix = ''
): boolean {
  const curDir = relPrefix ? join(baseDir, ...relPrefix.split('/')) : baseDir;
  let entries: Dirent[];
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, curDir);
    entries = readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return true;
  }

  let hasRemaining = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      hasRemaining = true;
      continue;
    }
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = join(curDir, entry.name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        hasRemaining = true;
        continue;
      }
      if (st.isDirectory()) {
        const subEmpty = iterStorePruneStaleFiles(realRoot, baseDir, keepRelPaths, relPath);
        if (subEmpty) {
          try {
            rmSync(fullPath, { recursive: true, force: true });
          } catch {
            hasRemaining = true;
          }
        } else {
          hasRemaining = true;
        }
      } else if (st.isFile()) {
        if (!keepRelPaths.has(relPath)) {
          iterStoreSafeUnlink(realRoot, fullPath);
        } else {
          hasRemaining = true;
        }
      }
    } catch {
      // Ignore concurrent filesystem changes
    }
  }
  return !hasRemaining;
}

function iterStoreIsRegularFile(realRoot: string, targetPath: string): boolean {
  try {
    const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
    const st = lstatSync(safeTarget);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function iterStoreMeasureDirBytes(realRoot: string, dirPath: string, sweepTmpNowMs?: number): number {
  let bytes = 0;
  let entries: Dirent[];
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, dirPath);
    entries = readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dirPath, entry.name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        bytes += iterStoreMeasureDirBytes(realRoot, full, sweepTmpNowMs);
      } else if (st.isFile()) {
        if (
          entry.name.includes('.tmp.') ||
          (entry.name.startsWith('.') && entry.name.endsWith('.tmp'))
        ) {
          if (sweepTmpNowMs !== undefined && sweepTmpNowMs - st.mtimeMs > ITERATION_STALE_TMP_MS) {
            try {
              unlinkSync(full);
            } catch {
              // Ignore
            }
          }
          continue;
        }
        bytes += st.size;
      }
    } catch {
      // Ignore concurrent removals
    }
  }
  return bytes;
}

function iterStoreParseEnvInt(
  raw: string | undefined,
  fallback: number,
  minVal: number
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minVal, parsed);
}

function iterStoreSanitizeTrigger(raw: unknown): Exclude<IterationTrigger, 'git_head'> {
  if (raw === 'manual' || raw === 'customizer_save') {
    return raw;
  }
  return 'llm';
}

function iterStoreSanitizeMetaEntry(raw: unknown): StoredIterationMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !isValidIterationId(obj.id)) {
    return null;
  }
  if (typeof obj.index !== 'number' || !Number.isFinite(obj.index) || obj.index < 1) {
    return null;
  }
  if (
    typeof obj.bundleFileName !== 'string' ||
    !ITERATION_SAFE_FILENAME_RE.test(obj.bundleFileName)
  ) {
    return null;
  }
  const status: IterationStatus = obj.status === 'error' ? 'error' : 'ok';
  const mode: '3d' | '2d' = obj.mode === '2d' ? '2d' : '3d';
  const format: 'off' | 'svg' = obj.format === 'svg' || mode === '2d' ? 'svg' : 'off';
  const backend: RenderBackend = obj.backend === 'cgal' ? 'cgal' : 'manifold';
  const index = Math.floor(obj.index);
  const label =
    typeof obj.label === 'string' && obj.label.trim().length > 0 ? obj.label.trim() : `v${index}`;
  const timestamp =
    typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp) ? obj.timestamp : 0;
  const depsSha256 = typeof obj.depsSha256 === 'string' ? obj.depsSha256 : '';
  const displayName =
    typeof obj.displayName === 'string' && obj.displayName.trim().length > 0
      ? obj.displayName.trim()
      : 'model.scad';
  const entryFile =
    typeof obj.entryFile === 'string' && obj.entryFile.trim().length > 0
      ? obj.entryFile.trim()
      : 'main.scad';

  let meshFileName: string | undefined;
  if (
    typeof obj.meshFileName === 'string' &&
    ITERATION_SAFE_FILENAME_RE.test(obj.meshFileName)
  ) {
    meshFileName = obj.meshFileName;
  }

  const hasCachedMesh = Boolean(obj.hasCachedMesh && status === 'ok' && meshFileName);
  const bounds = iterStoreSanitizeBounds(obj.bounds);
  const triangleCount =
    typeof obj.triangleCount === 'number' &&
    Number.isFinite(obj.triangleCount) &&
    obj.triangleCount >= 0
      ? Math.floor(obj.triangleCount)
      : undefined;
  const errorSummary =
    typeof obj.errorSummary === 'string' && obj.errorSummary.trim().length > 0
      ? obj.errorSummary.trim().slice(0, 500)
      : undefined;
  const description = normalizeIterationDescription(obj.description);
  const rawParamState =
    obj.parameterState && typeof obj.parameterState === 'object' && !Array.isArray(obj.parameterState)
      ? iterStoreSanitizeOverrides(obj.parameterState)
      : undefined;
  const parameterCount =
    typeof obj.parameterCount === 'number' &&
    Number.isFinite(obj.parameterCount) &&
    obj.parameterCount >= 0
      ? Math.floor(obj.parameterCount)
      : rawParamState
        ? Object.keys(rawParamState).length
        : undefined;
  const parameterMetadataMissing = obj.parameterMetadataMissing === true;
  const triggeringPinCount =
    typeof obj.triggeringPinCount === 'number' &&
    Number.isFinite(obj.triggeringPinCount) &&
    obj.triggeringPinCount > 0
      ? Math.min(MAX_SPATIAL_PINS, Math.floor(obj.triggeringPinCount))
      : undefined;
  const meshBytesDisk =
    typeof obj.meshBytesDisk === 'number' && Number.isFinite(obj.meshBytesDisk)
      ? Math.max(0, Math.floor(obj.meshBytesDisk))
      : 0;
  const bundleBytesDisk =
    typeof obj.bundleBytesDisk === 'number' && Number.isFinite(obj.bundleBytesDisk)
      ? Math.max(0, Math.floor(obj.bundleBytesDisk))
      : 0;

  return {
    id: obj.id,
    index,
    label,
    timestamp,
    trigger: iterStoreSanitizeTrigger(obj.trigger),
    status,
    mode,
    format,
    backend,
    depsSha256,
    displayName,
    entryFile,
    ...(triangleCount !== undefined ? { triangleCount } : {}),
    ...(bounds ? { bounds } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    ...(description ? { description } : {}),
    ...(rawParamState ? { parameterState: rawParamState } : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
    ...(triggeringPinCount !== undefined ? { triggeringPinCount } : {}),
    hasCachedMesh,
    ...(hasCachedMesh && meshFileName ? { meshFileName } : {}),
    meshBytesDisk: hasCachedMesh ? meshBytesDisk : 0,
    bundleFileName: obj.bundleFileName,
    bundleBytesDisk,
  };
}

function iterStoreEnsureSafeRootDir(rawDir: string): string {
  try {
    const st = lstatSync(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to open iteration store: root directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to open iteration store: root path is not a directory ("${rawDir}")`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      mkdirSync(rawDir, { recursive: true });
      const createdSt = lstatSync(rawDir);
      if (createdSt.isSymbolicLink()) {
        throw new Error(`Refusing to open iteration store: root directory is a symlink ("${rawDir}")`);
      }
      if (!createdSt.isDirectory()) {
        throw new Error(
          `Refusing to open iteration store: root path is not a directory ("${rawDir}")`
        );
      }
    } else {
      throw err;
    }
  }
  return realpathSync(rawDir);
}

export class IterationStore {
  private readonly storageRoot: string;
  private readonly realRoot: string;
  private readonly maxIterationsPerModel: number;
  private readonly maxTotalBytes: number;
  private readonly compressBundles: boolean;
  private readonly meshSubdir: 'items' | 'cache';
  private readonly externalizeFiles: boolean;
  private lastRecordedTs = 0;

  constructor(options?: IterationStoreOptions) {
    const env = options?.env ?? process.env;
    this.compressBundles = options?.compressBundles !== false;
    this.meshSubdir = options?.meshSubdir === 'cache' ? 'cache' : 'items';
    this.externalizeFiles = options?.externalizeFiles ?? !this.compressBundles;

    const rawMaxIters = options?.maxIterationsPerModel;
    this.maxIterationsPerModel =
      typeof rawMaxIters === 'number' && Number.isFinite(rawMaxIters)
        ? Math.max(1, Math.floor(rawMaxIters))
        : iterStoreParseEnvInt(
            env.OPENSCAD_MAX_ITERATIONS_PER_MODEL,
            MAX_ITERATIONS_PER_MODEL,
            1
          );

    const rawMaxBytes = options?.maxTotalBytes;
    this.maxTotalBytes =
      typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
        ? Math.max(ITERATION_MIN_TOTAL_BYTES, Math.floor(rawMaxBytes))
        : iterStoreParseEnvInt(
            env.OPENSCAD_ITERATIONS_MAX_BYTES,
            MAX_ITERATION_STORE_BYTES,
            ITERATION_MIN_TOTAL_BYTES
          );

    if (options?.rootDir) {
      const explicitDir = resolve(options.rootDir);
      this.realRoot = iterStoreEnsureSafeRootDir(explicitDir);
      this.storageRoot = explicitDir;
    } else {
      const preferred = resolveIterationStoreDir(env);
      try {
        this.realRoot = iterStoreEnsureSafeRootDir(preferred);
        this.storageRoot = preferred;
      } catch (err) {
        if (err instanceof Error && /symlink/i.test(err.message)) {
          throw err;
        }
        const fallback = join(tmpdir(), 'openscad-iterations');
        this.realRoot = iterStoreEnsureSafeRootDir(fallback);
        this.storageRoot = fallback;
      }
    }
  }

  get rootDir(): string {
    return this.storageRoot;
  }

  get limits(): { maxIterationsPerModel: number; maxTotalBytes: number } {
    return {
      maxIterationsPerModel: this.maxIterationsPerModel,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  private assertModelKey(modelKey: string): void {
    if (!isValidModelKey(modelKey)) {
      throw new Error(`Invalid modelKey: "${String(modelKey)}"`);
    }
  }

  private assertIterationId(iterationId: string): void {
    if (!isValidIterationId(iterationId)) {
      throw new Error(`Invalid iterationId: "${String(iterationId)}"`);
    }
  }

  private getModelDir(modelKey: string): string {
    this.assertModelKey(modelKey);
    return iterStoreAssertWithinRealRoot(this.realRoot, join(this.realRoot, modelKey));
  }

  private getItemsDir(modelDir: string): string {
    return iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, 'items'));
  }

  private getSourceDir(modelDir: string): string {
    return iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, 'source'));
  }

  private getIterationFilesDir(itemsDir: string, iterationId: string): string {
    this.assertIterationId(iterationId);
    return iterStoreAssertWithinRealRoot(this.realRoot, join(itemsDir, iterationId));
  }

  private getMeshDir(modelDir: string): string {
    return iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, this.meshSubdir));
  }

  private writeExternalFilesSync(
    targetDir: string,
    files: WorkspaceFilePayload[],
    pruneStale: boolean
  ): number {
    const safeTargetDir = iterStoreAssertWithinRealRoot(this.realRoot, targetDir);
    mkdirSync(safeTargetDir, { recursive: true });
    const keep = new Set<string>();
    let totalBytes = 0;

    for (const file of files) {
      const safeRel = iterStoreNormalizeExternalRelPath(file.path);
      if (!safeRel) continue;
      const destPath = iterStoreAssertWithinRealRoot(
        this.realRoot,
        join(safeTargetDir, ...safeRel.split('/'))
      );
      iterStoreAssertWithinRealRoot(safeTargetDir, destPath);
      const rawBuf =
        file.encoding === 'base64'
          ? Buffer.from(file.content, 'base64')
          : Buffer.from(file.content, 'utf8');
      iterStoreWriteFileAtomic(this.realRoot, destPath, rawBuf);
      keep.add(safeRel);
      totalBytes += rawBuf.byteLength;
    }

    if (pruneStale) {
      iterStorePruneStaleFiles(this.realRoot, safeTargetDir, keep);
    }
    return totalBytes;
  }

  private async writeExternalFilesAsync(
    targetDir: string,
    files: WorkspaceFilePayload[],
    pruneStale: boolean
  ): Promise<number> {
    const safeTargetDir = iterStoreAssertWithinRealRoot(this.realRoot, targetDir);
    mkdirSync(safeTargetDir, { recursive: true });
    const keep = new Set<string>();
    let totalBytes = 0;

    for (const file of files) {
      const safeRel = iterStoreNormalizeExternalRelPath(file.path);
      if (!safeRel) continue;
      const destPath = iterStoreAssertWithinRealRoot(
        this.realRoot,
        join(safeTargetDir, ...safeRel.split('/'))
      );
      iterStoreAssertWithinRealRoot(safeTargetDir, destPath);
      const rawBuf =
        file.encoding === 'base64'
          ? Buffer.from(file.content, 'base64')
          : Buffer.from(file.content, 'utf8');
      await iterStoreWriteFileAtomicAsync(this.realRoot, destPath, rawBuf);
      keep.add(safeRel);
      totalBytes += rawBuf.byteLength;
    }

    if (pruneStale) {
      iterStorePruneStaleFiles(this.realRoot, safeTargetDir, keep);
    }
    return totalBytes;
  }

  private resolveExternalFilesFromBundle(params: {
    modelDir: string;
    itemsDir: string;
    iterationId: string;
    entryFile: string;
    parsed: Record<string, unknown>;
    allowSourceFallback: boolean;
  }): {
    sourceCode: string;
    files: WorkspaceFilePayload[];
    missingExternalFiles: ExternalIterationFileRef[];
  } {
    const { modelDir, itemsDir, iterationId, entryFile, parsed, allowSourceFallback } = params;
    const rawExternalDir =
      typeof parsed.externalFilesDir === 'string' && isValidIterationId(parsed.externalFilesDir)
        ? parsed.externalFilesDir
        : iterationId;
    const iterFilesDir = this.getIterationFilesDir(itemsDir, rawExternalDir);
    const sourceDir = this.getSourceDir(modelDir);

    const readDiskFile = (
      safeRel: string,
      encoding: 'utf8' | 'base64'
    ): string | null => {
      const parts = safeRel.split('/');
      const primary = iterStoreAssertWithinRealRoot(this.realRoot, join(iterFilesDir, ...parts));
      if (iterStoreIsRegularFile(this.realRoot, primary)) {
        const raw = readFileSync(primary);
        return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
      }
      if (allowSourceFallback) {
        const fallback = iterStoreAssertWithinRealRoot(this.realRoot, join(sourceDir, ...parts));
        if (iterStoreIsRegularFile(this.realRoot, fallback)) {
          const raw = readFileSync(fallback);
          return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
        }
      }
      return null;
    };

    const hydratedFiles: WorkspaceFilePayload[] = [];
    const missingExternalFiles: ExternalIterationFileRef[] = [];
    const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];

    for (const item of rawFiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.path !== 'string') continue;
      const encoding: 'utf8' | 'base64' = obj.encoding === 'base64' ? 'base64' : 'utf8';

      if (typeof obj.content === 'string') {
        hydratedFiles.push({ path: obj.path, content: obj.content, encoding });
        continue;
      }

      const safeRel = iterStoreNormalizeExternalRelPath(obj.path);
      if (!safeRel) continue;
      const content = readDiskFile(safeRel, encoding);
      if (content !== null) {
        hydratedFiles.push({ path: safeRel, content, encoding });
      } else {
        missingExternalFiles.push({ path: safeRel, encoding, external: true });
      }
    }

    let sourceCode = typeof parsed.sourceCode === 'string' ? parsed.sourceCode : '';
    if (typeof parsed.sourceCode !== 'string') {
      const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? entryFile;
      const matchedEntry = hydratedFiles.find(
        (f) =>
          f.path === safeEntry ||
          iterStoreNormalizeExternalRelPath(f.path) === safeEntry
      );
      if (matchedEntry && matchedEntry.encoding !== 'base64') {
        sourceCode = matchedEntry.content;
      } else {
        const safeRel = iterStoreNormalizeExternalRelPath(entryFile);
        if (safeRel) {
          const direct = readDiskFile(safeRel, 'utf8');
          if (direct !== null) {
            sourceCode = direct;
          } else if (!missingExternalFiles.some((m) => m.path === safeRel)) {
            missingExternalFiles.push({ path: safeRel, encoding: 'utf8', external: true });
          }
        }
      }
    }

    return { sourceCode, files: hydratedFiles, missingExternalFiles };
  }

  private resolveExistingMeshPath(modelDir: string, meshFileName: string): string | null {
    if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
      return null;
    }
    const primary = iterStoreAssertWithinRealRoot(
      this.realRoot,
      join(this.getMeshDir(modelDir), meshFileName)
    );
    if (iterStoreIsRegularFile(this.realRoot, primary)) {
      return primary;
    }
    if (this.meshSubdir !== 'items') {
      const legacy = iterStoreAssertWithinRealRoot(
        this.realRoot,
        join(this.getItemsDir(modelDir), meshFileName)
      );
      if (iterStoreIsRegularFile(this.realRoot, legacy)) {
        return legacy;
      }
    }
    return null;
  }

  private unlinkMeshFile(modelDir: string, meshFileName: string | undefined): number {
    if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
      return 0;
    }
    let freed = iterStoreSafeUnlink(this.realRoot, join(this.getMeshDir(modelDir), meshFileName));
    if (this.meshSubdir !== 'items') {
      freed += iterStoreSafeUnlink(this.realRoot, join(this.getItemsDir(modelDir), meshFileName));
    }
    return freed;
  }

  private readManifest(modelKey: string): StoredModelManifest | null {
    const modelDir = this.getModelDir(modelKey);
    const manifestPath = iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, 'manifest.json'));
    if (!existsSync(manifestPath)) {
      return null;
    }
    try {
      const st = lstatSync(manifestPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return null;
      }
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      if (parsed.schemaVersion !== 1 || parsed.modelKey !== modelKey) {
        return null;
      }
      const rawIters = Array.isArray(parsed.iterations) ? parsed.iterations : [];
      const iterations: StoredIterationMeta[] = [];
      let maxIdx = 0;
      for (const item of rawIters) {
        const sanitized = iterStoreSanitizeMetaEntry(item);
        if (sanitized) {
          iterations.push(sanitized);
          if (sanitized.index > maxIdx) {
            maxIdx = sanitized.index;
          }
        }
      }
      const rawNextIndex =
        typeof parsed.nextIndex === 'number' && Number.isFinite(parsed.nextIndex)
          ? Math.floor(parsed.nextIndex)
          : 1;
      const nextIndex = Math.max(1, rawNextIndex, maxIdx + 1);
      const canonicalId =
        typeof parsed.canonicalId === 'string' && parsed.canonicalId.length > 0
          ? parsed.canonicalId
          : `inline:${modelKey}`;
      const displayName =
        typeof parsed.displayName === 'string' && parsed.displayName.trim().length > 0
          ? parsed.displayName.trim()
          : 'model.scad';
      const filePath =
        typeof parsed.filePath === 'string' && parsed.filePath.trim().length > 0
          ? parsed.filePath.trim()
          : undefined;
      const isInline = typeof parsed.isInline === 'boolean' ? parsed.isInline : !filePath;
      const updatedAt =
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0;

      return {
        schemaVersion: 1,
        modelKey,
        canonicalId,
        displayName,
        ...(filePath ? { filePath } : {}),
        isInline,
        nextIndex,
        updatedAt,
        iterations,
      };
    } catch {
      return null;
    }
  }

  private writeManifest(modelDir: string, manifest: StoredModelManifest): void {
    const manifestPath = join(modelDir, 'manifest.json');
    iterStoreWriteFileAtomic(this.realRoot, manifestPath, JSON.stringify(manifest, null, 2));
  }

  private async writeManifestAsync(modelDir: string, manifest: StoredModelManifest): Promise<void> {
    const manifestPath = join(modelDir, 'manifest.json');
    await iterStoreWriteFileAtomicAsync(this.realRoot, manifestPath, JSON.stringify(manifest, null, 2));
  }

  private toSummary(modelDir: string, meta: StoredIterationMeta): IterationSummary {
    let hasCachedMesh = false;
    if (
      meta.status === 'ok' &&
      meta.hasCachedMesh &&
      meta.meshFileName &&
      ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
    ) {
      hasCachedMesh = Boolean(this.resolveExistingMeshPath(modelDir, meta.meshFileName));
    }

    const summary: IterationSummary = {
      id: meta.id,
      index: meta.index,
      label: meta.label,
      timestamp: meta.timestamp,
      trigger: meta.trigger,
      status: meta.status,
      mode: meta.mode,
      depsSha256: meta.depsSha256,
      displayName: meta.displayName,
      hasCachedMesh,
    };
    if (meta.triangleCount !== undefined) {
      summary.triangleCount = meta.triangleCount;
    }
    if (meta.bounds) {
      summary.bounds = meta.bounds;
    }
    if (meta.errorSummary) {
      summary.errorSummary = meta.errorSummary;
    }
    if (meta.description) {
      summary.description = meta.description;
    }
    if (meta.parameterState) {
      summary.parameterState = meta.parameterState;
    }
    if (meta.parameterCount !== undefined) {
      summary.parameterCount = meta.parameterCount;
    }
    if (meta.parameterMetadataMissing) {
      summary.parameterMetadataMissing = true;
    }
    if (meta.triggeringPinCount !== undefined && meta.triggeringPinCount > 0) {
      summary.triggeringPinCount = meta.triggeringPinCount;
    }
    return summary;
  }

  /**
   * Read-only lookup of active (non-prior-turn) spatial pins that triggered a new successful
   * model change. Does NOT mutate `pins.json` until `markPinsConsumed()` runs after manifest write.
   */
  private peekTriggeringPins(
    modelKey: string,
    input: RecordIterationInput
  ): { triggeringPins: SpatialPin[]; uidsToConsume: string[] } {
    if (input.status !== 'ok') {
      return { triggeringPins: [], uidsToConsume: [] };
    }
    if (input.triggeringPins !== undefined) {
      return { triggeringPins: sanitizePersistedPins(input.triggeringPins), uidsToConsume: [] };
    }
    const existing = this.getPins(modelKey);
    const active = existing.filter((pin) => !pin.priorTurn);
    return {
      triggeringPins: active,
      uidsToConsume: active.map((pin) => pin.uid),
    };
  }

  /**
   * Marks previously peeked active pin UIDs as prior-turn in local `pins.json` after the
   * iteration bundle and manifest have been safely persisted, preserving concurrently added pins.
   */
  private markPinsConsumed(modelKey: string, uidsToConsume: readonly string[]): void {
    if (uidsToConsume.length === 0) {
      return;
    }
    const consumeSet = new Set(uidsToConsume);
    try {
      const current = this.getPins(modelKey);
      let changed = false;
      const transitioned = current.map((pin) => {
        if (!pin.priorTurn && consumeSet.has(pin.uid)) {
          changed = true;
          return { ...pin, priorTurn: true };
        }
        return pin;
      });
      if (changed) {
        this.savePins(modelKey, transitioned);
      }
    } catch {
      // Non-fatal if local pins.json cannot be updated; active pins are still archived in the bundle
    }
  }

  private readBundleSourceCode(itemsDir: string, meta: StoredIterationMeta): string | undefined {
    if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
      return undefined;
    }
    const bundlePath = join(itemsDir, meta.bundleFileName);
    if (!iterStoreIsRegularFile(this.realRoot, bundlePath)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(iterStoreReadTextOrGzipSync(bundlePath)) as Record<
        string,
        unknown
      >;
      if (typeof parsed?.sourceCode === 'string') {
        return parsed.sourceCode;
      }
      const entryFile =
        typeof parsed?.entryFile === 'string' && parsed.entryFile.trim().length > 0
          ? parsed.entryFile
          : meta.entryFile;
      const hydrated = this.resolveExternalFilesFromBundle({
        modelDir: dirname(itemsDir),
        itemsDir,
        iterationId: meta.id,
        entryFile,
        parsed,
        allowSourceFallback: true,
      });
      return hydrated.missingExternalFiles.length === 0 || hydrated.sourceCode.length > 0
        ? hydrated.sourceCode
        : undefined;
    } catch {
      return undefined;
    }
  }

  private buildSummaries(modelDir: string, manifest: StoredModelManifest): IterationSummary[] {
    return manifest.iterations.map((meta) => this.toSummary(modelDir, meta));
  }

  private allocateTimestamp(explicitTimestamp?: number): number {
    if (typeof explicitTimestamp === 'number' && Number.isFinite(explicitTimestamp)) {
      const floored = Math.floor(explicitTimestamp);
      if (floored > this.lastRecordedTs) {
        this.lastRecordedTs = floored;
      }
      return floored;
    }
    const next = Math.max(Date.now(), this.lastRecordedTs + 1);
    this.lastRecordedTs = next;
    return next;
  }

  recordIteration(input: RecordIterationInput): RecordIterationResult {
    const identity = computeModelKey({
      filePath: input.filePath,
      displayName: input.displayName,
    });
    const modelDir = this.getModelDir(identity.modelKey);
    const itemsDir = this.getItemsDir(modelDir);

    let manifest = this.readManifest(identity.modelKey);
    if (!manifest) {
      manifest = {
        schemaVersion: 1,
        modelKey: identity.modelKey,
        canonicalId: identity.canonicalId,
        displayName: identity.displayName,
        ...(identity.filePath ? { filePath: identity.filePath } : {}),
        isInline: identity.isInline,
        nextIndex: 1,
        updatedAt: 0,
        iterations: [],
      };
    }

    const normalizedErrorSummary =
      typeof input.errorSummary === 'string' && input.errorSummary.trim().length > 0
        ? input.errorSummary.trim().slice(0, 500)
        : undefined;
    const explicitDescription = normalizeIterationDescription(input.description);

    const latest =
      manifest.iterations.length > 0
        ? manifest.iterations[manifest.iterations.length - 1]
        : undefined;

    const baseDedup = shouldDeduplicateConsecutiveIteration(latest, {
      depsSha256: input.depsSha256,
      status: input.status,
    });
    const isDuplicate =
      baseDedup &&
      (input.status !== 'error' ||
        (latest?.errorSummary ?? '') === (normalizedErrorSummary ?? ''));

    if (isDuplicate && latest) {
      let evictedMeshes = 0;
      let evictedIterations = 0;

      // Skip disk writes on dedup unless an evicted 'ok' entry is being re-cached with fresh dataText
      // or an explicit description was provided for a legacy entry that lacked one.
      const latestHasMeshOnDisk =
        latest.status === 'ok' &&
        latest.hasCachedMesh &&
        Boolean(latest.meshFileName) &&
        Boolean(this.resolveExistingMeshPath(modelDir, latest.meshFileName!));

      let manifestDirty = false;
      if (explicitDescription && !latest.description) {
        latest.description = explicitDescription;
        manifestDirty = true;
      }

      if (latest.status === 'ok' && !latestHasMeshOnDisk && typeof input.dataText === 'string') {
        const format: 'off' | 'svg' = input.format === 'svg' || input.mode === '2d' ? 'svg' : 'off';
        const meshFileName = `${latest.id}.${format}.gz`;
        const meshGz = gzipSync(Buffer.from(input.dataText, 'utf8'));
        iterStoreWriteFileAtomic(this.realRoot, join(this.getMeshDir(modelDir), meshFileName), meshGz);
        latest.format = format;
        latest.mode = input.mode === '2d' ? '2d' : '3d';
        latest.hasCachedMesh = true;
        latest.meshFileName = meshFileName;
        latest.meshBytesDisk = meshGz.byteLength;
        if (typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)) {
          latest.triangleCount = Math.max(0, Math.floor(input.triangleCount));
        }
        const safeBounds = iterStoreSanitizeBounds(input.bounds);
        if (safeBounds) {
          latest.bounds = safeBounds;
        }
        manifestDirty = true;
      }

      if (manifestDirty) {
        manifest.updatedAt = this.allocateTimestamp(input.timestamp);
        this.writeManifest(modelDir, manifest);
        const quota = this.enforceDiskQuota({
          protectModelKey: identity.modelKey,
          protectIterationId: latest.id,
        });
        evictedMeshes = quota.evictedMeshes;
        evictedIterations = quota.evictedIterations;
        manifest = this.readManifest(identity.modelKey) ?? manifest;
      }

      const finalLatest =
        manifest.iterations.find((it) => it.id === latest.id) ?? latest;
      return {
        modelKey: identity.modelKey,
        isInline: identity.isInline,
        iteration: this.toSummary(modelDir, finalLatest),
        deduplicated: true,
        iterations: this.buildSummaries(modelDir, manifest),
        evictedMeshes,
        evictedIterations,
      };
    }

    const index = manifest.nextIndex++;
    const label = `v${index}`;
    const timestamp = this.allocateTimestamp(input.timestamp);
    const shortHex = iterStoreShortIdHash(identity.modelKey, index, input.depsSha256, timestamp);
    const id = `iter_${String(index).padStart(4, '0')}_${shortHex}`;
    const mode: '3d' | '2d' = input.mode === '2d' ? '2d' : '3d';
    const format: 'off' | 'svg' = input.format === 'svg' || mode === '2d' ? 'svg' : 'off';
    const backend: RenderBackend = input.backend === 'cgal' ? 'cgal' : 'manifold';
    const cleanTrigger = iterStoreSanitizeTrigger(input.trigger);
    const cleanOverrides = iterStoreSanitizeOverrides(input.overrides);
    const cleanLogs = iterStoreSanitizeLogs(input.logs);
    const cleanFiles = iterStoreSanitizeWorkspaceFiles(input.files);

    let resolvedDescription = explicitDescription;
    if (!resolvedDescription) {
      let prevSourceCode: string | undefined;
      for (let i = manifest.iterations.length - 1; i >= 0; i--) {
        if (manifest.iterations[i].status === 'ok') {
          prevSourceCode = this.readBundleSourceCode(itemsDir, manifest.iterations[i]);
          if (prevSourceCode !== undefined) break;
        }
      }
      if (prevSourceCode === undefined && latest) {
        prevSourceCode = this.readBundleSourceCode(itemsDir, latest);
      }
      resolvedDescription = generateFallbackIterationDescription({
        trigger: cleanTrigger,
        status: input.status,
        isInitial: manifest.iterations.length === 0,
        previousSourceCode: prevSourceCode,
        currentSourceCode: input.sourceCode ?? '',
        overrides: cleanOverrides,
        errorSummary: normalizedErrorSummary,
        displayName: identity.displayName,
      });
    }

    const resolvedParameters = Array.isArray(input.parameters)
      ? input.parameters
      : parseCustomizerParameters(input.sourceCode ?? '');
    const { parameterState } = buildIterationParameterSnapshot(resolvedParameters, cleanOverrides);
    const parameterCount = Object.keys(parameterState).length;
    const { triggeringPins, uidsToConsume } = this.peekTriggeringPins(identity.modelKey, input);

    const entryFile = input.entryFile || 'main.scad';
    const effectiveExternalFiles = this.externalizeFiles
      ? iterStoreEnsureEntryInFiles(entryFile, input.sourceCode ?? '', cleanFiles)
      : [];
    let externalBytes = 0;

    if (this.externalizeFiles) {
      externalBytes = this.writeExternalFilesSync(
        this.getIterationFilesDir(itemsDir, id),
        effectiveExternalFiles,
        true
      );
      if (input.status === 'ok') {
        this.writeExternalFilesSync(this.getSourceDir(modelDir), effectiveExternalFiles, true);
      }
    }

    const bundle: StoredIterationBundle = this.externalizeFiles
      ? {
          schemaVersion: 2,
          id,
          entryFile,
          externalFilesDir: id,
          files: effectiveExternalFiles.map((f) => ({
            path: f.path,
            encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
            external: true as const,
          })),
          overrides: cleanOverrides,
          backend,
          parameters: resolvedParameters,
          parameterState,
          ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
          logs: cleanLogs,
          ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
          ...(resolvedDescription ? { description: resolvedDescription } : {}),
        }
      : {
          schemaVersion: 1,
          id,
          entryFile,
          sourceCode: input.sourceCode ?? '',
          files: cleanFiles,
          overrides: cleanOverrides,
          backend,
          parameters: resolvedParameters,
          parameterState,
          ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
          logs: cleanLogs,
          ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
          ...(resolvedDescription ? { description: resolvedDescription } : {}),
        };

    const bundleFileName = this.compressBundles ? `${id}.bundle.json.gz` : `${id}.bundle.json`;
    const bundleBytes = this.compressBundles
      ? gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'))
      : Buffer.from(JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    iterStoreWriteFileAtomic(this.realRoot, join(itemsDir, bundleFileName), bundleBytes);

    let hasCachedMesh = false;
    let meshFileName: string | undefined;
    let meshBytesDisk = 0;

    if (input.status === 'ok' && typeof input.dataText === 'string') {
      meshFileName = `${id}.${format}.gz`;
      const meshGz = gzipSync(Buffer.from(input.dataText, 'utf8'));
      iterStoreWriteFileAtomic(this.realRoot, join(this.getMeshDir(modelDir), meshFileName), meshGz);
      hasCachedMesh = true;
      meshBytesDisk = meshGz.byteLength;
    }

    const safeBounds = iterStoreSanitizeBounds(input.bounds);
    const triangleCount =
      typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)
        ? Math.max(0, Math.floor(input.triangleCount))
        : undefined;

    const meta: StoredIterationMeta = {
      id,
      index,
      label,
      timestamp,
      trigger: cleanTrigger,
      status: input.status,
      mode,
      format,
      backend,
      depsSha256: input.depsSha256,
      displayName: identity.displayName,
      entryFile,
      ...(triangleCount !== undefined ? { triangleCount } : {}),
      ...(safeBounds ? { bounds: safeBounds } : {}),
      ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
      ...(resolvedDescription ? { description: resolvedDescription } : {}),
      parameterState,
      parameterCount,
      ...(triggeringPins.length > 0 ? { triggeringPinCount: triggeringPins.length } : {}),
      hasCachedMesh,
      ...(meshFileName ? { meshFileName } : {}),
      meshBytesDisk,
      bundleFileName,
      bundleBytesDisk: bundleBytes.byteLength + externalBytes,
    };

    manifest.displayName = identity.displayName;
    manifest.canonicalId = identity.canonicalId;
    manifest.isInline = identity.isInline;
    if (identity.filePath) {
      manifest.filePath = identity.filePath;
    }
    manifest.updatedAt = timestamp;
    manifest.iterations.push(meta);

    let evictedIterations = 0;
    while (manifest.iterations.length > this.maxIterationsPerModel) {
      const oldest = manifest.iterations.shift()!;
      this.unlinkMeshFile(modelDir, oldest.meshFileName);
      if (oldest.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(oldest.bundleFileName)) {
        iterStoreSafeUnlink(this.realRoot, join(itemsDir, oldest.bundleFileName));
      }
      if (isValidIterationId(oldest.id)) {
        iterStoreSafeRemoveDir(this.realRoot, join(itemsDir, oldest.id));
      }
      evictedIterations++;
    }

    this.writeManifest(modelDir, manifest);
    this.markPinsConsumed(identity.modelKey, uidsToConsume);

    const quota = this.enforceDiskQuota({
      protectModelKey: identity.modelKey,
      protectIterationId: id,
    });

    const refreshed = this.readManifest(identity.modelKey) ?? manifest;
    const savedMeta = refreshed.iterations.find((it) => it.id === id) ?? meta;

    return {
      modelKey: identity.modelKey,
      isInline: identity.isInline,
      iteration: this.toSummary(modelDir, savedMeta),
      deduplicated: false,
      iterations: this.buildSummaries(modelDir, refreshed),
      evictedMeshes: quota.evictedMeshes,
      evictedIterations: evictedIterations + quota.evictedIterations,
    };
  }

  /**
   * Non-blocking async variant of recordIteration using async zlib gzip compression,
   * async atomic writes, and a cooperative cross-process advisory lockfile on manifest.json
   * so concurrent Antigravity windows never race or block the stdio event loop.
   */
  async recordIterationAsync(input: RecordIterationInput): Promise<RecordIterationResult> {
    const identity = computeModelKey({
      filePath: input.filePath,
      displayName: input.displayName,
    });
    const modelDir = this.getModelDir(identity.modelKey);
    const itemsDir = this.getItemsDir(modelDir);
    const lockPath = join(modelDir, '.manifest.lock');
    iterStoreAssertWithinRealRoot(this.realRoot, lockPath);

    return await withAdvisoryFileLockAsync(lockPath, async () => {
      let manifest = this.readManifest(identity.modelKey);
      if (!manifest) {
        manifest = {
          schemaVersion: 1,
          modelKey: identity.modelKey,
          canonicalId: identity.canonicalId,
          displayName: identity.displayName,
          ...(identity.filePath ? { filePath: identity.filePath } : {}),
          isInline: identity.isInline,
          nextIndex: 1,
          updatedAt: 0,
          iterations: [],
        };
      }

      const normalizedErrorSummary =
        typeof input.errorSummary === 'string' && input.errorSummary.trim().length > 0
          ? input.errorSummary.trim().slice(0, 500)
          : undefined;
      const explicitDescription = normalizeIterationDescription(input.description);

      const latest =
        manifest.iterations.length > 0
          ? manifest.iterations[manifest.iterations.length - 1]
          : undefined;

      const baseDedup = shouldDeduplicateConsecutiveIteration(latest, {
        depsSha256: input.depsSha256,
        status: input.status,
      });
      const isDuplicate =
        baseDedup &&
        (input.status !== 'error' ||
          (latest?.errorSummary ?? '') === (normalizedErrorSummary ?? ''));

      if (isDuplicate && latest) {
        let evictedMeshes = 0;
        let evictedIterations = 0;

        const latestHasMeshOnDisk =
          latest.status === 'ok' &&
          latest.hasCachedMesh &&
          Boolean(latest.meshFileName) &&
          Boolean(this.resolveExistingMeshPath(modelDir, latest.meshFileName!));

        let manifestDirty = false;
        if (explicitDescription && !latest.description) {
          latest.description = explicitDescription;
          manifestDirty = true;
        }

        if (latest.status === 'ok' && !latestHasMeshOnDisk && typeof input.dataText === 'string') {
          const format: 'off' | 'svg' = input.format === 'svg' || input.mode === '2d' ? 'svg' : 'off';
          const meshFileName = `${latest.id}.${format}.gz`;
          const meshGz = await iterStoreGzipAsync(Buffer.from(input.dataText, 'utf8'));
          await iterStoreWriteFileAtomicAsync(
            this.realRoot,
            join(this.getMeshDir(modelDir), meshFileName),
            meshGz
          );
          latest.format = format;
          latest.mode = input.mode === '2d' ? '2d' : '3d';
          latest.hasCachedMesh = true;
          latest.meshFileName = meshFileName;
          latest.meshBytesDisk = meshGz.byteLength;
          if (typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)) {
            latest.triangleCount = Math.max(0, Math.floor(input.triangleCount));
          }
          const safeBounds = iterStoreSanitizeBounds(input.bounds);
          if (safeBounds) {
            latest.bounds = safeBounds;
          }
          manifestDirty = true;
        }

        if (manifestDirty) {
          manifest.updatedAt = this.allocateTimestamp(input.timestamp);
          await this.writeManifestAsync(modelDir, manifest);
          await new Promise<void>((r) => setImmediate(r));
          const quota = this.enforceDiskQuota({
            protectModelKey: identity.modelKey,
            protectIterationId: latest.id,
          });
          evictedMeshes = quota.evictedMeshes;
          evictedIterations = quota.evictedIterations;
          manifest = this.readManifest(identity.modelKey) ?? manifest;
        }

        const finalLatest = manifest.iterations.find((it) => it.id === latest.id) ?? latest;
        return {
          modelKey: identity.modelKey,
          isInline: identity.isInline,
          iteration: this.toSummary(modelDir, finalLatest),
          deduplicated: true,
          iterations: this.buildSummaries(modelDir, manifest),
          evictedMeshes,
          evictedIterations,
        };
      }

      const index = manifest.nextIndex++;
      const label = `v${index}`;
      const timestamp = this.allocateTimestamp(input.timestamp);
      const shortHex = iterStoreShortIdHash(identity.modelKey, index, input.depsSha256, timestamp);
      const id = `iter_${String(index).padStart(4, '0')}_${shortHex}`;
      const mode: '3d' | '2d' = input.mode === '2d' ? '2d' : '3d';
      const format: 'off' | 'svg' = input.format === 'svg' || mode === '2d' ? 'svg' : 'off';
      const backend: RenderBackend = input.backend === 'cgal' ? 'cgal' : 'manifold';
      const cleanTrigger = iterStoreSanitizeTrigger(input.trigger);
      const cleanOverrides = iterStoreSanitizeOverrides(input.overrides);
      const cleanLogs = iterStoreSanitizeLogs(input.logs);
      const cleanFiles = iterStoreSanitizeWorkspaceFiles(input.files);

      let resolvedDescription = explicitDescription;
      if (!resolvedDescription) {
        let prevSourceCode: string | undefined;
        for (let i = manifest.iterations.length - 1; i >= 0; i--) {
          if (manifest.iterations[i].status === 'ok') {
            prevSourceCode = this.readBundleSourceCode(itemsDir, manifest.iterations[i]);
            if (prevSourceCode !== undefined) break;
          }
        }
        if (prevSourceCode === undefined && latest) {
          prevSourceCode = this.readBundleSourceCode(itemsDir, latest);
        }
        resolvedDescription = generateFallbackIterationDescription({
          trigger: cleanTrigger,
          status: input.status,
          isInitial: manifest.iterations.length === 0,
          previousSourceCode: prevSourceCode,
          currentSourceCode: input.sourceCode ?? '',
          overrides: cleanOverrides,
          errorSummary: normalizedErrorSummary,
          displayName: identity.displayName,
        });
      }

      const resolvedParameters = Array.isArray(input.parameters)
        ? input.parameters
        : parseCustomizerParameters(input.sourceCode ?? '');
      const { parameterState } = buildIterationParameterSnapshot(resolvedParameters, cleanOverrides);
      const parameterCount = Object.keys(parameterState).length;
      const { triggeringPins, uidsToConsume } = this.peekTriggeringPins(identity.modelKey, input);

      const entryFile = input.entryFile || 'main.scad';
      const effectiveExternalFiles = this.externalizeFiles
        ? iterStoreEnsureEntryInFiles(entryFile, input.sourceCode ?? '', cleanFiles)
        : [];
      let externalBytes = 0;

      if (this.externalizeFiles) {
        externalBytes = await this.writeExternalFilesAsync(
          this.getIterationFilesDir(itemsDir, id),
          effectiveExternalFiles,
          true
        );
        if (input.status === 'ok') {
          await this.writeExternalFilesAsync(this.getSourceDir(modelDir), effectiveExternalFiles, true);
        }
      }

      const bundle: StoredIterationBundle = this.externalizeFiles
        ? {
            schemaVersion: 2,
            id,
            entryFile,
            externalFilesDir: id,
            files: effectiveExternalFiles.map((f) => ({
              path: f.path,
              encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
              external: true as const,
            })),
            overrides: cleanOverrides,
            backend,
            parameters: resolvedParameters,
            parameterState,
            ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
            logs: cleanLogs,
            ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
            ...(resolvedDescription ? { description: resolvedDescription } : {}),
          }
        : {
            schemaVersion: 1,
            id,
            entryFile,
            sourceCode: input.sourceCode ?? '',
            files: cleanFiles,
            overrides: cleanOverrides,
            backend,
            parameters: resolvedParameters,
            parameterState,
            ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
            logs: cleanLogs,
            ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
            ...(resolvedDescription ? { description: resolvedDescription } : {}),
          };

      const bundleFileName = this.compressBundles ? `${id}.bundle.json.gz` : `${id}.bundle.json`;
      const bundleBytes = this.compressBundles
        ? await iterStoreGzipAsync(Buffer.from(JSON.stringify(bundle), 'utf8'))
        : Buffer.from(JSON.stringify(bundle, null, 2) + '\n', 'utf8');
      await iterStoreWriteFileAtomicAsync(this.realRoot, join(itemsDir, bundleFileName), bundleBytes);

      let hasCachedMesh = false;
      let meshFileName: string | undefined;
      let meshBytesDisk = 0;

      if (input.status === 'ok' && typeof input.dataText === 'string') {
        meshFileName = `${id}.${format}.gz`;
        const meshGz = await iterStoreGzipAsync(Buffer.from(input.dataText, 'utf8'));
        await iterStoreWriteFileAtomicAsync(
          this.realRoot,
          join(this.getMeshDir(modelDir), meshFileName),
          meshGz
        );
        hasCachedMesh = true;
        meshBytesDisk = meshGz.byteLength;
      }

      const safeBounds = iterStoreSanitizeBounds(input.bounds);
      const triangleCount =
        typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)
          ? Math.max(0, Math.floor(input.triangleCount))
          : undefined;

      const meta: StoredIterationMeta = {
        id,
        index,
        label,
        timestamp,
        trigger: cleanTrigger,
        status: input.status,
        mode,
        format,
        backend,
        depsSha256: input.depsSha256,
        displayName: identity.displayName,
        entryFile,
        ...(triangleCount !== undefined ? { triangleCount } : {}),
        ...(safeBounds ? { bounds: safeBounds } : {}),
        ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
        ...(resolvedDescription ? { description: resolvedDescription } : {}),
        parameterState,
        parameterCount,
        ...(triggeringPins.length > 0 ? { triggeringPinCount: triggeringPins.length } : {}),
        hasCachedMesh,
        ...(meshFileName ? { meshFileName } : {}),
        meshBytesDisk,
        bundleFileName,
        bundleBytesDisk: bundleBytes.byteLength + externalBytes,
      };

      manifest.displayName = identity.displayName;
      manifest.canonicalId = identity.canonicalId;
      manifest.isInline = identity.isInline;
      if (identity.filePath) {
        manifest.filePath = identity.filePath;
      }
      manifest.updatedAt = timestamp;
      manifest.iterations.push(meta);

      let evictedIterations = 0;
      while (manifest.iterations.length > this.maxIterationsPerModel) {
        const oldest = manifest.iterations.shift()!;
        this.unlinkMeshFile(modelDir, oldest.meshFileName);
        if (oldest.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(oldest.bundleFileName)) {
          iterStoreSafeUnlink(this.realRoot, join(itemsDir, oldest.bundleFileName));
        }
        if (isValidIterationId(oldest.id)) {
          iterStoreSafeRemoveDir(this.realRoot, join(itemsDir, oldest.id));
        }
        evictedIterations++;
      }

      await this.writeManifestAsync(modelDir, manifest);
      this.markPinsConsumed(identity.modelKey, uidsToConsume);
      await new Promise<void>((r) => setImmediate(r));

      const quota = this.enforceDiskQuota({
        protectModelKey: identity.modelKey,
        protectIterationId: id,
      });

      const refreshed = this.readManifest(identity.modelKey) ?? manifest;
      const savedMeta = refreshed.iterations.find((it) => it.id === id) ?? meta;

      return {
        modelKey: identity.modelKey,
        isInline: identity.isInline,
        iteration: this.toSummary(modelDir, savedMeta),
        deduplicated: false,
        iterations: this.buildSummaries(modelDir, refreshed),
        evictedMeshes: quota.evictedMeshes,
        evictedIterations: evictedIterations + quota.evictedIterations,
      };
    });
  }

  listIterations(modelKey: string): IterationSummary[] {
    this.assertModelKey(modelKey);
    const modelDir = this.getModelDir(modelKey);
    const manifest = this.readManifest(modelKey);
    if (!manifest) {
      return [];
    }
    return this.buildSummaries(modelDir, manifest);
  }

  /**
   * Fast manifest-only check (0 bundle reads) returning how many legacy iterations lack
   * stored parameterState metadata and have not yet been marked as unrecoverable.
   */
  countPendingLegacyParameterMigration(modelKey: string): number {
    this.assertModelKey(modelKey);
    const manifest = this.readManifest(modelKey);
    if (!manifest) {
      return 0;
    }
    let count = 0;
    for (const meta of manifest.iterations) {
      if (meta.parameterState === undefined && !meta.parameterMetadataMissing) {
        count++;
      }
    }
    return count;
  }

  /**
   * Asynchronously migrates legacy pre-1.9.0 history entries in background chunks (yielding
   * between entries via setImmediate so the MCP stdio event loop stays responsive), recovering
   * full parameterState from each archived bundle or marking missing/corrupt entries cleanly.
   */
  async migrateLegacyParameterMetadata(modelKey: string): Promise<LegacyParameterMigrationResult> {
    this.assertModelKey(modelKey);
    const modelDir = this.getModelDir(modelKey);
    const initialManifest = this.readManifest(modelKey);
    if (!initialManifest) {
      return { migratedCount: 0, missingCount: 0, totalCount: 0, iterations: [] };
    }

    const itemsDir = join(modelDir, 'items');
    const updates = new Map<
      string,
      | { recovered: true; parameterState: Record<string, ParameterValue>; parameterCount: number }
      | { recovered: false }
    >();

    for (const meta of initialManifest.iterations) {
      if (meta.parameterState !== undefined || meta.parameterMetadataMissing) {
        continue;
      }

      // Yield to event loop between gzipped bundle reads so ping/render/cancel never stall
      await new Promise<void>((resolve) => setImmediate(resolve));

      let recovered = false;
      if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
        const bundlePath = join(itemsDir, meta.bundleFileName);
        if (iterStoreIsRegularFile(this.realRoot, bundlePath)) {
          try {
            const rawJson = iterStoreReadTextOrGzipSync(bundlePath);
            const parsed = JSON.parse(rawJson) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const entryFile =
                typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
                  ? parsed.entryFile
                  : meta.entryFile;
              const sourceCode =
                typeof parsed.sourceCode === 'string'
                  ? parsed.sourceCode
                  : this.resolveExternalFilesFromBundle({
                      modelDir,
                      itemsDir,
                      iterationId: meta.id,
                      entryFile,
                      parsed,
                      allowSourceFallback: true,
                    }).sourceCode;
              const rawOverrides = iterStoreSanitizeOverrides(parsed.overrides);
              const rawParams = Array.isArray(parsed.parameters)
                ? (parsed.parameters as CustomizerParameter[])
                : undefined;
              const rawParamState =
                parsed.parameterState &&
                typeof parsed.parameterState === 'object' &&
                !Array.isArray(parsed.parameterState)
                  ? iterStoreSanitizeOverrides(parsed.parameterState)
                  : undefined;

              const hasRecoverableContent = Boolean(
                rawParamState ||
                  rawParams !== undefined ||
                  sourceCode.trim().length > 0 ||
                  Object.keys(rawOverrides).length > 0
              );

              if (hasRecoverableContent) {
                const resolvedParams =
                  rawParams && rawParams.length > 0
                    ? rawParams
                    : sourceCode.trim().length > 0
                      ? parseCustomizerParameters(sourceCode)
                      : (rawParams ?? []);
                const parameterState =
                  rawParamState ??
                  buildIterationParameterSnapshot(resolvedParams, rawOverrides).parameterState;
                updates.set(meta.id, {
                  recovered: true,
                  parameterState,
                  parameterCount: Object.keys(parameterState).length,
                });
                recovered = true;
              }
            }
          } catch {
            // Corrupt/unreadable bundle -> mark metadata missing below
          }
        }
      }

      if (!recovered) {
        updates.set(meta.id, { recovered: false });
      }
    }

    if (updates.size === 0) {
      const latest = this.readManifest(modelKey) ?? initialManifest;
      return {
        migratedCount: 0,
        missingCount: 0,
        totalCount: latest.iterations.length,
        iterations: this.buildSummaries(modelDir, latest),
      };
    }

    const lockPath = join(modelDir, '.manifest.lock');
    iterStoreAssertWithinRealRoot(this.realRoot, lockPath);

    return await withAdvisoryFileLockAsync(lockPath, async () => {
      const manifest = this.readManifest(modelKey);
      if (!manifest) {
        return { migratedCount: 0, missingCount: 0, totalCount: 0, iterations: [] };
      }
      let migratedCount = 0;
      let missingCount = 0;
      let dirty = false;

      for (const meta of manifest.iterations) {
        if (meta.parameterState !== undefined || meta.parameterMetadataMissing) {
          continue;
        }
        const upd = updates.get(meta.id);
        if (!upd) continue;
        if (upd.recovered) {
          meta.parameterState = upd.parameterState;
          meta.parameterCount = upd.parameterCount;
          delete meta.parameterMetadataMissing;
          migratedCount++;
          dirty = true;
        } else {
          meta.parameterMetadataMissing = true;
          missingCount++;
          dirty = true;
        }
      }

      if (dirty) {
        try {
          await this.writeManifestAsync(modelDir, manifest);
        } catch {
          // Non-fatal if storage directory is read-only
        }
      }

      return {
        migratedCount,
        missingCount,
        totalCount: manifest.iterations.length,
        iterations: this.buildSummaries(modelDir, manifest),
      };
    });
  }

  getModelInfo(modelKey: string): StoredModelInfo | null {
    this.assertModelKey(modelKey);
    const manifest = this.readManifest(modelKey);
    if (!manifest) {
      return null;
    }
    return {
      modelKey: manifest.modelKey,
      canonicalId: manifest.canonicalId,
      displayName: manifest.displayName,
      ...(manifest.filePath ? { filePath: manifest.filePath } : {}),
      isInline: manifest.isInline,
      nextIndex: manifest.nextIndex,
    };
  }

  /**
   * Resolves a persisted model manifest by filename (basename) and optional source text.
   * Used when opening a `.scad` file directly via `view_scad_file`, where the host provides
   * an opaque `antigravity-file://` URI and display filename instead of a raw workspace path.
   *
   * Ranking priority:
   * 1. Exact source match against the latest (or recent) stored iteration bundle
   * 2. Exact filename match on a file-backed model (`!isInline`)
   * 3. Case-insensitive filename match / inline model fallback
   * Ties break by most recently updated (`updatedAt` descending).
   */
  findModelByDisplayName(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean }
  ): StoredModelInfo | null {
    const trimmed = typeof displayName === 'string' ? displayName.trim() : '';
    if (!trimmed) {
      return null;
    }
    const targetBase = basename(trimmed);
    if (!targetBase || targetBase === '.' || targetBase === '..') {
      return null;
    }
    const targetLower = targetBase.toLowerCase();
    const normalizedSource =
      typeof sourceCode === 'string' && sourceCode.length > 0
        ? sourceCode.replace(/\r\n/g, '\n')
        : null;
    if (options?.requireSourceMatch && normalizedSource === null) {
      return null;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(this.realRoot, { withFileTypes: true });
    } catch {
      return null;
    }

    let best: { score: number; updatedAt: number; manifest: StoredModelManifest } | null = null;

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      const manifest = this.readManifest(entry.name);
      if (!manifest || manifest.iterations.length === 0) {
        continue;
      }
      const candidateBase = basename(manifest.displayName || '');
      if (!candidateBase) {
        continue;
      }
      const exactName = candidateBase === targetBase;
      const ciName = !exactName && candidateBase.toLowerCase() === targetLower;
      if (!exactName && !ciName) {
        continue;
      }

      let score = exactName ? 20 : 10;
      if (!manifest.isInline) {
        score += 5;
      }

      let matchedSource = false;
      if (normalizedSource !== null) {
        // Check latest + up to 4 recent bundles for an exact source match
        const itemsDir = this.getItemsDir(this.getModelDir(manifest.modelKey));
        const checkStart = Math.max(0, manifest.iterations.length - 5);
        for (let i = manifest.iterations.length - 1; i >= checkStart; i--) {
          const meta = manifest.iterations[i];
          const bundleSource = this.readBundleSourceCode(itemsDir, meta);
          if (
            typeof bundleSource === 'string' &&
            bundleSource.replace(/\r\n/g, '\n') === normalizedSource
          ) {
            // Latest iteration exact source match scores highest
            score += i === manifest.iterations.length - 1 ? 100 : 60;
            matchedSource = true;
            break;
          }
        }
      }
      if (options?.requireSourceMatch && !matchedSource) {
        continue;
      }

      if (
        !best ||
        score > best.score ||
        (score === best.score && manifest.updatedAt > best.updatedAt)
      ) {
        best = { score, updatedAt: manifest.updatedAt, manifest };
      }
    }

    if (!best) {
      return null;
    }
    const m = best.manifest;
    return {
      modelKey: m.modelKey,
      canonicalId: m.canonicalId,
      displayName: m.displayName,
      ...(m.filePath ? { filePath: m.filePath } : {}),
      isInline: m.isInline,
      nextIndex: m.nextIndex,
    };
  }

  getIteration(modelKey: string, iterationId: string): LoadedIterationRecord | null {
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);

    const modelDir = this.getModelDir(modelKey);
    const itemsDir = this.getItemsDir(modelDir);
    const manifest = this.readManifest(modelKey);
    if (!manifest) {
      return null;
    }

    const meta = manifest.iterations.find((it) => it.id === iterationId);
    if (!meta) {
      return null;
    }
    if (!ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
      return null;
    }

    const bundlePath = iterStoreAssertWithinRealRoot(
      this.realRoot,
      join(itemsDir, meta.bundleFileName)
    );
    if (!existsSync(bundlePath)) {
      return null;
    }

    let latestOkId: string | undefined;
    for (let i = manifest.iterations.length - 1; i >= 0; i--) {
      if (manifest.iterations[i].status === 'ok') {
        latestOkId = manifest.iterations[i].id;
        break;
      }
    }
    const allowSourceFallback = meta.status === 'ok' && meta.id === latestOkId;

    let entryFile = meta.entryFile;
    let sourceCode = '';
    let files: WorkspaceFilePayload[] = [];
    let overrides: Record<string, ParameterValue> = {};
    let backend: RenderBackend = meta.backend;
    let rawParameters: CustomizerParameter[] | undefined;
    let rawParameterState: Record<string, ParameterValue> | undefined;
    let rawTriggeringPins: SpatialPin[] | undefined;
    let logs: LogEntry[] = [];
    let missingExternalFiles: ExternalIterationFileRef[] = [];

    try {
      const st = lstatSync(bundlePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return null;
      }
      const rawJson = iterStoreReadTextOrGzipSync(bundlePath);
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      entryFile =
        typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
          ? parsed.entryFile
          : meta.entryFile;
      const hydrated = this.resolveExternalFilesFromBundle({
        modelDir,
        itemsDir,
        iterationId: meta.id,
        entryFile,
        parsed,
        allowSourceFallback,
      });
      sourceCode = hydrated.sourceCode;
      files = hydrated.files;
      missingExternalFiles = hydrated.missingExternalFiles;
      overrides = iterStoreSanitizeOverrides(parsed.overrides);
      backend = parsed.backend === 'cgal' ? 'cgal' : meta.backend;
      rawParameters = Array.isArray(parsed.parameters)
        ? (parsed.parameters as CustomizerParameter[])
        : undefined;
      rawParameterState =
        parsed.parameterState &&
        typeof parsed.parameterState === 'object' &&
        !Array.isArray(parsed.parameterState)
          ? iterStoreSanitizeOverrides(parsed.parameterState)
          : undefined;
      rawTriggeringPins = Array.isArray(parsed.triggeringPins)
        ? sanitizePersistedPins(parsed.triggeringPins)
        : undefined;
      logs = iterStoreSanitizeLogs(parsed.logs);
    } catch {
      return null;
    }

    const hasRecoverableMetadata = Boolean(
      rawParameterState ||
        rawParameters !== undefined ||
        sourceCode.trim().length > 0 ||
        Object.keys(overrides).length > 0
    );
    const parameterMetadataMissing =
      !hasRecoverableMetadata || (meta.parameterMetadataMissing === true && !hasRecoverableMetadata);
    const parameters =
      rawParameters && rawParameters.length > 0
        ? rawParameters
        : sourceCode.trim().length > 0
          ? parseCustomizerParameters(sourceCode)
          : (rawParameters ?? []);
    const parameterState =
      rawParameterState ??
      buildIterationParameterSnapshot(parameters, overrides).parameterState;
    const triggeringPins =
      rawTriggeringPins && rawTriggeringPins.length > 0 ? rawTriggeringPins : undefined;
    const missingRefs = missingExternalFiles.length > 0 ? missingExternalFiles : undefined;
    const baseSummary = this.toSummary(modelDir, meta);
    const hydratedSummary: IterationSummary = {
      ...baseSummary,
      ...(parameterMetadataMissing
        ? { parameterMetadataMissing: true }
        : {
            parameterState: baseSummary.parameterState ?? parameterState,
            parameterCount: baseSummary.parameterCount ?? Object.keys(parameterState).length,
          }),
      ...(triggeringPins && baseSummary.triggeringPinCount === undefined
        ? { triggeringPinCount: triggeringPins.length }
        : {}),
    };

    if (meta.status === 'error') {
      return {
        summary: hydratedSummary,
        entryFile,
        sourceCode,
        files,
        overrides,
        backend,
        format: meta.format,
        parameters,
        parameterState,
        ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
        ...(triggeringPins ? { triggeringPins } : {}),
        ...(missingRefs ? { missingExternalFiles: missingRefs } : {}),
        logs,
        dataText: undefined,
        needsRerender: false,
      };
    }

    if (meta.hasCachedMesh && meta.meshFileName && ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)) {
      const meshPath = this.resolveExistingMeshPath(modelDir, meta.meshFileName);
      if (meshPath) {
        try {
          const st = lstatSync(meshPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            const dataText = gunzipSync(readFileSync(meshPath)).toString('utf8');
            return {
              summary: hydratedSummary,
              entryFile,
              sourceCode,
              files,
              overrides,
              backend,
              format: meta.format,
              parameters,
              parameterState,
              ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
              ...(triggeringPins ? { triggeringPins } : {}),
              ...(missingRefs ? { missingExternalFiles: missingRefs } : {}),
              logs,
              dataText,
              needsRerender: false,
            };
          }
        } catch {
          // Missing or corrupt gzip mesh -> clean up & heal manifest so caller re-renders cleanly
        }
      }

      this.unlinkMeshFile(modelDir, meta.meshFileName);
      if (this.meshSubdir !== 'cache') {
        meta.hasCachedMesh = false;
        delete meta.meshFileName;
        meta.meshBytesDisk = 0;
        try {
          this.writeManifest(modelDir, manifest);
        } catch {
          // Ignore manifest write failure during read recovery
        }
      }
    }

    return {
      summary: { ...hydratedSummary, hasCachedMesh: false },
      entryFile,
      sourceCode,
      files,
      overrides,
      backend,
      format: meta.format,
      parameters,
      parameterState,
      ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
      ...(triggeringPins ? { triggeringPins } : {}),
      ...(missingRefs ? { missingExternalFiles: missingRefs } : {}),
      logs,
      dataText: undefined,
      needsRerender: true,
    };
  }

  cacheIterationMesh(
    modelKey: string,
    iterationId: string,
    mesh: {
      mode?: '3d' | '2d';
      format?: 'off' | 'svg';
      dataText: string;
      triangleCount?: number;
      bounds?: BoundingBox;
    }
  ): boolean {
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);

    const modelDir = this.getModelDir(modelKey);
    const meshDir = this.getMeshDir(modelDir);
    const manifest = this.readManifest(modelKey);
    if (!manifest) {
      return false;
    }
    const meta = manifest.iterations.find((it) => it.id === iterationId);
    if (!meta || meta.status !== 'ok') {
      return false;
    }

    const mode: '3d' | '2d' = mesh.mode === '2d' ? '2d' : mesh.mode === '3d' ? '3d' : meta.mode;
    const format: 'off' | 'svg' =
      mesh.format === 'svg' || mode === '2d' ? 'svg' : mesh.format === 'off' ? 'off' : meta.format;
    const meshFileName = `${meta.id}.${format}.gz`;
    const meshGz = gzipSync(Buffer.from(mesh.dataText, 'utf8'));

    if (meta.meshFileName && meta.meshFileName !== meshFileName && ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)) {
      this.unlinkMeshFile(modelDir, meta.meshFileName);
    }

    iterStoreWriteFileAtomic(this.realRoot, join(meshDir, meshFileName), meshGz);

    const semanticUnchanged =
      this.meshSubdir === 'cache' &&
      meta.mode === mode &&
      meta.format === format &&
      meta.hasCachedMesh === true &&
      meta.meshFileName === meshFileName;

    if (!semanticUnchanged) {
      meta.mode = mode;
      meta.format = format;
      meta.hasCachedMesh = true;
      meta.meshFileName = meshFileName;
      meta.meshBytesDisk = meshGz.byteLength;
      if (typeof mesh.triangleCount === 'number' && Number.isFinite(mesh.triangleCount)) {
        meta.triangleCount = Math.max(0, Math.floor(mesh.triangleCount));
      }
      const safeBounds = iterStoreSanitizeBounds(mesh.bounds);
      if (safeBounds) {
        meta.bounds = safeBounds;
      }
      manifest.updatedAt = this.allocateTimestamp();
      this.writeManifest(modelDir, manifest);
    }

    this.enforceDiskQuota({
      protectModelKey: modelKey,
      protectIterationId: iterationId,
    });
    return true;
  }

  /**
   * Non-blocking locked variant of cacheIterationMesh using `.manifest.lock` and async gzip/writes.
   */
  async cacheIterationMeshAsync(
    modelKey: string,
    iterationId: string,
    mesh: {
      mode?: '3d' | '2d';
      format?: 'off' | 'svg';
      dataText: string;
      triangleCount?: number;
      bounds?: BoundingBox;
    }
  ): Promise<boolean> {
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);

    const modelDir = this.getModelDir(modelKey);
    const meshDir = this.getMeshDir(modelDir);
    const lockPath = join(modelDir, '.manifest.lock');
    iterStoreAssertWithinRealRoot(this.realRoot, lockPath);

    const meshGz = await iterStoreGzipAsync(Buffer.from(mesh.dataText, 'utf8'));

    return await withAdvisoryFileLockAsync(lockPath, async () => {
      const manifest = this.readManifest(modelKey);
      if (!manifest) {
        return false;
      }
      const meta = manifest.iterations.find((it) => it.id === iterationId);
      if (!meta || meta.status !== 'ok') {
        return false;
      }

      const mode: '3d' | '2d' = mesh.mode === '2d' ? '2d' : mesh.mode === '3d' ? '3d' : meta.mode;
      const format: 'off' | 'svg' =
        mesh.format === 'svg' || mode === '2d'
          ? 'svg'
          : mesh.format === 'off'
            ? 'off'
            : meta.format;
      const meshFileName = `${meta.id}.${format}.gz`;

      if (
        meta.meshFileName &&
        meta.meshFileName !== meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
      ) {
        this.unlinkMeshFile(modelDir, meta.meshFileName);
      }

      await iterStoreWriteFileAtomicAsync(this.realRoot, join(meshDir, meshFileName), meshGz);

      const semanticUnchanged =
        this.meshSubdir === 'cache' &&
        meta.mode === mode &&
        meta.format === format &&
        meta.hasCachedMesh === true &&
        meta.meshFileName === meshFileName;

      if (!semanticUnchanged) {
        meta.mode = mode;
        meta.format = format;
        meta.hasCachedMesh = true;
        meta.meshFileName = meshFileName;
        meta.meshBytesDisk = meshGz.byteLength;
        if (typeof mesh.triangleCount === 'number' && Number.isFinite(mesh.triangleCount)) {
          meta.triangleCount = Math.max(0, Math.floor(mesh.triangleCount));
        }
        const safeBounds = iterStoreSanitizeBounds(mesh.bounds);
        if (safeBounds) {
          meta.bounds = safeBounds;
        }
        manifest.updatedAt = this.allocateTimestamp();
        await this.writeManifestAsync(modelDir, manifest);
      }

      this.enforceDiskQuota({
        protectModelKey: modelKey,
        protectIterationId: iterationId,
      });
      return true;
    });
  }

  clearModel(modelKey: string): boolean {
    const modelDir = this.getModelDir(modelKey);
    if (!existsSync(modelDir)) {
      return false;
    }
    const st = lstatSync(modelDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink inside iteration store: "${modelDir}"`);
    }
    rmSync(modelDir, { recursive: true, force: true });
    return true;
  }

  savePins(modelKey: string, rawPins: unknown): SpatialPin[] {
    const modelDir = this.getModelDir(modelKey);
    const pins = sanitizePersistedPins(rawPins);
    const payload: StoredPinsFile = {
      schemaVersion: 1,
      modelKey,
      updatedAt: Date.now(),
      pins,
    };
    iterStoreWriteFileAtomic(this.realRoot, join(modelDir, 'pins.json'), JSON.stringify(payload, null, 2));
    return pins;
  }

  getPins(modelKey: string): SpatialPin[] {
    const modelDir = this.getModelDir(modelKey);
    const pinsPath = iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, 'pins.json'));
    if (!existsSync(pinsPath)) {
      return [];
    }
    try {
      const st = lstatSync(pinsPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return [];
      }
      const parsed = JSON.parse(readFileSync(pinsPath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return [];
      }
      return sanitizePersistedPins(parsed.pins);
    } catch {
      return [];
    }
  }

  getDiffContext(
    modelKey: string,
    iterationIds: readonly string[],
    options?: {
      targetIterationId?: string;
      targetSourceCode?: string;
      targetLabel?: string;
      externalSources?: Record<string, { label: string; sourceCode: string }>;
      contextLines?: number;
      maxCharsPerDiff?: number;
    }
  ): IterationDiffContextItem[] {
    this.assertModelKey(modelKey);
    const manifest = this.readManifest(modelKey);

    let resolvedTargetId = options?.targetIterationId?.trim() || '';
    let targetSource = typeof options?.targetSourceCode === 'string' ? options.targetSourceCode : undefined;
    let targetLabel = options?.targetLabel?.trim() || '';

    if (targetSource === undefined) {
      if (resolvedTargetId) {
        const externalTarget = options?.externalSources && Object.hasOwn(options.externalSources, resolvedTargetId)
          ? options.externalSources[resolvedTargetId]
          : undefined;
        if (externalTarget) {
          targetSource = externalTarget.sourceCode;
          targetLabel = targetLabel || externalTarget.label;
        } else if (isValidIterationId(resolvedTargetId)) {
          const loadedTarget = this.getIteration(modelKey, resolvedTargetId);
          if (loadedTarget) {
            targetSource = loadedTarget.sourceCode;
            targetLabel = targetLabel || loadedTarget.summary.label;
          }
        }
      } else if (manifest && manifest.iterations.length > 0) {
        const latestMeta = manifest.iterations[manifest.iterations.length - 1];
        const loadedLatest = this.getIteration(modelKey, latestMeta.id);
        if (loadedLatest) {
          resolvedTargetId = loadedLatest.summary.id;
          targetSource = loadedLatest.sourceCode;
          targetLabel = targetLabel || loadedLatest.summary.label;
        }
      }
    }

    if (targetSource === undefined) {
      return [];
    }
    if (!targetLabel) {
      targetLabel = resolvedTargetId || 'latest';
    }

    const seen = new Set<string>();
    const results: IterationDiffContextItem[] = [];

    for (const rawId of iterationIds) {
      const iterId = typeof rawId === 'string' ? rawId.trim() : '';
      if (!iterId || seen.has(iterId) || (resolvedTargetId && iterId === resolvedTargetId)) {
        continue;
      }
      seen.add(iterId);

      let fromSource: string | undefined;
      let fromLabel = iterId;

      if (options?.externalSources && Object.hasOwn(options.externalSources, iterId)) {
        const ext = options.externalSources[iterId];
        fromSource = ext.sourceCode;
        fromLabel = ext.label;
      } else if (isValidIterationId(iterId)) {
        const loaded = this.getIteration(modelKey, iterId);
        if (loaded) {
          fromSource = loaded.sourceCode;
          fromLabel = loaded.summary.label;
        }
      }

      if (fromSource === undefined) {
        continue;
      }

      const unifiedDiff = computeCompactUnifiedDiff(fromSource, targetSource, {
        fromLabel,
        toLabel: targetLabel,
        contextLines: options?.contextLines,
        maxChars: options?.maxCharsPerDiff,
      });
      if (!unifiedDiff) {
        continue;
      }

      results.push({
        iterationId: iterId,
        iterationLabel: fromLabel,
        targetIterationId: resolvedTargetId || targetLabel,
        targetLabel,
        unifiedDiff,
      });
    }

    return results;
  }

  getStandaloneEntries(
    modelKey: string,
    options?: {
      activeIds?: readonly string[];
      maxCount?: number;
      prependEntry?: StandaloneTimelineEntry;
    }
  ): StandaloneTimelineEntry[] {
    this.assertModelKey(modelKey);
    const summaries = this.listIterations(modelKey);
    const combined: Array<IterationSummary | StandaloneTimelineEntry> = options?.prependEntry
      ? [options.prependEntry, ...summaries]
      : [...summaries];

    const selected = selectStandaloneTimelineEntries(combined, options?.activeIds, options?.maxCount);
    const hydrated: StandaloneTimelineEntry[] = [];

    for (const item of selected) {
      if (options?.prependEntry && item.id === options.prependEntry.id) {
        hydrated.push({ ...options.prependEntry });
        continue;
      }
      if (!isValidIterationId(item.id)) {
        hydrated.push({ ...item });
        continue;
      }
      const loaded = this.getIteration(modelKey, item.id);
      if (!loaded) {
        hydrated.push({ ...item });
        continue;
      }
      hydrated.push({
        ...loaded.summary,
        ...(loaded.dataText !== undefined ? { dataText: loaded.dataText } : {}),
        sourceCode: loaded.sourceCode,
        logs: loaded.logs,
      });
    }

    return hydrated;
  }

  getDiskUsageBytes(): number {
    let total = 0;
    let entries: Dirent[];
    try {
      entries = readdirSync(this.realRoot, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      total += iterStoreMeasureDirBytes(this.realRoot, join(this.realRoot, entry.name));
    }
    return total;
  }

  private tryAcquireSiblingLockSync(
    modelDir: string
  ): { lockPath: string; token: string } | null {
    const lockPath = join(modelDir, '.manifest.lock');
    iterStoreAssertWithinRealRoot(this.realRoot, lockPath);
    const token = randomBytes(16).toString('hex');
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      return { lockPath, token };
    } catch {
      return null;
    }
  }

  private releaseSiblingLockSync(lock: { lockPath: string; token: string }): void {
    try {
      const raw = readFileSync(lock.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed && parsed.token === lock.token) {
        unlinkSync(lock.lockPath);
      }
    } catch {
      // Lock already removed or unreadable
    }
  }

  private enforceDiskQuota(protect?: {
    protectModelKey?: string;
    protectIterationId?: string;
  }): { evictedMeshes: number; evictedIterations: number } {
    const nowMs = Date.now();
    let totalBytes = 0;
    const modelKeys: string[] = [];

    let rootEntries: Dirent[];
    try {
      rootEntries = readdirSync(this.realRoot, { withFileTypes: true });
    } catch {
      return { evictedMeshes: 0, evictedIterations: 0 };
    }

    for (const entry of rootEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      modelKeys.push(entry.name);
      totalBytes += iterStoreMeasureDirBytes(
        this.realRoot,
        join(this.realRoot, entry.name),
        nowMs
      );
    }

    if (totalBytes <= this.maxTotalBytes) {
      return { evictedMeshes: 0, evictedIterations: 0 };
    }

    interface LoadedModelState {
      modelKey: string;
      modelDir: string;
      itemsDir: string;
      manifest: StoredModelManifest;
      dirty: boolean;
      emptyAfterQuota: boolean;
    }

    const acquiredSiblingLocks: Array<{ modelDir: string; lockPath: string; token: string }> = [];
    const models = new Map<string, LoadedModelState>();

    try {
      for (const mKey of modelKeys) {
        const modelDir = join(this.realRoot, mKey);
        if (mKey !== protect?.protectModelKey) {
          const siblingLock = this.tryAcquireSiblingLockSync(modelDir);
          if (!siblingLock) {
            // Sibling model is actively locked by another operation/process; skip safely
            continue;
          }
          acquiredSiblingLocks.push({ modelDir, ...siblingLock });
        }
        const manifest = this.readManifest(mKey);
        if (!manifest) continue;
        models.set(mKey, {
          modelKey: mKey,
          modelDir,
          itemsDir: join(modelDir, 'items'),
          manifest,
          dirty: false,
          emptyAfterQuota: false,
        });
      }

      const isProtected = (mKey: string, iterId: string): boolean =>
        Boolean(
          protect?.protectModelKey === mKey && protect?.protectIterationId === iterId
        );

      let evictedMeshes = 0;
      let evictedIterations = 0;

      // Phase 1: Evict oldest cached meshes first while preserving .scad bundles
      const meshCandidates: Array<{ state: LoadedModelState; meta: StoredIterationMeta }> = [];
      for (const state of models.values()) {
        for (const meta of state.manifest.iterations) {
          if (meta.hasCachedMesh && meta.meshFileName && !isProtected(state.modelKey, meta.id)) {
            meshCandidates.push({ state, meta });
          }
        }
      }
      meshCandidates.sort(
        (a, b) =>
          a.meta.timestamp - b.meta.timestamp ||
          a.meta.index - b.meta.index ||
          a.state.modelKey.localeCompare(b.state.modelKey) ||
          a.meta.id.localeCompare(b.meta.id)
      );

      for (const candidate of meshCandidates) {
        if (totalBytes <= this.maxTotalBytes) break;
        const { state, meta } = candidate;
        let freed = this.unlinkMeshFile(state.modelDir, meta.meshFileName);
        if (freed === 0 && meta.meshBytesDisk) {
          freed = meta.meshBytesDisk;
        }
        meta.hasCachedMesh = false;
        delete meta.meshFileName;
        meta.meshBytesDisk = 0;
        totalBytes = Math.max(0, totalBytes - freed);
        state.dirty = true;
        evictedMeshes++;
      }

      // Phase 2: Fallback whole-iteration eviction if bundles alone still exceed maxTotalBytes
      if (totalBytes > this.maxTotalBytes) {
        const iterCandidates: Array<{ state: LoadedModelState; meta: StoredIterationMeta }> = [];
        for (const state of models.values()) {
          for (const meta of state.manifest.iterations) {
            if (!isProtected(state.modelKey, meta.id)) {
              iterCandidates.push({ state, meta });
            }
          }
        }
        iterCandidates.sort(
          (a, b) =>
            a.meta.timestamp - b.meta.timestamp ||
            a.meta.index - b.meta.index ||
            a.state.modelKey.localeCompare(b.state.modelKey) ||
            a.meta.id.localeCompare(b.meta.id)
        );

        for (const candidate of iterCandidates) {
          if (totalBytes <= this.maxTotalBytes) break;
          const { state, meta } = candidate;
          let freed = this.unlinkMeshFile(state.modelDir, meta.meshFileName);
          if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
            freed += iterStoreSafeUnlink(this.realRoot, join(state.itemsDir, meta.bundleFileName));
          }
          if (isValidIterationId(meta.id)) {
            freed += iterStoreSafeRemoveDir(this.realRoot, join(state.itemsDir, meta.id));
          }
          if (freed === 0) {
            freed = (meta.meshBytesDisk ?? 0) + (meta.bundleBytesDisk ?? 0);
          }
          const idx = state.manifest.iterations.indexOf(meta);
          if (idx !== -1) {
            state.manifest.iterations.splice(idx, 1);
          }
          totalBytes = Math.max(0, totalBytes - freed);
          state.dirty = true;
          evictedIterations++;
        }
      }

      // Phase 3: Last resort — if protected entry's own mesh alone pushes total over cap, evict its mesh
      if (totalBytes > this.maxTotalBytes && protect?.protectModelKey && protect?.protectIterationId) {
        const protectedState = models.get(protect.protectModelKey);
        const protectedMeta = protectedState?.manifest.iterations.find(
          (it) => it.id === protect.protectIterationId
        );
        if (
          protectedState &&
          protectedMeta &&
          protectedMeta.hasCachedMesh &&
          protectedMeta.meshFileName &&
          ITERATION_SAFE_FILENAME_RE.test(protectedMeta.meshFileName)
        ) {
          const freed = this.unlinkMeshFile(protectedState.modelDir, protectedMeta.meshFileName);
          protectedMeta.hasCachedMesh = false;
          delete protectedMeta.meshFileName;
          protectedMeta.meshBytesDisk = 0;
          totalBytes = Math.max(0, totalBytes - (freed || 0));
          protectedState.dirty = true;
          evictedMeshes++;
        }
      }

      // Flush dirty manifests (and clean up non-protected empty model contents without removing .manifest.lock)
      for (const state of models.values()) {
        if (!state.dirty) continue;
        if (
          state.manifest.iterations.length === 0 &&
          state.modelKey !== protect?.protectModelKey &&
          this.getPins(state.modelKey).length === 0
        ) {
          iterStoreSafeUnlink(this.realRoot, join(state.modelDir, 'manifest.json'));
          iterStoreSafeUnlink(this.realRoot, join(state.modelDir, 'pins.json'));
          iterStoreSafeRemoveDir(this.realRoot, join(state.modelDir, 'items'));
          iterStoreSafeRemoveDir(this.realRoot, join(state.modelDir, 'cache'));
          iterStoreSafeRemoveDir(this.realRoot, join(state.modelDir, 'source'));
          state.emptyAfterQuota = true;
          continue;
        }
        try {
          this.writeManifest(state.modelDir, state.manifest);
        } catch {
          // Ignore flush failures
        }
      }

      return { evictedMeshes, evictedIterations };
    } finally {
      for (const lock of acquiredSiblingLocks) {
        this.releaseSiblingLockSync(lock);
      }
      for (const state of models.values()) {
        if (state.emptyAfterQuota) {
          try {
            rmdirSync(state.modelDir);
          } catch {
            // Directory non-empty or concurrently recreated
          }
        }
      }
    }
  }

  /**
   * Persists hydrated external files (e.g., recovered from Git history on a fresh clone)
   * into `<modelKey>/items/<iterationId>/` safely without following symlinks.
   */
  async cacheExternalIterationFilesAsync(
    modelKey: string,
    iterationId: string,
    files: WorkspaceFilePayload[]
  ): Promise<void> {
    if (files.length === 0) return;
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);
    const modelDir = this.getModelDir(modelKey);
    const itemsDir = this.getItemsDir(modelDir);
    await this.writeExternalFilesAsync(
      this.getIterationFilesDir(itemsDir, iterationId),
      files,
      false
    );
  }

  /**
   * Migrates an existing model's history from a legacy `${PLUGIN_DATA}/iterations` store into
   * this store (e.g., `<workspace>/.openscad_history/`), converting `.bundle.json.gz` files into
   * plain UTF-8 `.bundle.json`, externalizing `.scad`/dependency files when `externalizeFiles`
   * is enabled, and moving cached meshes into `cache/`.
   */
  async migrateModelFromLegacyStoreAsync(
    legacyStore: IterationStore,
    modelKey: string
  ): Promise<boolean> {
    this.assertModelKey(modelKey);
    if (legacyStore.rootDir === this.rootDir) {
      return false;
    }
    if (this.readManifest(modelKey)) {
      return false;
    }

    const targetModelDir = this.getModelDir(modelKey);
    const lockPath = join(targetModelDir, '.manifest.lock');
    iterStoreAssertWithinRealRoot(this.realRoot, lockPath);

    return await withAdvisoryFileLockAsync(lockPath, async () => {
      if (this.readManifest(modelKey)) {
        return false;
      }
      const legacyManifest = legacyStore.readManifest(modelKey);
      if (!legacyManifest) {
        return false;
      }

      const targetItemsDir = this.getItemsDir(targetModelDir);
      const targetMeshDir = this.getMeshDir(targetModelDir);
      const legacyModelDir = legacyStore.getModelDir(modelKey);
      const legacyItemsDir = legacyStore.getItemsDir(legacyModelDir);

      const migratedIterations: StoredIterationMeta[] = [];
      let latestOkFiles: WorkspaceFilePayload[] | null = null;

      for (const meta of legacyManifest.iterations) {
        await new Promise<void>((r) => setImmediate(r));
        const cloned: StoredIterationMeta = { ...meta };

        if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
          const legacyBundlePath = join(legacyItemsDir, meta.bundleFileName);
          if (iterStoreIsRegularFile(legacyStore.realRoot, legacyBundlePath)) {
            try {
              const rawJson = iterStoreReadTextOrGzipSync(legacyBundlePath);
              const parsed = JSON.parse(rawJson) as Record<string, unknown>;
              const targetBundleName = this.compressBundles
                ? `${meta.id}.bundle.json.gz`
                : `${meta.id}.bundle.json`;

              let outPayload: Record<string, unknown> = parsed;
              let externalBytes = 0;

              if (
                this.externalizeFiles &&
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
              ) {
                const entryFile =
                  typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
                    ? parsed.entryFile
                    : meta.entryFile;
                const legacySource = typeof parsed.sourceCode === 'string' ? parsed.sourceCode : '';
                const legacyFiles = iterStoreSanitizeWorkspaceFiles(parsed.files);
                const effectiveFiles = iterStoreEnsureEntryInFiles(
                  entryFile,
                  legacySource,
                  legacyFiles
                );
                externalBytes = await this.writeExternalFilesAsync(
                  this.getIterationFilesDir(targetItemsDir, meta.id),
                  effectiveFiles,
                  true
                );
                if (meta.status === 'ok') {
                  latestOkFiles = effectiveFiles;
                }
                const { sourceCode: _omittedSource, ...restMeta } = parsed;
                outPayload = {
                  ...restMeta,
                  schemaVersion: 2,
                  entryFile,
                  externalFilesDir: meta.id,
                  files: effectiveFiles.map((f) => ({
                    path: f.path,
                    encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
                    external: true as const,
                  })),
                };
              }

              const targetBytes = this.compressBundles
                ? await iterStoreGzipAsync(Buffer.from(JSON.stringify(outPayload), 'utf8'))
                : Buffer.from(JSON.stringify(outPayload, null, 2) + '\n', 'utf8');
              await iterStoreWriteFileAtomicAsync(
                this.realRoot,
                join(targetItemsDir, targetBundleName),
                targetBytes
              );
              cloned.bundleFileName = targetBundleName;
              cloned.bundleBytesDisk = targetBytes.byteLength + externalBytes;
            } catch {
              // Skip unreadable legacy bundle cleanly
            }
          }
        }

        if (
          meta.hasCachedMesh &&
          meta.meshFileName &&
          ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
        ) {
          const legacyMeshPath = legacyStore.resolveExistingMeshPath(
            legacyModelDir,
            meta.meshFileName
          );
          if (legacyMeshPath) {
            try {
              const meshBuf = readFileSync(legacyMeshPath);
              await iterStoreWriteFileAtomicAsync(
                this.realRoot,
                join(targetMeshDir, meta.meshFileName),
                meshBuf
              );
              cloned.hasCachedMesh = true;
              cloned.meshBytesDisk = meshBuf.byteLength;
            } catch {
              cloned.hasCachedMesh = false;
              delete cloned.meshFileName;
              cloned.meshBytesDisk = 0;
            }
          } else {
            cloned.hasCachedMesh = false;
            delete cloned.meshFileName;
            cloned.meshBytesDisk = 0;
          }
        }

        migratedIterations.push(cloned);
      }

      if (this.externalizeFiles && latestOkFiles) {
        await this.writeExternalFilesAsync(this.getSourceDir(targetModelDir), latestOkFiles, true);
      }

      const nextManifest: StoredModelManifest = {
        ...legacyManifest,
        iterations: migratedIterations,
      };
      await this.writeManifestAsync(targetModelDir, nextManifest);

      const legacyPins = legacyStore.getPins(modelKey);
      if (legacyPins.length > 0) {
        this.savePins(modelKey, legacyPins);
      }
      return true;
    });
  }
}
